import { expect, test } from 'vite-plus/test';

import { createGitHubHttpClient } from './github-http.ts';

test('conditional GET sends GitHub headers and If-None-Match, returns JSON with ETag on 200 and null on 304 without calling gh', async () => {
    const requests: { url: string; headers: Record<string, string>; hasSignal: boolean }[] = [];
    let ghCalls = 0;
    const client = createGitHubHttpClient({
        env: { GH_TOKEN: 'env-secret-token' },
        readGhToken: async () => {
            ghCalls++;

            return 'unused';
        },
        fetch: async (input, init) => {
            const headers = (init?.headers ?? {}) as Record<string, string>;

            const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

            requests.push({ url, headers, hasSignal: init?.signal !== undefined });

            if (headers['If-None-Match'] === 'W/"1"') return new Response(null, { status: 304 });

            return new Response(JSON.stringify([{ number: 1 }]), {
                status: 200,
                headers: { etag: 'W/"1"' },
            });
        },
    });

    expect(await client.getIfChanged('repos/a/b/issues')).toEqual({ etag: 'W/"1"', body: [{ number: 1 }] });
    expect(await client.getIfChanged('repos/a/b/issues', 'W/"1"')).toBeNull();
    expect(ghCalls).toBe(0);
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({
        url: 'https://api.github.com/repos/a/b/issues',
        hasSignal: true,
        headers: {
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
            Authorization: 'Bearer env-secret-token',
            'User-Agent': 'lar-factory',
        },
    });
    expect(requests[0]!.headers['If-None-Match']).toBeUndefined();
    expect(requests[1]!.headers['If-None-Match']).toBe('W/"1"');
});

test('token caching uses GITHUB_TOKEN or runs gh auth token once, reloads once on 401, and surfaces retry failure without leaking the token', async () => {
    let envGhCalls = 0;
    const fromGithubToken = createGitHubHttpClient({
        env: { GITHUB_TOKEN: 'github-env-token' },
        readGhToken: async () => {
            envGhCalls++;

            return 'unused';
        },
        fetch: async (_input, init) => {
            expect(((init?.headers ?? {}) as Record<string, string>).Authorization).toBe('Bearer github-env-token');

            return new Response('[]', { status: 200 });
        },
    });

    expect(await fromGithubToken.getIfChanged('repos/a/b/issues')).toEqual({ etag: undefined, body: [] });
    expect(envGhCalls).toBe(0);

    const tokens = ['stale-token', 'fresh-token', 'still-bad-token'];
    let readCount = 0;
    const seenAuth: string[] = [];
    const client = createGitHubHttpClient({
        env: {},
        readGhToken: async () => `${tokens[readCount++]!}\n`,
        fetch: async (_input, init) => {
            const auth = ((init?.headers ?? {}) as Record<string, string>).Authorization!;

            seenAuth.push(auth);

            if (auth === 'Bearer stale-token')
                return new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401 });

            if (auth === 'Bearer fresh-token') {
                return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { etag: '"v2"' } });
            }

            return new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401 });
        },
    });

    // First read gets 401 on stale-token, invalidates cache, reloads fresh-token, and retries once.
    expect(await client.getIfChanged('repos/a/b/issues')).toEqual({ etag: '"v2"', body: { ok: true } });
    // Repeated reads reuse fresh-token without calling readGhToken again.
    expect(await client.getIfChanged('repos/a/b/issues')).toEqual({ etag: '"v2"', body: { ok: true } });
    expect(readCount).toBe(2);
    expect(seenAuth).toEqual(['Bearer stale-token', 'Bearer fresh-token', 'Bearer fresh-token']);

    // When both the initial request and its single retry return 401, surface the error without the token.
    let failReads = 0;
    const failing = createGitHubHttpClient({
        env: {},
        readGhToken: async () => `secret-token-${++failReads}`,
        fetch: async () => new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401 }),
    });

    await expect(failing.getIfChanged('repos/a/b/issues')).rejects.toThrow(/HTTP 401: Bad credentials/);
    expect(failReads).toBe(2);

    try {
        await failing.getIfChanged('repos/a/b/issues');
    } catch (error) {
        expect(String(error)).not.toContain('secret-token');
    }
});
