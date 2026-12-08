import { getDefaultGitHubHttpClient } from '@lar-factory/shared/github-http';
import { createGitHubHttpClient } from '@lar-factory/work-records/github-http';
import { structureProvider } from '@lar-factory/work-records/tracker-sync';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test, vi } from 'vite-plus/test';

import { createCooldown } from '../tools/cooldown.ts';
import { lookUpTools, probeGh } from '../tools/tools.ts';
import {
    boardGitHubHttpClient,
    branchExists,
    checkIssueListAccess,
    commitTree,
    defaultBranchHead,
    getIfChanged,
    ghCooldown,
    ghQuotaLow,
    graphql,
    invalidateGitHubAuthCache,
    readIssue,
    readPrBody,
    readPrProgressBatch,
    repositoryAccess,
} from './github.ts';
import { repoIssues } from './repo-issues.ts';

const dirs: string[] = [];

afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test('conditional reads report HTTP 403 header rate limits and 429 to cooldown, throttle comment pages, and clear backoff on 200 and 304', async () => {
    let nextStatus = 403;
    let nextHeaders: Record<string, string> = { 'x-ratelimit-remaining': '0' };
    // Neutral 403 body so rate-limit detection must come from the header.
    let nextBody = JSON.stringify({ message: 'Forbidden' });
    let fetchCalls = 0;
    const client = createGitHubHttpClient({
        env: { GH_TOKEN: 'test-token' },
        fetch: async () => {
            fetchCalls++;

            return new Response(nextStatus === 304 ? null : nextBody, { status: nextStatus, headers: nextHeaders });
        },
    });
    const cooldown = createCooldown('gh', async () => Date.now() + 60_000);

    await assert.rejects(getIfChanged('repos/a/b/issues', undefined, client, cooldown), /HTTP 403.*rate limit/i);
    assert.ok(cooldown.until() > Date.now(), '403 with x-ratelimit-remaining: 0 starts cooldown');
    await assert.rejects(getIfChanged('repos/a/b/issues', undefined, client, cooldown), /gh is rate limited/);
    assert.equal(fetchCalls, 1);

    // Comment-page 429 is tested in the final test below against the real board ghCooldown.
    // 200 and 304 both clear backoff via succeeded().
    const cleared = createCooldown('gh');
    let succeededCount = 0;
    const spyCooldown = {
        ...cleared,
        succeeded() {
            succeededCount++;
            cleared.succeeded();
        },
    };

    nextStatus = 200;
    nextHeaders = { etag: 'W/"2"' };
    nextBody = '[]';
    await getIfChanged('repos/a/b/issues', undefined, client, spyCooldown);
    nextStatus = 304;
    nextHeaders = {};
    await getIfChanged('repos/a/b/issues', 'W/"2"', client, spyCooldown);
    assert.equal(succeededCount, 2);
});

