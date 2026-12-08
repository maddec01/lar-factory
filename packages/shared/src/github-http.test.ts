import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vite-plus/test';

import { createGitHubHttpClient } from './github-http.ts';

const dirs: string[] = [];

afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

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

test('security guards: pins github.com hostname with Enterprise GH_HOST, rejects malformed tokens without leaking them, and blocks off-origin redirects', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gh-http-'));

    dirs.push(dir);

    const fakeGh = join(dir, 'gh.mjs');
    const seenArgsFile = join(dir, 'args.json');

    writeFileSync(
        fakeGh,
        `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
writeFileSync(${JSON.stringify(seenArgsFile)}, JSON.stringify(args));
if (args[0] === 'auth' && args[1] === 'token' && args[2] === '--hostname' && args[3] === 'github.com') {
    process.stdout.write('github-com-token\\n');
    process.exit(0);
}
process.stderr.write('unexpected host');
process.exit(1);
`,
        { mode: 0o755 },
    );
    vi.stubEnv('GH_PATH', fakeGh);
    vi.stubEnv('GH_HOST', 'ghe.example.com');
    vi.stubEnv('GH_TOKEN', '');
    vi.stubEnv('GITHUB_TOKEN', '');

    const pinned = createGitHubHttpClient({
        fetch: async (_input, init) => {
            expect(((init?.headers ?? {}) as Record<string, string>).Authorization).toBe('Bearer github-com-token');

            return new Response('[]', { status: 200 });
        },
    });

    expect(await pinned.getIfChanged('repos/a/b/issues')).toEqual({ etag: undefined, body: [] });

    // Malformed token is rejected before constructing headers and never appears in the error.
    let malformedFetchCalls = 0;
    const malformed = createGitHubHttpClient({
        env: { GH_TOKEN: 'bad\r\nX-Injected: secret-cred-value' },
        fetch: async () => {
            malformedFetchCalls++;

            return new Response('[]', { status: 200 });
        },
    });

    try {
        await malformed.getIfChanged('repos/a/b/issues');
        expect.unreachable('malformed token must throw');
    } catch (error) {
        expect(String(error)).toContain('invalid characters');
        expect(String(error)).not.toContain('secret-cred-value');
    }

    expect(malformedFetchCalls).toBe(0);

    // Off-origin redirects are rejected before following, so only the initial request is made.
    let redirectFetchCalls = 0;
    const redirected = createGitHubHttpClient({
        env: { GH_TOKEN: 'valid-token' },
        fetch: async (_input, init) => {
            redirectFetchCalls++;
            expect(init?.redirect).toBe('manual');

            return new Response(null, {
                status: 302,
                headers: { location: 'https://evil.example/steal' },
            });
        },
    });

    await expect(redirected.getIfChanged('repos/a/b/issues')).rejects.toThrow(/blocked off-origin redirect/);
    expect(redirectFetchCalls).toBe(1);

    // Same-origin redirect loops stop at the cap (3 redirects = 4 requests total).
    let loopCalls = 0;
    const looped = createGitHubHttpClient({
        env: { GH_TOKEN: 'valid-token' },
        fetch: async () => {
            loopCalls++;

            return new Response(null, { status: 301, headers: { location: '/repos/a/b/issues' } });
        },
    });

    await expect(looped.getIfChanged('repos/a/b/issues')).rejects.toThrow(/too many redirects/);
    expect(loopCalls).toBe(4);

    // Whitespace-only GH_TOKEN falls through to GITHUB_TOKEN without invoking gh.
    let ghFallbackCalls = 0;
    const whitespaceEnv = createGitHubHttpClient({
        env: { GH_TOKEN: '   ', GITHUB_TOKEN: 'fallback-github-token' },
        readGhToken: async () => {
            ghFallbackCalls++;

            return 'unused';
        },
        fetch: async (_input, init) => {
            expect(((init?.headers ?? {}) as Record<string, string>).Authorization).toBe(
                'Bearer fallback-github-token',
            );

            return new Response('[]', { status: 200 });
        },
    });

    expect(await whitespaceEnv.getIfChanged('repos/a/b/issues')).toEqual({ etag: undefined, body: [] });
    expect(ghFallbackCalls).toBe(0);

    // An in-flight token lookup invalidated by clearCache() must not repopulate the cache.
    let resolveFirst!: (token: string) => void;
    let lookupCount = 0;
    const seenTokens: string[] = [];
    const racing = createGitHubHttpClient({
        env: {},
        readGhToken: () => {
            lookupCount++;

            if (lookupCount === 1) return new Promise<string>((resolve) => (resolveFirst = resolve));

            return Promise.resolve('bob-token');
        },
        fetch: async (_input, init) => {
            seenTokens.push(((init?.headers ?? {}) as Record<string, string>).Authorization!);

            return new Response('[]', { status: 200 });
        },
    });
    const firstRead = racing.getIfChanged('repos/a/b/issues');

    racing.clearCache();
    resolveFirst('alice-token');
    await firstRead;
    await racing.getIfChanged('repos/a/b/issues');
    expect(lookupCount).toBe(2);
    expect(seenTokens).toEqual(['Bearer alice-token', 'Bearer bob-token']);
});

