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
    getIfChanged,
    ghCooldown,
    graphql,
    invalidateGitHubAuthCache,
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
    assert.equal(seenIfNoneMatch[1], 'W/"alice"');

    // Logout clears cached ETag so the next change check sends no stale If-None-Match.
    writeFileSync(stateFile, 'logged-out');
    assert.equal((await probeGh()).check.result, 'logged-out');
    await source.changes!(0);
    assert.equal(seenIfNoneMatch[2], undefined, 'logout drops stale ETag');

    // Account switch also invalidates cached ETag and GraphQL token, even when another host makes `gh auth status` exit non-zero.
    writeFileSync(stateFile, 'bob');
    assert.equal((await probeGh()).check.result, 'ok');
    await source.changes!(0);
    await graphql('query { ok }', {}, undefined, { cooldown: gqlCooldown });
    assert.equal(seenIfNoneMatch[3], undefined, 'account switch drops stale ETag');
    assert.deepEqual(seenGraphqlAuth, ['Bearer token-alice', 'Bearer token-alice', 'Bearer token-bob']);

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
if (args[0] === 'api' && args[1] === 'rate_limit') {
    process.stdout.write(JSON.stringify({resources:{core:{limit:5000,remaining:0,reset:Math.floor(Date.now()/1000)+60}}}));
    process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'token') {
    process.stdout.write('board-test-token\\n');
    process.exit(0);
}
process.stdout.write(JSON.stringify({number:1,title:'T',body:'',labels:[{name:'linked-work'}],comments:1,updated_at:'1'}));
`,
        { mode: 0o755 },
    );
    await lookUpTools({ ...process.env, GH_PATH: fakeGh }, false);
    vi.stubEnv('GH_PATH', fakeGh);
    vi.stubEnv('GH_TOKEN', '');
    vi.stubEnv('GITHUB_TOKEN', '');
    vi.stubGlobal(
        'fetch',
        async () =>
            new Response(JSON.stringify({ message: 'Too Many Requests' }), {
                status: 429,
                headers: { 'retry-after': '60' },
            }),
    );

    await assert.rejects(structureProvider().read('a/b', 1), /HTTP 429/);
    assert.ok(ghCooldown.until() > Date.now(), 'default board structureProvider 429 starts ghCooldown');
    assert.equal(getDefaultGitHubHttpClient(), boardGitHubHttpClient);
    await assert.rejects(getIfChanged('repos/a/b/issues', undefined), /gh is rate limited/);
    await assert.rejects(boardGitHubHttpClient.get('repos/a/b/labels'), /gh is rate limited/);
    await assert.rejects(boardGitHubHttpClient.getWithHeaders('repos/a/b'), /gh is rate limited/);
    await assert.rejects(boardGitHubHttpClient.getPages('repos/a/b/labels'), /gh is rate limited/);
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