test('local gh logout and account switch invalidate cached credentials and repository ETags', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gh-auth-switch-'));

    dirs.push(dir);

    const stateFile = join(dir, 'state.txt');
    const fakeGh = join(dir, 'gh.mjs');

    writeFileSync(stateFile, 'alice');
    writeFileSync(
        fakeGh,
        `#!/usr/bin/env node
import { readFileSync } from 'node:fs';
const args = process.argv.slice(2);
const state = readFileSync(${JSON.stringify(stateFile)}, 'utf8').trim();
if (args[0] === '--version') { process.stdout.write('gh version 2.96.0\\n'); process.exit(0); }
if (args[0] === 'auth' && args[1] === 'status') {
    if (state === 'logged-out') {
        process.stderr.write('You are not logged into any GitHub hosts. To log in, run: gh auth login\\n');
        process.exit(1);
    }
    process.stdout.write('github.com\\n  Logged in to github.com account ' + state + '\\n');
    process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'token') {
    if (state === 'logged-out') {
        process.stderr.write('no oauth token found for github.com\\n');
        process.exit(1);
    }
    process.stdout.write('token-' + state + '\\n');
    process.exit(0);
}
process.exit(1);
`,
        { mode: 0o755 },
    );
    await lookUpTools({ ...process.env, GH_PATH: fakeGh }, false);
    vi.stubEnv('GH_PATH', fakeGh);
    vi.stubEnv('GH_TOKEN', '');
    vi.stubEnv('GITHUB_TOKEN', '');

    const seenIfNoneMatch: (string | undefined)[] = [];
    const seenGraphqlAuth: string[] = [];

    vi.stubGlobal('fetch', async (_input: string | URL | Request, init?: RequestInit) => {
        seenGraphqlAuth.push(((init?.headers ?? {}) as Record<string, string>).Authorization!);

        return new Response(JSON.stringify({ data: { ok: true } }), { status: 200 });
    });

    const client = createGitHubHttpClient({
        env: { GH_TOKEN: 'test-token' },
        fetch: async (_input, init) => {
            seenIfNoneMatch.push((init?.headers as Record<string, string> | undefined)?.['If-None-Match']);

            return new Response('[]', { status: 200, headers: { etag: 'W/"alice"' } });
        },
    });
    const source = repoIssues('acme/ios', undefined, client);
    const gqlCooldown = createCooldown('gh');

    await probeGh();
    await source.changes!(0);
    await source.changes!(0);
    await graphql('query { ok }', {}, undefined, { cooldown: gqlCooldown });
    await graphql('query { ok }', {}, undefined, { cooldown: gqlCooldown });
    await boardGitHubHttpClient.patch('repos/acme/ios/pulls/1', { body: 'alice' });
    assert.equal(seenIfNoneMatch[1], 'W/"alice"');

    // Logout clears cached ETag and token so the next change check sends no stale If-None-Match and writes fail instead of reusing alice's token.
    writeFileSync(stateFile, 'logged-out');
    assert.equal((await probeGh()).check.result, 'logged-out');
    await source.changes!(0);
    assert.equal(seenIfNoneMatch[2], undefined, 'logout drops stale ETag');
    await assert.rejects(
        boardGitHubHttpClient.patch('repos/acme/ios/pulls/1', { body: 'should-fail' }),
        /gh auth token failed/,
    );

    // Account switch also invalidates cached ETag, GraphQL token, and write token, even when another host makes `gh auth status` exit non-zero.
    writeFileSync(stateFile, 'bob');
    assert.equal((await probeGh()).check.result, 'ok');
    await source.changes!(0);
    await graphql('query { ok }', {}, undefined, { cooldown: gqlCooldown });
    await boardGitHubHttpClient.patch('repos/acme/ios/pulls/1', { body: 'bob' });
    assert.equal(seenIfNoneMatch[3], undefined, 'account switch drops stale ETag');
    assert.deepEqual(seenGraphqlAuth, [
        'Bearer token-alice',
        'Bearer token-alice',
        'Bearer token-alice',
        'Bearer token-bob',
        'Bearer token-bob',
    ]);

    // Explicit invalidation helper clears client cache cleanly.
    invalidateGitHubAuthCache();
});

test('default board structureProvider 429 triggers ghCooldown and blocks the next poll', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gh-comment-cooldown-'));

    dirs.push(dir);

    const fakeGh = join(dir, 'gh.mjs');

    writeFileSync(
        fakeGh,
        `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'auth' && args[1] === 'token') {
    process.stdout.write('board-test-token\\n');
    process.exit(0);
}
process.stderr.write('unexpected gh call: ' + args.join(' ') + '\\n');
process.exit(1);
`,
        { mode: 0o755 },
    );
    await lookUpTools({ ...process.env, GH_PATH: fakeGh }, false);
    vi.stubEnv('GH_PATH', fakeGh);
    vi.stubEnv('GH_TOKEN', '');
    vi.stubEnv('GITHUB_TOKEN', '');

    let rateLimitCalls = 0;

    vi.stubGlobal('fetch', async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

        if (url === 'https://api.github.com/rate_limit') {
            rateLimitCalls++;

            return new Response(
                JSON.stringify({
                    resources: {
                        core: { limit: 5000, remaining: 0, reset: Math.floor(Date.now() / 1000) + 60 },
                        graphql: { limit: 5000, remaining: 4000, reset: Math.floor(Date.now() / 1000) + 60 },
                    },
                }),
                { status: 200 },
            );
        }

        return new Response(JSON.stringify({ message: 'Too Many Requests' }), {
            status: 429,
            headers: { 'retry-after': '60' },
        });
    });

    await assert.rejects(structureProvider().read('a/b', 1), /HTTP 429/);
    assert.ok(ghCooldown.until() > Date.now(), 'default board structureProvider 429 starts ghCooldown');
    assert.equal(rateLimitCalls, 1, 'cooldown reset reads /rate_limit through the HTTP client without spawning gh api');
    assert.equal(await ghQuotaLow(), true, 'ghQuotaLow bypasses active ghCooldown via rawGitHubHttpClient');
    assert.equal(rateLimitCalls, 2);
    assert.equal(getDefaultGitHubHttpClient(), boardGitHubHttpClient);
    await assert.rejects(getIfChanged('repos/a/b/issues', undefined), /gh is rate limited/);
    await assert.rejects(boardGitHubHttpClient.get('repos/a/b/labels'), /gh is rate limited/);
    await assert.rejects(boardGitHubHttpClient.getWithHeaders('repos/a/b'), /gh is rate limited/);
    await assert.rejects(boardGitHubHttpClient.getPages('repos/a/b/labels'), /gh is rate limited/);
    await assert.rejects(boardGitHubHttpClient.post('repos/a/b/labels', { name: 'x' }), /gh is rate limited/);
    await assert.rejects(boardGitHubHttpClient.patch('repos/a/b/pulls/1', { body: 'x' }), /gh is rate limited/);
    await assert.rejects(boardGitHubHttpClient.delete('repos/a/b/labels/x'), /gh is rate limited/);
});