test('GraphQL POST sends query and variables, reuses cached token, retries once on 401, rejects redirects, and enforces partial-data mode', async () => {
    const requests: {
        url: string;
        method?: string;
        headers: Record<string, string>;
        body: unknown;
        redirect?: string;
    }[] = [];
    const tokens = ['stale-gql-token', 'fresh-gql-token'];
    let tokenReads = 0;
    const client = createGitHubHttpClient({
        env: {},
        readGhToken: async () => `${tokens[tokenReads++]!}\n`,
        fetch: async (input, init) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
            const headers = (init?.headers ?? {}) as Record<string, string>;
            const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');

            requests.push({ url, method: init?.method, headers, body, redirect: init?.redirect });

            if (headers.Authorization === 'Bearer stale-gql-token')
                return new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401 });

            return new Response(JSON.stringify({ data: { viewer: { login: 'octocat' } } }), { status: 200 });
        },
    });

    const first = await client.graphql<{ data: { viewer: { login: string } } }>(
        'query($n: Int!) { viewer { login } }',
        {
            n: 1,
        },
    );
    const second = await client.graphql<{ data: { viewer: { login: string } } }>('query { viewer { login } }');

    expect(first).toEqual({ data: { viewer: { login: 'octocat' } } });
    expect(second).toEqual({ data: { viewer: { login: 'octocat' } } });
    expect(tokenReads).toBe(2);
    expect(requests).toHaveLength(3);
    expect(requests[0]).toMatchObject({
        url: 'https://api.github.com/graphql',
        method: 'POST',
        redirect: 'manual',
        headers: {
            Accept: 'application/vnd.github+json',
            'Content-Type': 'application/json',
            'X-GitHub-Api-Version': '2022-11-28',
            Authorization: 'Bearer stale-gql-token',
            'User-Agent': 'lar-factory',
        },
        body: { query: 'query($n: Int!) { viewer { login } }', variables: { n: 1 } },
    });
    expect(requests[1]!.headers.Authorization).toBe('Bearer fresh-gql-token');
    expect(requests[2]!.headers.Authorization).toBe('Bearer fresh-gql-token');

    // Redirects on POST are always rejected, even same-origin.
    let redirectCalls = 0;
    const redirected = createGitHubHttpClient({
        env: { GH_TOKEN: 'valid-token' },
        fetch: async () => {
            redirectCalls++;

            return new Response(null, { status: 307, headers: { location: '/graphql' } });
        },
    });

    await expect(redirected.graphql('query { viewer { login } }')).rejects.toThrow(/redirects are not allowed/);
    expect(redirectCalls).toBe(1);

    // HTTP errors fail cleanly.
    const serverError = createGitHubHttpClient({
        env: { GH_TOKEN: 'valid-token' },
        fetch: async () => new Response(JSON.stringify({ message: 'Bad Gateway' }), { status: 502 }),
    });

    await expect(serverError.graphql('query { viewer { login } }')).rejects.toThrow(/HTTP 502: Bad Gateway/);

    // HTTP 200 GraphQL errors fail by default, and fail in partial-data mode when data is null.
    let partialPayload: unknown = {
        data: { pr0: { pullRequest: { number: 1 } }, pr1: null },
        errors: [{ path: ['pr1'], message: 'Could not resolve to a PullRequest' }],
    };
    const withErrors = createGitHubHttpClient({
        env: { GH_TOKEN: 'valid-token' },
        fetch: async () => new Response(JSON.stringify(partialPayload), { status: 200 }),
    });

    await expect(withErrors.graphql('query { pr0: viewer { login } }')).rejects.toThrow(
        /GitHub GraphQL error: Could not resolve to a PullRequest/,
    );

    partialPayload = { data: null, errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }] };
    await expect(
        withErrors.graphql('query { pr0: viewer { login } }', undefined, { allowPartialData: true }),
    ).rejects.toThrow(/API rate limit exceeded/);
});

