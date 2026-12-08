import { createGitHubHttpClient } from '@lar-factory/work-records/github-http';
import assert from 'node:assert/strict';
import { test } from 'vite-plus/test';

import { createCooldown } from '../tools/cooldown.ts';
import { getIfChanged, repositoryAccess } from './github.ts';

test('a change check asks again with the last ETag, and an unchanged answer, a 304, is null', async () => {
    const asked: { url: string; ifNoneMatch?: string }[] = [];
    const client = createGitHubHttpClient({
        env: { GH_TOKEN: 'test-token' },
        fetch: async (input, init) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
            const headers = (init?.headers ?? {}) as Record<string, string>;

            asked.push({ url, ifNoneMatch: headers['If-None-Match'] });

            if (headers['If-None-Match'] === 'W/"1"') return new Response(null, { status: 304 });

            return new Response(JSON.stringify([{ number: 1 }]), {
                status: 200,
                headers: { etag: 'W/"1"', 'x-ratelimit-remaining': '4999' },
            });
        },
    });

    assert.deepEqual(await getIfChanged('repos/a/b/issues', undefined, client, createCooldown('gh')), {
        etag: 'W/"1"',
        body: [{ number: 1 }],
    });
    assert.equal(await getIfChanged('repos/a/b/issues', 'W/"1"', client, createCooldown('gh')), null);
    assert.deepEqual(asked, [
        { url: 'https://api.github.com/repos/a/b/issues', ifNoneMatch: undefined },
        { url: 'https://api.github.com/repos/a/b/issues', ifNoneMatch: 'W/"1"' },
    ]);

    const notFound = createGitHubHttpClient({
        env: { GH_TOKEN: 'test-token' },
        fetch: async () => new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 }),
    });

    await assert.rejects(getIfChanged('repos/a/b/issues', undefined, notFound, createCooldown('gh')), /404/);
});

test('conditional reads report HTTP 403 and 429 rate limits to cooldown and clear backoff on 200 and 304', async () => {
    let nextStatus = 403;
    let nextHeaders: Record<string, string> = { 'x-ratelimit-remaining': '0' };
    let nextBody = JSON.stringify({ message: 'API rate limit exceeded' });
    let fetchCalls = 0;
    const client = createGitHubHttpClient({
        env: { GH_TOKEN: 'test-token' },
        fetch: async () => {
            fetchCalls++;

            return new Response(nextStatus === 304 ? null : nextBody, { status: nextStatus, headers: nextHeaders });
        },
    });
    let resetAt = Date.now() + 60_000;
    const cooldown = createCooldown('gh', async () => resetAt);

    await assert.rejects(getIfChanged('repos/a/b/issues', undefined, client, cooldown), /HTTP 403/);
    assert.ok(cooldown.until() > Date.now(), '403 rate limit starts cooldown');
    // Blocked while cooling down without making another HTTP call.
    await assert.rejects(getIfChanged('repos/a/b/issues', undefined, client, cooldown), /gh is rate limited/);
    assert.equal(fetchCalls, 1);

    // 429 also triggers cooldown; 200 and 304 clear backoff via succeeded().
    const secondCooldown = createCooldown('gh', async () => Date.now() + 60_000);

    nextStatus = 429;
    nextHeaders = { 'retry-after': '60' };
    nextBody = JSON.stringify({ message: 'Too Many Requests' });
    await assert.rejects(getIfChanged('repos/a/b/issues', undefined, client, secondCooldown), /HTTP 429/);
    assert.ok(secondCooldown.until() > Date.now(), '429 starts cooldown');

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