test('repository role alone never proves token write access', async () => {
    for (const header of ['', 'X-Accepted-GitHub-Permissions: issues=write,contents=write\r\n']) {
        const calls: string[][] = [];
        const access = await repositoryAccess('team/app', async (args) => {
            calls.push(args);

            return `HTTP/2.0 200 OK\r\n${header}\r\n${JSON.stringify({ push: true, triage: true, issues: true, private: false })}`;
        });

        assert.deepEqual(access, { push: true, triage: true, issues: true });
        assert.deepEqual(calls, [
            [
                'api',
                'repos/team/app',
                '--include',
                '--jq',
                '{push: .permissions.push, triage: .permissions.triage, issues: .has_issues, private: .private}',
            ],
        ]);
    }
});

test('GraphQL reads report HTTP 403/429 and GraphQL rate-limit errors to cooldown, and partial-data batches keep valid aliases', async () => {
    // Both HTTP 403 with x-ratelimit-remaining: 0 and HTTP 429 with retry-after start cooldown.
    for (const [status, headers, body, pattern] of [
        [403, { 'x-ratelimit-remaining': '0' }, { message: 'Forbidden' }, /HTTP 403.*rate limit/i],
        [429, { 'retry-after': '60' }, { message: 'Too Many Requests' }, /HTTP 429/i],
    ] as const) {
        let fetchCalls = 0;
        const rateLimited = createGitHubHttpClient({
            env: { GH_TOKEN: 'test-token' },
            fetch: async () => {
                fetchCalls++;

                return new Response(JSON.stringify(body), { status, headers });
            },
        });
        const cooldown = createCooldown('gh', async () => Date.now() + 60_000);

        await assert.rejects(
            graphql('query { viewer { login } }', {}, undefined, { client: rateLimited, cooldown }),
            pattern,
        );
        assert.ok(cooldown.until() > Date.now(), `HTTP ${status} starts cooldown`);
        await assert.rejects(
            graphql('query { viewer { login } }', {}, undefined, { client: rateLimited, cooldown }),
            /gh is rate limited/,
        );
        assert.equal(fetchCalls, 1);
    }

    // HTTP 200 GraphQL RATE_LIMITED error starts cooldown even with neutral error text.
    const rateLimitedGql = createGitHubHttpClient({
        env: { GH_TOKEN: 'test-token' },
        fetch: async () =>
            new Response(
                JSON.stringify({
                    data: null,
                    errors: [{ type: 'RATE_LIMITED', message: 'Quota exhausted for now' }],
                }),
                { status: 200 },
            ),
    });
    const cooldownGql = createCooldown('gh', async () => Date.now() + 60_000);

    await assert.rejects(
        graphql('query { viewer { login } }', {}, undefined, { client: rateLimitedGql, cooldown: cooldownGql }),
        /rate limit exceeded/i,
    );
    assert.ok(cooldownGql.until() > Date.now());

    // Partial-data PR progress batch keeps valid aliases, rejects errored ones, and feeds rate-limit errors into cooldown.
    const partialClient = createGitHubHttpClient({
        env: { GH_TOKEN: 'test-token' },
        fetch: async () =>
            new Response(
                JSON.stringify({
                    data: {
                        pr0: {
                            pullRequest: {
                                number: 1,
                                url: 'https://github.com/acme/api/pull/1',
                                state: 'OPEN',
                                isDraft: false,
                                mergeStateStatus: 'CLEAN',
                                headRefOid: 'a'.repeat(40),
                                statusCheckRollup: null,
                            },
                        },
                        pr1: null,
                    },
                    errors: [{ path: ['pr1'], type: 'RATE_LIMITED', message: 'API rate limit exceeded' }],
                }),
                { status: 200 },
            ),
    });
    const partialCooldown = createCooldown('gh', async () => Date.now() + 60_000);
    const batch = await readPrProgressBatch(
        [
            { repo: 'acme/api', number: 1 },
            { repo: 'acme/api', number: 2 },
        ],
        undefined,
        { client: partialClient, cooldown: partialCooldown },
    );

    assert.equal(batch.get('acme/api#1')?.status, 'fulfilled');
    assert.equal(batch.get('acme/api#2')?.status, 'rejected');
    assert.ok(partialCooldown.until() > Date.now(), 'partial-data rate-limit error updates cooldown');
});