test('oversized streamed responses are canceled before parsing and stalled GraphQL requests abort on timeout', async () => {
    let canceled = false;
    let parseCalls = 0;
    const chunk = new Uint8Array(64).fill(65);
    const capped = createGitHubHttpClient({
        env: { GH_TOKEN: 'valid-token' },
        maxResponseBytes: 100,
        parseJson: (text) => {
            parseCalls++;

            return JSON.parse(text);
        },
        fetch: async () =>
            new Response(
                new ReadableStream<Uint8Array>({
                    pull(controller) {
                        controller.enqueue(chunk);
                    },
                    cancel() {
                        canceled = true;
                    },
                }),
                { status: 200 },
            ),
    });

    await expect(capped.graphql('query { viewer { login } }')).rejects.toThrow(/exceeded 100 bytes/);
    expect(canceled).toBe(true);
    expect(parseCalls).toBe(0);

    canceled = false;
    await expect(capped.getIfChanged('repos/a/b/issues')).rejects.toThrow(/exceeded 100 bytes/);
    expect(canceled).toBe(true);
    expect(parseCalls).toBe(0);

    canceled = false;
    await expect(capped.post('repos/a/b/labels', { name: 'x' })).rejects.toThrow(/exceeded 100 bytes/);
    expect(canceled).toBe(true);
    expect(parseCalls).toBe(0);

    // Error responses that hit the 64 KiB cap exactly cancel immediately without waiting for another chunk.
    let errorCanceled = false;
    let errorPulled = false;
    const exactCapChunk = new Uint8Array(64 * 1024).fill(65);
    const errorCapped = createGitHubHttpClient({
        env: { GH_TOKEN: 'valid-token' },
        fetch: async () =>
            new Response(
                new ReadableStream<Uint8Array>({
                    pull(controller) {
                        if (!errorPulled) {
                            errorPulled = true;
                            controller.enqueue(exactCapChunk);
                        }
                    },
                    cancel() {
                        errorCanceled = true;
                    },
                }),
                { status: 502 },
            ),
    });

    await expect(errorCapped.graphql('query { viewer { login } }')).rejects.toThrow(/HTTP 502/);
    expect(errorCanceled).toBe(true);

    // GraphQL requests attach the configured AbortSignal.timeout signal without waiting on a native timer.
    const fakeController = new AbortController();
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(fakeController.signal);

    try {
        let receivedSignal: AbortSignal | null | undefined;
        const timedOut = createGitHubHttpClient({
            env: { GH_TOKEN: 'valid-token' },
            timeoutMs: 1234,
            fetch: async (_input, init) => {
                receivedSignal = init?.signal;

                return new Response(JSON.stringify({ data: { ok: true } }), { status: 200 });
            },
        });

        expect(await timedOut.graphql('query { ok }')).toEqual({ data: { ok: true } });
        expect(timeoutSpy).toHaveBeenCalledWith(1234);
        expect(receivedSignal).toBe(fakeController.signal);

        receivedSignal = undefined;
        timeoutSpy.mockClear();
        expect(await timedOut.post('repos/a/b/labels', { name: 'x' })).toEqual({ data: { ok: true } });
        expect(timeoutSpy).toHaveBeenCalledWith(1234);
        expect(receivedSignal).toBe(fakeController.signal);
    } finally {
        timeoutSpy.mockRestore();
    }
});

test('plain GET and getWithHeaders pin api.github.com, read response headers, retry once on 401, and format rate limits', async () => {
    const requests: { url: string; headers: Record<string, string>; method?: string; redirect?: string }[] = [];
    const tokens = ['stale-rest-token', 'fresh-rest-token'];
    let tokenReads = 0;
    const client = createGitHubHttpClient({
        env: {},
        readGhToken: async () => `${tokens[tokenReads++]!}\n`,
        fetch: async (input, init) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
            const headers = (init?.headers ?? {}) as Record<string, string>;

            requests.push({ url, headers, method: init?.method, redirect: init?.redirect });

            if (headers.Authorization === 'Bearer stale-rest-token')
                return new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401 });

            if (url.endsWith('/repos/a/b')) {
                return new Response(JSON.stringify({ private: false, has_issues: true }), {
                    status: 200,
                    headers: { 'x-oauth-scopes': 'repo, read:org' },
                });
            }

            return new Response(JSON.stringify({ resources: { core: { remaining: 5000 } } }), { status: 200 });
        },
    });

    // get() triggers 401 refresh retry once, then caches the refreshed token.
    expect(await client.get<{ resources: { core: { remaining: number } } }>('rate_limit')).toEqual({
        resources: { core: { remaining: 5000 } },
    });

    const withHeaders = await client.getWithHeaders<{ private: boolean; has_issues: boolean }>('/repos/a/b');

    expect(withHeaders.body).toEqual({ private: false, has_issues: true });
    expect(withHeaders.headers.get('x-oauth-scopes')).toBe('repo, read:org');
    expect(tokenReads).toBe(2);
    expect(requests).toHaveLength(3);
    expect(requests[0]).toMatchObject({
        url: 'https://api.github.com/rate_limit',
        method: 'GET',
        redirect: 'manual',
        headers: {
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
            Authorization: 'Bearer stale-rest-token',
            'User-Agent': 'lar-factory',
        },
    });
    expect(requests[1]!.headers.Authorization).toBe('Bearer fresh-rest-token');
    expect(requests[2]!.url).toBe('https://api.github.com/repos/a/b');
    expect(requests[2]!.headers.Authorization).toBe('Bearer fresh-rest-token');

    // Rate-limit error formatting on HTTP 403 with x-ratelimit-remaining: 0 and HTTP 429.
    const forbiddenRateLimited = createGitHubHttpClient({
        env: { GH_TOKEN: 'valid-token' },
        fetch: async () =>
            new Response(JSON.stringify({ message: 'Forbidden' }), {
                status: 403,
                headers: { 'x-ratelimit-remaining': '0' },
            }),
    });

    await expect(forbiddenRateLimited.get('repos/a/b/labels')).rejects.toThrow(
        /GitHub API GET repos\/a\/b\/labels failed: HTTP 403: rate limit exceeded \(Forbidden\)/,
    );

    const tooManyRequests = createGitHubHttpClient({
        env: { GH_TOKEN: 'valid-token' },
        fetch: async () =>
            new Response(JSON.stringify({ message: 'Slow down' }), {
                status: 429,
                headers: { 'retry-after': '60' },
            }),
    });

    await expect(tooManyRequests.getWithHeaders('repos/a/b')).rejects.toThrow(
        /GitHub API GET repos\/a\/b failed: HTTP 429: rate limit exceeded \(Slow down\)/,
    );
});