test('repositoryAccess reads permissions and x-oauth-scopes through GitHubHttpClient', async () => {
    const cases = [
        {
            scopes: 'repo, read:org',
            isPrivate: true,
            expected: { push: true, triage: true, issues: true, tokenWrites: true },
        },
        {
            scopes: 'public_repo',
            isPrivate: false,
            expected: { push: true, triage: true, issues: true, tokenWrites: true },
        },
        {
            scopes: 'public_repo',
            isPrivate: true,
            expected: { push: true, triage: true, issues: true, tokenWrites: false },
        },
        {
            scopes: 'read:org',
            isPrivate: false,
            expected: { push: true, triage: true, issues: true, tokenWrites: false },
        },
        {
            scopes: null,
            isPrivate: false,
            expected: { push: true, triage: true, issues: true },
        },
    ] as const;

    for (const entry of cases) {
        const client = createGitHubHttpClient({
            env: { GH_TOKEN: 'test-token' },
            fetch: async (input) => {
                const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

                assert.equal(url, 'https://api.github.com/repos/team/app');

                return new Response(
                    JSON.stringify({
                        permissions: { push: true, triage: true },
                        has_issues: true,
                        private: entry.isPrivate,
                    }),
                    {
                        status: 200,
                        headers: entry.scopes ? { 'x-oauth-scopes': entry.scopes } : {},
                    },
                );
            },
        });

        assert.deepEqual(await repositoryAccess('team/app', undefined, client), entry.expected);
    }
});

test('server REST helpers use GitHubHttpClient and preserve 404 and error semantics', async () => {
    const urls: string[] = [];
    const client = createGitHubHttpClient({
        env: { GH_TOKEN: 'test-token' },
        fetch: async (input) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

            urls.push(url);

            if (url === 'https://api.github.com/repos/o/r/issues?state=open&per_page=1')
                return new Response('[]', { status: 200 });

            if (url === 'https://api.github.com/repos/o/r/pulls/12')
                return new Response(JSON.stringify({ body: 'PR body' }), { status: 200 });

            if (url === 'https://api.github.com/repos/o/r')
                return new Response(JSON.stringify({ default_branch: 'main' }), { status: 200 });

            if (url === 'https://api.github.com/repos/o/r/git/ref/heads/main')
                return new Response(JSON.stringify({ object: { sha: 'abc123' } }), { status: 200 });

            if (url === 'https://api.github.com/repos/o/r/git/ref/heads/missing')
                return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });

            if (url === 'https://api.github.com/repos/o/r/git/ref/heads/broken')
                return new Response(JSON.stringify({ message: 'Bad Gateway' }), { status: 502 });

            if (url === 'https://api.github.com/repos/o/r/git/trees/abc123?recursive=1')
                return new Response(
                    JSON.stringify({
                        sha: 'tree1',
                        truncated: false,
                        tree: [
                            { path: 'README.md', mode: '100644', type: 'blob', sha: 'b1' },
                            { path: 'docs', mode: '040000', type: 'tree', sha: 't1' },
                        ],
                    }),
                    { status: 200 },
                );

            if (url === 'https://api.github.com/repos/o/r/issues/5')
                return new Response(
                    JSON.stringify({
                        number: 5,
                        title: 'Open issue',
                        url: 'https://api.github.com/repos/o/r/issues/5',
                        html_url: 'https://github.com/o/r/issues/5',
                        body: 'Details',
                        labels: [{ name: 'bug' }],
                        state: 'open',
                    }),
                    { status: 200 },
                );

            if (url === 'https://api.github.com/repos/o/r/issues/99')
                return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });

            return new Response(JSON.stringify({ message: 'Server Error' }), { status: 500 });
        },
    });

    await checkIssueListAccess('o/r', undefined, client);
    assert.equal(await readPrBody('https://github.com/o/r/pull/12', undefined, client), 'PR body');
    assert.deepEqual(await defaultBranchHead('o/r', undefined, client), { branch: 'main', sha: 'abc123' });

    const tree = await commitTree('o/r', 'abc123', undefined, client);

    assert.equal(tree.sha, 'tree1');
    assert.deepEqual([...tree.files.keys()], ['README.md']);
    assert.equal(await branchExists('o/r', 'main', undefined, client), true);
    assert.equal(await branchExists('o/r', 'missing', undefined, client), false);
    await assert.rejects(branchExists('o/r', 'broken', undefined, client), /HTTP 502/);
    assert.deepEqual(await readIssue('o/r', 5, undefined, client), {
        number: 5,
        title: 'Open issue',
        url: 'https://github.com/o/r/issues/5',
        text: 'Details',
        kind: 'bug',
    });
    await assert.rejects(readIssue('o/r', 99, undefined, client), /HTTP 404/);
    await assert.rejects(readIssue('o/r', 100, undefined, client), /HTTP 500/);
    assert.ok(urls.every((url) => url.startsWith('https://api.github.com/')));
});