test('getPages traverses same-origin Link rel="next" pages, rejects off-origin Link URLs, and enforces maxPages', async () => {
    const requestedUrls: string[] = [];
    const paginated = createGitHubHttpClient({
        env: { GH_TOKEN: 'valid-token' },
        fetch: async (input) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

            requestedUrls.push(url);

            if (url === 'https://api.github.com/repos/a/b/issues?labels=bug,help&per_page=2') {
                return new Response(JSON.stringify([{ id: 1 }, { id: 2 }]), {
                    status: 200,
                    headers: {
                        link: '<https://api.github.com/repos/a/b/issues?labels=bug,help&per_page=2&page=2>; rel="next", <https://api.github.com/repos/a/b/issues?labels=bug,help&per_page=2&page=3>; rel="last"',
                    },
                });
            }

            if (url.endsWith('&page=2')) {
                return new Response(JSON.stringify([{ id: 3 }]), {
                    status: 200,
                    headers: {
                        link: '<https://api.github.com/repos/a/b/issues?labels=bug,help&per_page=2&page=1>; rel="prev", <https://api.github.com/repos/a/b/issues?labels=bug,help&per_page=2&page=3>; rel="next"',
                    },
                });
            }

            return new Response(JSON.stringify([{ id: 4 }]), {
                status: 200,
                headers: {
                    link: '<https://api.github.com/repos/a/b/issues?labels=bug,help&per_page=2&page=2>; rel="prev"',
                },
            });
        },
    });

    const pages = await paginated.getPages<{ id: number }[]>('repos/a/b/issues?labels=bug,help&per_page=2', {
        maxPages: 3,
    });

    expect(pages).toEqual([[{ id: 1 }, { id: 2 }], [{ id: 3 }], [{ id: 4 }]]);
    expect(requestedUrls).toEqual([
        'https://api.github.com/repos/a/b/issues?labels=bug,help&per_page=2',
        'https://api.github.com/repos/a/b/issues?labels=bug,help&per_page=2&page=2',
        'https://api.github.com/repos/a/b/issues?labels=bug,help&per_page=2&page=3',
    ]);

    // Off-origin Link rel="next" URL is rejected before making a second request.
    let offOriginCalls = 0;
    const offOrigin = createGitHubHttpClient({
        env: { GH_TOKEN: 'valid-token' },
        fetch: async () => {
            offOriginCalls++;

            return new Response(JSON.stringify([{ id: 1 }]), {
                status: 200,
                headers: { link: '<https://evil.example/repos/a/b/issues?page=2>; rel="next"' },
            });
        },
    });

    await expect(offOrigin.getPages('repos/a/b/issues')).rejects.toThrow(/blocked off-origin Link URL/);
    expect(offOriginCalls).toBe(1);

    // Page-limit guard stops before fetching beyond maxPages.
    let runawayCalls = 0;
    const runaway = createGitHubHttpClient({
        env: { GH_TOKEN: 'valid-token' },
        fetch: async () => {
            runawayCalls++;

            return new Response(JSON.stringify([{ page: runawayCalls }]), {
                status: 200,
                headers: {
                    link: `<https://api.github.com/repos/a/b/issues?page=${runawayCalls + 1}>; rel="next"`,
                },
            });
        },
    });

    await expect(runaway.getPages('repos/a/b/issues', { maxPages: 2 })).rejects.toThrow(/pagination exceeded 2 pages/);
    expect(runawayCalls).toBe(2);
});

test('getPages enforces a cumulative byte budget across pages and cancels overflowing streams before parsing', async () => {
    const page1Payload = JSON.stringify([{ body: 'a'.repeat(40) }]); // ~54 bytes
    const page2Payload = JSON.stringify([{ body: 'b'.repeat(40) }]); // ~54 bytes; individually < 80, combined > 80
    let page2Canceled = false;
    let parseCalls = 0;
    const client = createGitHubHttpClient({
        env: { GH_TOKEN: 'valid-token' },
        maxResponseBytes: 80,
        parseJson: (text) => {
            parseCalls++;

            return JSON.parse(text);
        },
        fetch: async (input) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

            if (url === 'https://api.github.com/repos/a/b/issues?per_page=1') {
                return new Response(page1Payload, {
                    status: 200,
                    headers: { link: '<https://api.github.com/repos/a/b/issues?per_page=1&page=2>; rel="next"' },
                });
            }

            const bytes = new TextEncoder().encode(page2Payload);
            let offset = 0;

            return new Response(
                new ReadableStream<Uint8Array>({
                    pull(controller) {
                        if (offset >= bytes.byteLength) {
                            controller.close();

                            return;
                        }

                        const next = bytes.subarray(offset, offset + 20);

                        offset += next.byteLength;
                        controller.enqueue(next);
                    },
                    cancel() {
                        page2Canceled = true;
                    },
                }),
                { status: 200 },
            );
        },
    });

    await expect(client.getPages('repos/a/b/issues?per_page=1')).rejects.toThrow(
        /paginated response exceeded 80 bytes/,
    );
    expect(page2Canceled).toBe(true);
    expect(parseCalls).toBe(1);
});

test('getPages resolves relative Link rel="next" URLs against the final URL after same-origin redirects', async () => {
    const requestedUrls: string[] = [];
    const client = createGitHubHttpClient({
        env: { GH_TOKEN: 'valid-token' },
        fetch: async (input) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

            requestedUrls.push(url);

            if (url === 'https://api.github.com/repositories/42/issues?per_page=1') {
                return new Response(null, {
                    status: 301,
                    headers: { location: '/repos/new-owner/new-repo/issues?per_page=1' },
                });
            }

            if (url === 'https://api.github.com/repos/new-owner/new-repo/issues?per_page=1') {
                return new Response(JSON.stringify([{ id: 1 }]), {
                    status: 200,
                    headers: { link: '<issues?per_page=1&page=2>; rel="next"' },
                });
            }

            if (url === 'https://api.github.com/repos/new-owner/new-repo/issues?per_page=1&page=2') {
                return new Response(JSON.stringify([{ id: 2 }]), { status: 200 });
            }

            throw new Error(`Unexpected URL: ${url}`);
        },
    });

    const pages = await client.getPages<{ id: number }[]>('repositories/42/issues?per_page=1');

    expect(pages).toEqual([[{ id: 1 }], [{ id: 2 }]]);
    expect(requestedUrls).toEqual([
        'https://api.github.com/repositories/42/issues?per_page=1',
        'https://api.github.com/repos/new-owner/new-repo/issues?per_page=1',
        'https://api.github.com/repos/new-owner/new-repo/issues?per_page=1&page=2',
    ]);
});

test('REST POST, PATCH and DELETE send JSON bodies when present, handle 200/201/204/empty, reject 3xx redirects, retry once on 401, and include HTTP status on errors', async () => {
    const requests: {
        url: string;
        method?: string;
        headers: Record<string, string>;
        body?: string;
        redirect?: string;
        hasSignal: boolean;
    }[] = [];
    const tokens = ['stale-write-token', 'fresh-write-token'];
    let tokenReads = 0;
    let parseCalls = 0;
    const client = createGitHubHttpClient({
        env: {},
        readGhToken: async () => `${tokens[tokenReads++]!}\n`,
        parseJson: (text) => {
            parseCalls++;

            return JSON.parse(text);
        },
        fetch: async (input, init) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
            const headers = (init?.headers ?? {}) as Record<string, string>;

            requests.push({
                url,
                method: init?.method,
                headers,
                body: typeof init?.body === 'string' ? init.body : undefined,
                redirect: init?.redirect,
                hasSignal: init?.signal !== undefined,
            });

            if (headers.Authorization === 'Bearer stale-write-token')
                return new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401 });

            if (init?.method === 'POST' && url.endsWith('/labels'))
                return new Response(JSON.stringify({ name: 'triage', color: 'ededed' }), { status: 201 });

            if (init?.method === 'PATCH' && url.endsWith('/pulls/12'))
                return new Response(JSON.stringify({ number: 12, body: 'updated' }), { status: 200 });

            if (init?.method === 'POST' && url.endsWith('/empty')) return new Response('', { status: 200 });

            if (init?.method === 'DELETE') return new Response(null, { status: 204 });

            return new Response(JSON.stringify({ message: 'Validation Failed' }), { status: 422 });
        },
    });

    // POST triggers 401 refresh and retry once, returns parsed 201 JSON, and caches refreshed token.
    expect(await client.post('repos/a/b/labels', { name: 'triage', color: 'ededed' })).toEqual({
        name: 'triage',
        color: 'ededed',
    });
    // PATCH returns parsed 200 JSON.
    expect(await client.patch('repos/a/b/pulls/12', { body: 'updated' })).toEqual({ number: 12, body: 'updated' });
    // Empty 200 body skips JSON parsing and returns undefined.
    expect(await client.post('repos/a/b/empty')).toBeUndefined();
    // DELETE without body omits Content-Type and skips JSON parsing on 204.
    expect(await client.delete('repos/a/b/git/refs/heads/topic')).toBeUndefined();
    expect(tokenReads).toBe(2);
    expect(parseCalls).toBe(2);
    expect(requests).toHaveLength(5);
    expect(requests[0]).toMatchObject({
        url: 'https://api.github.com/repos/a/b/labels',
        method: 'POST',
        redirect: 'manual',
        hasSignal: true,
        body: JSON.stringify({ name: 'triage', color: 'ededed' }),
        headers: {
            Accept: 'application/vnd.github+json',
            'Content-Type': 'application/json',
            'X-GitHub-Api-Version': '2022-11-28',
            Authorization: 'Bearer stale-write-token',
            'User-Agent': 'lar-factory',
        },
    });
    expect(requests[1]!.headers.Authorization).toBe('Bearer fresh-write-token');
    expect(requests[2]).toMatchObject({
        url: 'https://api.github.com/repos/a/b/pulls/12',
        method: 'PATCH',
        body: JSON.stringify({ body: 'updated' }),
    });
    expect(requests[2]!.headers['Content-Type']).toBe('application/json');
    expect(requests[3]!.headers['Content-Type']).toBeUndefined();
    expect(requests[3]!.body).toBeUndefined();
    expect(requests[4]).toMatchObject({
        url: 'https://api.github.com/repos/a/b/git/refs/heads/topic',
        method: 'DELETE',
        redirect: 'manual',
    });
    expect(requests[4]!.headers['Content-Type']).toBeUndefined();
    expect(requests[4]!.body).toBeUndefined();

    // Non-2xx error preserves HTTP <status> and response message.
    await expect(client.post('repos/a/b/invalid', { bad: true })).rejects.toThrow(
        /GitHub API POST repos\/a\/b\/invalid failed: HTTP 422: Validation Failed/,
    );

    // 3xx redirects are always rejected on write mutations, even same-origin.
    let redirectCalls = 0;
    const redirected = createGitHubHttpClient({
        env: { GH_TOKEN: 'valid-token' },
        fetch: async (_input, init) => {
            redirectCalls++;
            expect(init?.redirect).toBe('manual');

            return new Response(null, { status: 307, headers: { location: '/repos/a/b/labels' } });
        },
    });

    await expect(redirected.post('repos/a/b/labels', { name: 'x' })).rejects.toThrow(
        /HTTP 307: redirects are not allowed/,
    );
    expect(redirectCalls).toBe(1);

    // Rate-limit formatting applies to write mutations too.
    const rateLimited = createGitHubHttpClient({
        env: { GH_TOKEN: 'valid-token' },
        fetch: async () =>
            new Response(JSON.stringify({ message: 'Slow down' }), {
                status: 429,
                headers: { 'retry-after': '60' },
            }),
    });

    await expect(rateLimited.patch('repos/a/b/pulls/12', { body: 'x' })).rejects.toThrow(
        /GitHub API PATCH repos\/a\/b\/pulls\/12 failed: HTTP 429: rate limit exceeded \(Slow down\)/,
    );
});
