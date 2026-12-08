import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vite-plus/test';

import {
    CURSOR_ACCOUNT_CACHE_FILE_NAME,
    CURSOR_ACCOUNT_TTL_MS,
    CURSOR_MIN_FETCH_SPAN_MS,
    REFETCH_OVERLAP_MS,
    cursorCredentialKey,
    decodeCursorAccountCaches,
    encodeCursorAccountCaches,
} from './cursor-cache.ts';
import { createCursorUsageReader, createCursorUsageStore } from './cursor-usage.ts';
import type { CursorUsageReader } from './cursor-usage.ts';
import type { UsageRecord } from './usage-record.ts';

function fakeJwt(payload: Record<string, unknown>): string {
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');

    return `${header}.${body}.signature`;
}

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
    });
}

function requestUrl(input: string | URL | Request): string {
    return typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
}

test('createCursorUsageReader exchanges API key with redirect:error, paginates personal and team scopes, normalizes rateModel, and deduplicates overlapping boundaries', async () => {
    const now = Date.parse('2026-10-20T12:00:00Z');
    const token = fakeJwt({ sub: 'user-sub-1', exp: Math.floor((now + 600_000) / 1000) });
    const requests: { url: string; init: RequestInit; body: Record<string, unknown> }[] = [];

    const sharedEvent = {
        timestamp: String(now - 5_000),
        model: 'cursor-claude-sonnet-4-5-thinking-high-fast',
        conversationId: 'conv-1',
        tokenUsage: {
            inputTokens: 1_000,
            cacheReadTokens: 200,
            cacheWriteTokens: 50,
            outputTokens: 300,
            totalCents: 12.5,
        },
    };
    const personalPage1 = [
        {
            timestamp: String(now - 10_000),
            model: 'cursor-grok-code-fast',
            conversationId: 'conv-1',
            tokenUsage: { inputTokens: 400, outputTokens: 100, totalCents: 5 },
        },
        sharedEvent,
    ];
    // Page 2 overlaps with the last event of page 1.
    const personalPage2 = [
        sharedEvent,
        {
            timestamp: String(now - 2_000),
            model: 'claude-opus-4-6-max',
            conversationId: 'conv-2',
            tokenUsage: { inputTokens: 50, outputTokens: 25 },
        },
    ];
    const teamEvents = [
        {
            timestamp: String(now - 3_000),
            model: 'gpt-5-xhigh',
            conversationId: 'conv-team',
            tokenUsage: { inputTokens: 600, outputTokens: 150, totalCents: 8 },
        },
        {
            timestamp: String(now - 1_000),
            model: 'grok-3-thinking-medium',
            conversationId: 'conv-team',
            tokenUsage: { inputTokens: 100, outputTokens: 20 },
        },
    ];

    const mockFetch: typeof fetch = async (input, init = {}) => {
        const url = requestUrl(input);
        const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as Record<string, unknown>;

        assert.equal(init.redirect, 'error', `redirect:error required for ${url}`);
        requests.push({ url, init, body });

        if (url.endsWith('/auth/exchange_user_api_key')) {
            assert.equal((init.headers as Record<string, string>).authorization, 'Bearer test-cursor-key');

            return jsonResponse({ accessToken: token });
        }

        if (url.endsWith('/GetTeams')) {
            return jsonResponse({ teams: [{ id: 42 }, { id: 42 }] });
        }

        if (url.endsWith('/GetMe')) {
            return jsonResponse({ userId: 7 });
        }

        if (url.endsWith('/GetFilteredUsageEvents')) {
            if (body.teamId === undefined) {
                assert.equal(body.userId, undefined);
                assert.equal(body.startDate, String(Math.floor(now - 60_000.7)));
                assert.equal(body.endDate, String(Math.ceil(now - 0.2)));

                return jsonResponse({
                    totalUsageEventsCount: 3,
                    usageEventsDisplay: body.page === 1 ? personalPage1 : body.page === 2 ? personalPage2 : [],
                });
            }

            assert.equal(body.teamId, 42);
            assert.equal(body.userId, 7);

            return jsonResponse({
                totalUsageEventsCount: teamEvents.length,
                usageEventsDisplay: body.page === 1 ? teamEvents : [],
            });
        }

        return new Response('not found', { status: 404 });
    };

    const reader = createCursorUsageReader({ fetch: mockFetch, now: () => now, pageSize: 2 });
    const result = await reader.readAccountUsage('test-cursor-key', now - 60_000.7, now - 0.2);

    assert.equal(result.error, null);
    assert.equal(result.accountKey, createHash('sha256').update('user-sub-1').digest('hex'));
    assert.equal(result.records.length, 5);

    const bySession = (id: string) => result.records.filter((r) => r.sessionId === id);

    assert.equal(bySession('conv-1').length, 2, 'overlapping boundary copy removed');
    assert.equal(bySession('conv-1')[0]!.rateModel, 'xai/grok-code');
    assert.deepEqual(bySession('conv-1')[1]!.totals, {
        uncachedInputTokens: 1_000,
        cachedInputTokens: 200,
        cacheCreationTokens: 50,
        outputTokens: 300,
        reasoningTokens: 0,
    });
    assert.equal(bySession('conv-1')[1]!.reportedCostUsd, 0.125);
    assert.equal(bySession('conv-1')[1]!.rateModel, 'claude-sonnet-4-5');
    assert.equal(bySession('conv-2')[0]!.reportedCostUsd, null);
    assert.equal(bySession('conv-2')[0]!.rateModel, 'claude-opus-4-6');
    assert.equal(bySession('conv-team')[0]!.rateModel, 'gpt-5');
    assert.equal(bySession('conv-team')[1]!.rateModel, 'xai/grok-3');
    assert.ok(result.records.every((r) => r.dedupeKey?.startsWith(`cursor-account:${result.accountKey}:`)));

    // Second call within 5 minutes reuses cached session without re-exchanging.
    const exchangeCountBefore = requests.filter((r) => r.url.endsWith('/auth/exchange_user_api_key')).length;

    await reader.readAccountUsage('test-cursor-key', now - 60_000, now);
    assert.equal(
        requests.filter((r) => r.url.endsWith('/auth/exchange_user_api_key')).length,
        exchangeCountBefore,
        'cached session reused',
    );
});

test('createCursorUsageReader invalidates cached session on 401/403 and fails soft on HTTP, error-body, timeout, and malformed responses', async () => {
    const now = Date.parse('2026-10-20T12:00:00Z');
    const token = fakeJwt({ sub: 'user-sub-auth', exp: Math.floor((now + 600_000) / 1000) });
    let exchanges = 0;
    let usageStatus = 401;

    const authReader = createCursorUsageReader({
        now: () => now,
        fetch: async (input) => {
            const url = requestUrl(input);

            if (url.endsWith('/auth/exchange_user_api_key')) {
                exchanges++;

                return jsonResponse({ accessToken: token });
            }

            if (url.endsWith('/GetTeams')) return jsonResponse({ teams: [] });

            if (url.endsWith('/GetMe')) return jsonResponse({ userId: 1 });

            return new Response('unauthorized', { status: usageStatus });
        },
    });

    const denied = await authReader.readAccountUsage('secret-api-key-123', 0, now);

    assert.equal(denied.records.length, 0);
    assert.ok(denied.error && !denied.error.includes('secret-api-key-123'));
    assert.equal(exchanges, 1);

    // Next call must re-exchange because 401 invalidated the session cache.
    usageStatus = 403;
    await authReader.readAccountUsage('secret-api-key-123', 0, now);
    assert.equal(exchanges, 2);

    // Non-2xx, error-body, malformed JSON, and timeout all return safe error results without throwing.
    for (const badResponse of [
        () => Promise.resolve(new Response('server error', { status: 500 })),
        () => Promise.resolve(jsonResponse({ code: 'internal', message: 'boom' })),
        () => Promise.resolve(new Response('{bad-json', { status: 200 })),
        (_url: string, init?: RequestInit) =>
            new Promise<Response>((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
            }),
    ]) {
        const reader = createCursorUsageReader({
            now: () => now,
            pageTimeoutMs: 25,
            overallTimeoutMs: 100,
            fetch: async (input, init) => {
                const url = requestUrl(input);

                if (url.endsWith('/auth/exchange_user_api_key')) return jsonResponse({ accessToken: token });

                if (url.endsWith('/GetTeams')) return jsonResponse({ teams: [] });

                if (url.endsWith('/GetMe')) return jsonResponse({ userId: 1 });

                return badResponse(url, init);
            },
        });

        const res = await reader.readAccountUsage('secret-key-never-logged', 0, now);

        assert.equal(res.records.length, 0);
        assert.ok(res.error !== null);
        assert.ok(!res.error.includes('secret-key-never-logged'));
    }
});

function cursorRecord(
    overrides: Partial<UsageRecord> & { timestampMs: number; sessionId: string; dedupeKey: string },
): UsageRecord {
    return {
        provider: 'cursor',
        model: 'cursor-claude-sonnet-4-5-high',
        rateModel: 'claude-sonnet-4-5',
        totals: {
            uncachedInputTokens: 1_000,
            cachedInputTokens: 0,
            cacheCreationTokens: 0,
            outputTokens: 200,
            reasoningTokens: 0,
        },
        reportedCostUsd: 0.1,
        speed: 'standard',
        ...overrides,
    };
}

function makeTempDir(t: { onTestFinished: (fn: () => void) => void }, prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));

    t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));

    return dir;
}

test('createCursorUsageStore reuses fresh T3 cache read-only without HTTP calls or modifying T3 stateDir', async (t) => {
    const stateDir = makeTempDir(t, 'lar-t3-state-');
    const cacheDir = makeTempDir(t, 'lar-local-cache-');
    const now = Date.parse('2026-10-20T12:00:00Z');
    const apiKey = 't3-cached-cursor-key';
    const credKey = cursorCredentialKey(apiKey);
    const cachedRecord = cursorRecord({
        timestampMs: now - 5_000,
        sessionId: 'conv-t3',
        dedupeKey: 'cursor-account:acct-1:k1:0',
    });
    const t3CachePath = join(stateDir, CURSOR_ACCOUNT_CACHE_FILE_NAME);
    const t3CacheContent = encodeCursorAccountCaches(
        new Map([
            [
                credKey,
                {
                    accountKey: 'acct-1',
                    sinceMs: 0,
                    untilMs: now - 10_000,
                    fetchedAtMs: now - 10_000,
                    records: [cachedRecord],
                },
            ],
        ]),
    );

    writeFileSync(t3CachePath, t3CacheContent);

    let remoteCalls = 0;
    const reader: CursorUsageReader = {
        async readAccountUsage() {
            remoteCalls++;

            return { accountKey: 'acct-1', records: [], missing: false, error: null };
        },
    };
    const store = createCursorUsageStore({ reader });
    const resolved = await store.readAccounts([apiKey], { nowMs: now, stateDir, cacheDir });

    assert.equal(remoteCalls, 0);
    assert.equal(resolved.get(apiKey)?.accountKey, 'acct-1');
    assert.deepEqual(resolved.get(apiKey)?.transcripts.records('conv-t3', { parsed: 0, records: new Map() }), [
        [cachedRecord],
    ]);
    assert.deepEqual(readdirSync(stateDir), [CURSOR_ACCOUNT_CACHE_FILE_NAME]);
    assert.equal(readFileSync(t3CachePath, 'utf8'), t3CacheContent);
    assert.deepEqual(readdirSync(cacheDir), [], 'no local write needed when T3 cache is fresh');
});

test('createCursorUsageStore fetches stale/missing caches, merges overlap windows, and persists keyed by api-key:<sha256>', async (t) => {
    const stateDir = makeTempDir(t, 'lar-t3-stale-');
    const cacheDir = makeTempDir(t, 'lar-local-persist-');
    const now = Date.parse('2026-10-20T12:00:00Z');
    const apiKey = 'secret-live-cursor-key';
    const credKey = cursorCredentialKey(apiKey);
    const oldRecord = cursorRecord({
        timestampMs: now - 3 * REFETCH_OVERLAP_MS,
        sessionId: 'conv-old',
        dedupeKey: 'cursor-account:acct-2:old:0',
    });
    const overlapOld = cursorRecord({
        timestampMs: now - 200_000,
        sessionId: 'conv-overlap',
        dedupeKey: 'cursor-account:acct-2:overlap-stale:0',
        reportedCostUsd: 0.02,
    });
    const overlapFresh = cursorRecord({
        timestampMs: now - 200_000,
        sessionId: 'conv-overlap',
        dedupeKey: 'cursor-account:acct-2:overlap-final:0',
        reportedCostUsd: 0.08,
    });
    const newRecord = cursorRecord({
        timestampMs: now - 5_000,
        sessionId: 'conv-new',
        dedupeKey: 'cursor-account:acct-2:new:0',
    });

    // Seed stale T3 cache (older than 60s TTL).
    const t3CachePath = join(stateDir, CURSOR_ACCOUNT_CACHE_FILE_NAME);
    const staleUntil = now - 120_000;
    const staleT3Content = encodeCursorAccountCaches(
        new Map([
            [
                credKey,
                {
                    accountKey: 'acct-2',
                    sinceMs: 0,
                    untilMs: staleUntil,
                    fetchedAtMs: staleUntil,
                    records: [oldRecord, overlapOld],
                },
            ],
        ]),
    );

    writeFileSync(t3CachePath, staleT3Content);

    const ranges: { sinceMs: number; endDate: number }[] = [];
    const reader: CursorUsageReader = {
        async readAccountUsage(_key, sinceMs, endDate) {
            ranges.push({ sinceMs, endDate });

            return {
                accountKey: 'acct-2',
                records: [overlapFresh, newRecord],
                missing: false,
                error: null,
            };
        },
    };
    const store = createCursorUsageStore({ reader });
    const resolved = await store.readAccounts([apiKey], { nowMs: now, stateDir, cacheDir });

    assert.deepEqual(ranges, [{ sinceMs: staleUntil - REFETCH_OVERLAP_MS, endDate: now }]);
    assert.equal(readFileSync(t3CachePath, 'utf8'), staleT3Content, 'T3 stateDir left untouched');

    const localCachePath = join(cacheDir, CURSOR_ACCOUNT_CACHE_FILE_NAME);
    const rawPersisted = readFileSync(localCachePath, 'utf8');

    assert.ok(!rawPersisted.includes(apiKey), 'raw API key never persisted');
    assert.ok(rawPersisted.includes(credKey));

    const persisted = decodeCursorAccountCaches(JSON.parse(rawPersisted)).get(credKey);

    assert.deepEqual(
        persisted?.records.map((r) => r.dedupeKey),
        [oldRecord.dedupeKey, overlapFresh.dedupeKey, newRecord.dedupeKey],
    );
    assert.equal(resolved.get(apiKey)?.accountKey, 'acct-2');

    // A fresh store instance reloads Lar Factory's persisted cache without remote calls.
    let restartCalls = 0;
    const restarted = createCursorUsageStore({
        reader: {
            async readAccountUsage() {
                restartCalls++;

                return { accountKey: 'acct-2', records: [], missing: false, error: null };
            },
        },
    });
    const afterRestart = await restarted.readAccounts([apiKey], {
        nowMs: now + 10_000,
        stateDir,
        cacheDir,
    });

    assert.equal(restartCalls, 0);
    assert.deepEqual(afterRestart.get(apiKey)?.transcripts.records('conv-new', { parsed: 0, records: new Map() }), [
        [newRecord],
    ]);
});

test('createCursorUsageStore paces failed fetches with 60s cooldown, narrows span, and returns stale cached records', async (t) => {
    const cacheDir = makeTempDir(t, 'lar-cooldown-cache-');
    const now = Date.parse('2026-10-20T12:00:00Z');
    const retentionStartMs = now - 10 * 60_000;
    const apiKey = 'flaky-cursor-key';
    const cachedRecord = cursorRecord({
        timestampMs: now - 3 * 60_000,
        sessionId: 'conv-cached',
        dedupeKey: 'cursor-account:acct-3:cached:0',
    });

    // Pre-populate stale local cache.
    writeFileSync(
        join(cacheDir, CURSOR_ACCOUNT_CACHE_FILE_NAME),
        encodeCursorAccountCaches(
            new Map([
                [
                    cursorCredentialKey(apiKey),
                    {
                        accountKey: 'acct-3',
                        sinceMs: retentionStartMs,
                        untilMs: now - 2 * 60_000,
                        fetchedAtMs: now - 2 * 60_000,
                        records: [cachedRecord],
                    },
                ],
            ]),
        ),
    );

    const attempts: { sinceMs: number; endDate: number }[] = [];
    let clock = now;
    const store = createCursorUsageStore({
        now: () => clock,
        reader: {
            async readAccountUsage(_key, sinceMs, endDate) {
                attempts.push({ sinceMs, endDate });

                return { accountKey: null, records: [], missing: false, error: 'rate limited' };
            },
        },
    });

    // First attempt fails -> returns previously cached record and enters 60s cooldown.
    const first = await store.readAccounts([apiKey], { nowMs: clock, retentionStartMs, cacheDir });

    assert.equal(attempts.length, 1);
    assert.deepEqual(first.get(apiKey)?.transcripts.records('conv-cached', { parsed: 0, records: new Map() }), [
        [cachedRecord],
    ]);

    // Immediate retry within 60s cooldown makes zero remote calls and still returns cached records.
    clock = now + CURSOR_ACCOUNT_TTL_MS - 1;

    const duringCooldown = await store.readAccounts([apiKey], {
        nowMs: clock,
        retentionStartMs,
        cacheDir,
    });

    assert.equal(attempts.length, 1);
    assert.deepEqual(
        duringCooldown.get(apiKey)?.transcripts.records('conv-cached', { parsed: 0, records: new Map() }),
        [[cachedRecord]],
    );

    // Retry after cooldown expires uses a narrowed span (>= CURSOR_MIN_FETCH_SPAN_MS).
    const firstSpan = attempts[0]!.endDate - attempts[0]!.sinceMs;

    clock = now + CURSOR_ACCOUNT_TTL_MS;
    await store.readAccounts([apiKey], {
        nowMs: clock,
        retentionStartMs,
        cacheDir,
    });
    assert.equal(attempts.length, 2);

    const secondSpan = attempts[1]!.endDate - attempts[1]!.sinceMs;

    assert.ok(secondSpan >= CURSOR_MIN_FETCH_SPAN_MS);
    assert.ok(secondSpan < firstSpan, `expected narrowed span ${secondSpan} < ${firstSpan}`);
});

test('createCursorUsageStore deduplicates multiple API keys for the same account, preferring fresh reads over stale cached ones', async (t) => {
    const cacheDir = makeTempDir(t, 'lar-dedupe-cache-');
    const now = Date.parse('2026-10-20T12:00:00Z');
    const staleRecord = cursorRecord({
        timestampMs: now - 120_000,
        sessionId: 'conv-shared',
        dedupeKey: 'cursor-account:same-acct:stale:0',
        reportedCostUsd: 0.01,
    });
    const freshRecord = cursorRecord({
        timestampMs: now - 120_000,
        sessionId: 'conv-shared',
        dedupeKey: 'cursor-account:same-acct:fresh:0',
        reportedCostUsd: 0.09,
    });

    // key-stale has an older cached copy; key-fresh will fetch fresh records for the same accountKey.
    writeFileSync(
        join(cacheDir, CURSOR_ACCOUNT_CACHE_FILE_NAME),
        encodeCursorAccountCaches(
            new Map([
                [
                    cursorCredentialKey('key-stale'),
                    {
                        accountKey: 'same-acct',
                        sinceMs: 0,
                        untilMs: now - 120_000,
                        fetchedAtMs: now - 120_000,
                        records: [staleRecord],
                    },
                ],
            ]),
        ),
    );

    const store = createCursorUsageStore({
        reader: {
            async readAccountUsage(apiKey) {
                if (apiKey === 'key-stale') {
                    return { accountKey: null, records: [], missing: false, error: 'temporary failure' };
                }

                return {
                    accountKey: 'same-acct',
                    records: [freshRecord],
                    missing: false,
                    error: null,
                };
            },
        },
    });
    const resolved = await store.readAccounts(['key-stale', 'key-fresh'], { nowMs: now, cacheDir });

    assert.equal(resolved.get('key-stale')?.accountKey, 'same-acct');
    assert.equal(resolved.get('key-fresh')?.accountKey, 'same-acct');
    assert.equal(
        resolved.get('key-stale')?.transcripts,
        resolved.get('key-fresh')?.transcripts,
        'both keys share the winning fresh account transcripts',
    );
    assert.deepEqual(resolved.get('key-stale')?.transcripts.records('conv-shared', { parsed: 0, records: new Map() }), [
        [freshRecord],
    ]);
});

test('createCursorUsageReader rejects string-valued tokenUsage and oversized streamed responses without overwriting cached usage', async (t) => {
    const cacheDir = makeTempDir(t, 'lar-malformed-cache-');
    const now = Date.parse('2026-10-20T12:00:00Z');
    const token = fakeJwt({ sub: 'user-malformed', exp: Math.floor((now + 600_000) / 1000) });
    const apiKey = 'malformed-test-key';
    const validRecord = cursorRecord({
        timestampMs: now - 120_000,
        sessionId: 'conv-valid',
        dedupeKey: 'cursor-account:acct-malformed:valid:0',
    });

    writeFileSync(
        join(cacheDir, CURSOR_ACCOUNT_CACHE_FILE_NAME),
        encodeCursorAccountCaches(
            new Map([
                [
                    cursorCredentialKey(apiKey),
                    {
                        accountKey: createHash('sha256').update('user-malformed').digest('hex'),
                        sinceMs: now - 300_000,
                        untilMs: now - 120_000,
                        fetchedAtMs: now - 120_000,
                        records: [validRecord],
                    },
                ],
            ]),
        ),
    );

    // String-valued tokenUsage must be rejected as an error before merging so cached usage survives.
    const malformedStore = createCursorUsageStore({
        now: () => now,
        fetch: async (input) => {
            const url = requestUrl(input);

            if (url.endsWith('/auth/exchange_user_api_key')) return jsonResponse({ accessToken: token });

            if (url.endsWith('/GetTeams')) return jsonResponse({ teams: [] });

            if (url.endsWith('/GetMe')) return jsonResponse({ userId: 3 });

            return jsonResponse({
                totalUsageEventsCount: 1,
                usageEventsDisplay: [
                    {
                        timestamp: String(now - 120_000),
                        model: 'cursor-claude-sonnet-4-5',
                        conversationId: 'conv-valid',
                        tokenUsage: 'corrupted-string-usage',
                    },
                ],
            });
        },
    });
    const afterMalformed = await malformedStore.readAccounts([apiKey], {
        nowMs: now,
        retentionStartMs: now - 300_000,
        cacheDir,
    });

    assert.deepEqual(
        afterMalformed.get(apiKey)?.transcripts.records('conv-valid', { parsed: 0, records: new Map() }),
        [[validRecord]],
        'string-valued tokenUsage must not overwrite cached usage',
    );

    // Oversized streamed response without Content-Length must abort early and return an error.
    let chunksPulled = 0;
    const oversizedReader = createCursorUsageReader({
        now: () => now,
        maxResponseBytes: 4_096,
        fetch: async (input) => {
            const url = requestUrl(input);

            if (url.endsWith('/auth/exchange_user_api_key')) return jsonResponse({ accessToken: token });

            if (url.endsWith('/GetTeams')) return jsonResponse({ teams: [] });

            if (url.endsWith('/GetMe')) return jsonResponse({ userId: 3 });

            const stream = new ReadableStream<Uint8Array>({
                pull(controller) {
                    chunksPulled++;
                    controller.enqueue(new Uint8Array(2_048).fill(65));
                },
            });

            return new Response(stream, { status: 200 });
        },
    });
    const oversized = await oversizedReader.readAccountUsage(apiKey, now - 60_000, now);

    assert.equal(oversized.records.length, 0);
    assert.ok(oversized.error !== null);
    assert.ok(chunksPulled <= 4, `expected stream to stop early, pulled ${chunksPulled} chunks`);
});

test('createCursorUsageStore timestamps failure cooldown on completion so a 60s timeout still enforces full cooldown', async () => {
    const start = Date.parse('2026-10-20T12:00:00Z');
    let clock = start;
    let calls = 0;
    const store = createCursorUsageStore({
        now: () => clock,
        reader: {
            async readAccountUsage() {
                calls++;
                // Simulate a request that takes 60s before timing out.
                clock += CURSOR_ACCOUNT_TTL_MS;

                return { accountKey: null, records: [], missing: false, error: 'timed out' };
            },
        },
    });

    await store.readAccounts(['slow-key'], { nowMs: clock, retentionStartMs: start - 60_000 });
    assert.equal(calls, 1);

    // Immediately after the 60s timeout finishes, cooldown must still block retries for another 60s.
    await store.readAccounts(['slow-key'], {
        nowMs: clock + CURSOR_ACCOUNT_TTL_MS - 1,
        retentionStartMs: start - 60_000,
    });
    assert.equal(calls, 1, 'full 60s cooldown enforced after failure completes');

    clock += CURSOR_ACCOUNT_TTL_MS;
    await store.readAccounts(['slow-key'], { nowMs: clock, retentionStartMs: start - 60_000 });
    assert.equal(calls, 2, 'retry allowed once full cooldown elapses after completion');

    // Background-mode failure also enforces cooldown deterministically once the failing fetch settles.
    let bgCalls = 0;
    let resolveBgAttemptFinished!: () => void;
    const bgAttemptFinished = new Promise<void>((resolve) => {
        resolveBgAttemptFinished = resolve;
    });
    const bgStore = createCursorUsageStore({
        now: () => clock,
        reader: {
            async readAccountUsage() {
                bgCalls++;
                clock += CURSOR_ACCOUNT_TTL_MS;
                queueMicrotask(resolveBgAttemptFinished);

                return { accountKey: null, records: [], missing: false, error: 'timed out' };
            },
        },
    });

    await bgStore.readAccounts(['slow-bg-key'], {
        nowMs: clock,
        retentionStartMs: start - 60_000,
        background: true,
    });
    await bgAttemptFinished;
    await new Promise((resolve) => setTimeout(resolve, 0));

    await bgStore.readAccounts(['slow-bg-key'], {
        nowMs: clock + CURSOR_ACCOUNT_TTL_MS - 1,
        retentionStartMs: start - 60_000,
        background: true,
    });
    assert.equal(bgCalls, 1, 'background cooldown blocks retry until full cooldown elapses after completion');
});

test('createCursorUsageStore protects T3 stateDir through symlink and case aliases and evicts unrelated sessions and stale accounts', async (t) => {
    const stateParent = makeTempDir(t, 'lar-symlink-state-');
    const stateDir = join(stateParent, 'StateDir');
    const caseAliasCacheDir = join(stateParent, 'statedir');
    const linkParent = makeTempDir(t, 'lar-symlink-link-');
    const symlinkCacheDir = join(linkParent, 'alias-to-t3');
    const localCacheDir = makeTempDir(t, 'lar-evict-cache-');

    mkdirSync(stateDir);

    const now = Date.parse('2026-10-20T12:00:00Z');
    const retentionStartMs = now - 2 * REFETCH_OVERLAP_MS;
    const activeKey = 'active-cursor-key';
    const staleKey = 'stale-cursor-key';
    const boardRecord = cursorRecord({
        timestampMs: now - 10_000,
        sessionId: 'conv-board',
        dedupeKey: 'cursor-account:acct-evict:board:0',
    });
    const unrelatedRecord = cursorRecord({
        timestampMs: now - 10_000,
        sessionId: 'conv-unrelated',
        dedupeKey: 'cursor-account:acct-evict:unrelated:0',
    });

    symlinkSync(stateDir, symlinkCacheDir);

    const t3CachePath = join(stateDir, CURSOR_ACCOUNT_CACHE_FILE_NAME);
    const t3Initial = encodeCursorAccountCaches(
        new Map([
            [
                cursorCredentialKey(activeKey),
                {
                    accountKey: 'acct-evict',
                    sinceMs: retentionStartMs - 1_000,
                    untilMs: now - 120_000,
                    fetchedAtMs: now - 120_000,
                    records: [boardRecord],
                },
            ],
        ]),
    );

    writeFileSync(t3CachePath, t3Initial);

    const store = createCursorUsageStore({
        now: () => now,
        reader: {
            async readAccountUsage() {
                return {
                    accountKey: 'acct-evict',
                    records: [boardRecord, unrelatedRecord],
                    missing: false,
                    error: null,
                };
            },
        },
    });

    // Symlink alias to stateDir must never overwrite T3's cache.
    await store.readAccounts([activeKey], {
        nowMs: now,
        retentionStartMs,
        stateDir,
        cacheDir: symlinkCacheDir,
        sessionIds: new Set(['conv-board']),
    });
    assert.equal(readFileSync(t3CachePath, 'utf8'), t3Initial, 'T3 cache untouched through symlink cacheDir');
    assert.deepEqual(readdirSync(stateDir), [CURSOR_ACCOUNT_CACHE_FILE_NAME]);

    // Case-alias to stateDir on case-insensitive volumes must also never overwrite T3's cache.
    const sameInodeAsStateDir = (() => {
        try {
            const a = statSync(stateDir, { bigint: true });
            const b = statSync(caseAliasCacheDir, { bigint: true });

            return a.dev === b.dev && a.ino === b.ino;
        } catch {
            return false;
        }
    })();

    if (sameInodeAsStateDir) {
        await store.readAccounts([activeKey], {
            nowMs: now + CURSOR_ACCOUNT_TTL_MS + 1_000,
            retentionStartMs,
            stateDir,
            cacheDir: caseAliasCacheDir,
            sessionIds: new Set(['conv-board']),
        });
        assert.equal(readFileSync(t3CachePath, 'utf8'), t3Initial, 'T3 cache untouched through case-alias cacheDir');
        assert.deepEqual(readdirSync(stateDir), [CURSOR_ACCOUNT_CACHE_FILE_NAME]);
    }

    // Seed local cache with a stale credential and an unrelated conversation; persistence evicts both.
    const localCachePath = join(localCacheDir, CURSOR_ACCOUNT_CACHE_FILE_NAME);

    writeFileSync(
        localCachePath,
        encodeCursorAccountCaches(
            new Map([
                [
                    cursorCredentialKey(staleKey),
                    {
                        accountKey: 'acct-stale',
                        sinceMs: retentionStartMs,
                        untilMs: now - 120_000,
                        fetchedAtMs: now - 120_000,
                        records: [unrelatedRecord],
                    },
                ],
                [
                    cursorCredentialKey(activeKey),
                    {
                        accountKey: 'acct-evict',
                        sinceMs: retentionStartMs,
                        untilMs: now - 120_000,
                        fetchedAtMs: now - 120_000,
                        records: [boardRecord, unrelatedRecord],
                    },
                ],
            ]),
        ),
    );

    const evictingStore = createCursorUsageStore({
        now: () => now,
        reader: {
            async readAccountUsage() {
                return {
                    accountKey: 'acct-evict',
                    records: [boardRecord, unrelatedRecord],
                    missing: false,
                    error: null,
                };
            },
        },
    });

    await evictingStore.readAccounts([activeKey], {
        nowMs: now,
        retentionStartMs,
        cacheDir: localCacheDir,
        sessionIds: new Set(['conv-board']),
    });

    const persisted = decodeCursorAccountCaches(JSON.parse(readFileSync(localCachePath, 'utf8')));

    assert.equal(persisted.has(cursorCredentialKey(staleKey)), false, 'stale account entry evicted');
    assert.deepEqual(
        persisted.get(cursorCredentialKey(activeKey))?.records.map((r) => r.sessionId),
        ['conv-board'],
        'unrelated conversations excluded from persisted cache',
    );
});

test('createCursorUsageStore background mode serves cached records immediately, deduplicates in-flight fetches, and notifies onRefresh', async () => {
    const now = Date.parse('2026-10-20T12:00:00Z');
    const freshRecord = cursorRecord({
        timestampMs: now - 5_000,
        sessionId: 'conv-bg',
        dedupeKey: 'cursor-account:acct-bg:1:0',
    });
    let calls = 0;
    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>((resolve) => {
        releaseFetch = resolve;
    });
    const store = createCursorUsageStore({
        now: () => now,
        reader: {
            async readAccountUsage() {
                calls++;
                await fetchGate;

                return {
                    accountKey: 'acct-bg',
                    records: [freshRecord],
                    missing: false,
                    error: null,
                };
            },
        },
    });

    let refreshCount = 0;
    let resolveRefreshed!: () => void;
    const refreshed = new Promise<void>((resolve) => {
        resolveRefreshed = resolve;
    });
    const onRefresh = () => {
        refreshCount++;
        resolveRefreshed();
    };

    // Two concurrent background reads return immediately without awaiting the pending fetch and deduplicate to 1 fetch.
    const first = await store.readAccounts(['bg-key'], {
        nowMs: now,
        retentionStartMs: now - 60_000,
        background: true,
        onRefresh,
    });
    const second = await store.readAccounts(['bg-key'], {
        nowMs: now,
        retentionStartMs: now - 60_000,
        background: true,
        onRefresh,
    });

    assert.equal(first.size, 0);
    assert.equal(second.size, 0);
    assert.equal(calls, 1, 'concurrent reads deduplicated to one in-flight fetch');
    assert.equal(refreshCount, 0);

    releaseFetch();
    await refreshed;
    assert.equal(refreshCount, 1);

    const afterRefresh = await store.readAccounts(['bg-key'], {
        nowMs: now + 1_000,
        retentionStartMs: now - 60_000,
        background: true,
    });

    assert.equal(calls, 1, 'now served from fresh cache without another fetch');
    assert.deepEqual(afterRefresh.get('bg-key')?.transcripts.records('conv-bg', { parsed: 0, records: new Map() }), [
        [freshRecord],
    ]);
});

test('createCursorUsageStore backfills retention window when a newly visible conversation was previously pruned', async () => {
    const now = Date.parse('2026-10-20T12:00:00Z');
    const hour = 60 * 60 * 1000;
    const retentionStartMs = now - 4 * hour;
    const oldConvRecord = cursorRecord({
        timestampMs: now - 3 * hour,
        sessionId: 'conv-old',
        dedupeKey: 'cursor-account:acct-backfill:old:0',
    });
    const newConvRecord = cursorRecord({
        timestampMs: now - 2 * hour,
        sessionId: 'conv-new',
        dedupeKey: 'cursor-account:acct-backfill:new:0',
    });
    const fetchRanges: { sinceMs: number; untilMs: number }[] = [];
    const store = createCursorUsageStore({
        now: () => now,
        reader: {
            async readAccountUsage(_apiKey, sinceMs, untilMs) {
                fetchRanges.push({ sinceMs, untilMs });

                return {
                    accountKey: 'acct-backfill',
                    records: [oldConvRecord, newConvRecord].filter(
                        (record) => record.timestampMs >= sinceMs && record.timestampMs <= untilMs,
                    ),
                    missing: false,
                    error: null,
                };
            },
        },
    });

    // Initial read only tracks conv-old, so conv-new's 2-hour-old usage is pruned from cache.
    const first = await store.readAccounts(['backfill-key'], {
        nowMs: now,
        retentionStartMs,
        sessionIds: new Set(['conv-old']),
    });

    assert.equal(fetchRanges.length, 1);
    assert.deepEqual(first.get('backfill-key')?.transcripts.records('conv-old', { parsed: 0, records: new Map() }), [
        [oldConvRecord],
    ]);
    assert.deepEqual(first.get('backfill-key')?.transcripts.records('conv-new', { parsed: 0, records: new Map() }), []);

    // When conv-new appears on the board, even within TTL, the store backfills the full retention window.
    const second = await store.readAccounts(['backfill-key'], {
        nowMs: now + 10_000,
        retentionStartMs,
        sessionIds: new Set(['conv-old', 'conv-new']),
    });

    assert.equal(fetchRanges.length, 2);
    assert.equal(fetchRanges[1]?.sinceMs, retentionStartMs, 'backfill fetches from retentionStartMs, not 1h overlap');
    assert.deepEqual(second.get('backfill-key')?.transcripts.records('conv-old', { parsed: 0, records: new Map() }), [
        [oldConvRecord],
    ]);
    assert.deepEqual(second.get('backfill-key')?.transcripts.records('conv-new', { parsed: 0, records: new Map() }), [
        [newConvRecord],
    ]);

    // Subsequent read with the same covered sessions hits the fresh cache without refetching.
    await store.readAccounts(['backfill-key'], {
        nowMs: now + 15_000,
        retentionStartMs,
        sessionIds: new Set(['conv-old', 'conv-new']),
    });
    assert.equal(fetchRanges.length, 2, 'covered sessions stay cached within TTL');
});

test('createCursorUsageStore evicts empty scopes, preserves newer accounts across out-of-order completion, and drops sign-out commits', async (t) => {
    const cacheDir = makeTempDir(t, 'cursor-scope-eviction-');
    const cachePath = join(cacheDir, CURSOR_ACCOUNT_CACHE_FILE_NAME);
    const now = Date.parse('2026-10-20T12:00:00Z');
    const retentionStartMs = now - 60_000;
    const recordA = cursorRecord({
        timestampMs: now - 10_000,
        sessionId: 'conv-a',
        dedupeKey: 'cursor-account:acct-a:1:0',
    });
    const recordB = cursorRecord({
        timestampMs: now - 5_000,
        sessionId: 'conv-b',
        dedupeKey: 'cursor-account:acct-b:1:0',
    });

    // 1. Out-of-order completion: slow key-a finishes after fast key-b and must not evict key-b.
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => {
        releaseA = resolve;
    });
    let bRefreshDone!: () => void;
    const bRefreshed = new Promise<void>((resolve) => {
        bRefreshDone = resolve;
    });
    let aFinished = false;
    let aRefreshDone!: () => void;
    const aRefreshed = new Promise<void>((resolve) => {
        aRefreshDone = resolve;
    });

    const store = createCursorUsageStore({
        now: () => now,
        reader: {
            async readAccountUsage(apiKey) {
                if (apiKey === 'key-a') {
                    await gateA;
                    aFinished = true;

                    return { accountKey: 'acct-a', records: [recordA], missing: false, error: null };
                }

                return { accountKey: 'acct-b', records: [recordB], missing: false, error: null };
            },
        },
    });

    await store.readAccounts(['key-a'], {
        nowMs: now,
        retentionStartMs,
        cacheDir,
        sessionIds: new Set(['conv-a']),
        background: true,
        onRefresh: () => {
            if (aFinished) aRefreshDone();
        },
    });

    // While key-a is in flight, key-b is added and completes in the background first.
    await store.readAccounts(['key-a', 'key-b'], {
        nowMs: now + 1_000,
        retentionStartMs,
        cacheDir,
        sessionIds: new Set(['conv-a', 'conv-b']),
        background: true,
        onRefresh: () => bRefreshDone(),
    });
    await bRefreshed;

    // Release slow key-a and wait for its background refresh and persistence to finish.
    releaseA();
    await aRefreshed;

    const persistedBoth = decodeCursorAccountCaches(JSON.parse(readFileSync(cachePath, 'utf8')));

    assert.equal(persistedBoth.has(cursorCredentialKey('key-a')), true, 'key-a persisted');
    assert.equal(persistedBoth.has(cursorCredentialKey('key-b')), true, 'newer key-b preserved across slow key-a');

    // 2. Removing all credentials (empty scope) evicts persisted entries from local cache.
    await store.readAccounts([], {
        nowMs: now + 2_000,
        retentionStartMs,
        cacheDir,
        sessionIds: new Set(),
    });

    const persistedEmpty = decodeCursorAccountCaches(JSON.parse(readFileSync(cachePath, 'utf8')));

    assert.equal(persistedEmpty.size, 0, 'empty credential scope clears persisted local cache');

    // 3. Sign-out during a pending background refresh drops the stale commit and does not repersist.
    let releaseSignOut!: () => void;
    const gateSignOut = new Promise<void>((resolve) => {
        releaseSignOut = resolve;
    });
    let signOutRefreshCalls = 0;
    const signOutStore = createCursorUsageStore({
        now: () => now,
        reader: {
            async readAccountUsage() {
                await gateSignOut;

                return { accountKey: 'acct-a', records: [recordA], missing: false, error: null };
            },
        },
    });

    await signOutStore.readAccounts(['key-a'], {
        nowMs: now,
        retentionStartMs,
        cacheDir,
        sessionIds: new Set(['conv-a']),
        background: true,
        onRefresh: () => {
            signOutRefreshCalls++;
        },
    });

    // Sign out while key-a refresh is still in flight.
    await signOutStore.readAccounts([], {
        nowMs: now + 1_000,
        retentionStartMs,
        cacheDir,
        sessionIds: new Set(),
    });

    releaseSignOut();
    await new Promise((resolve) => setTimeout(resolve, 20));

    const persistedAfterSignOut = decodeCursorAccountCaches(JSON.parse(readFileSync(cachePath, 'utf8')));

    assert.equal(persistedAfterSignOut.size, 0, 'signed-out credential is not repersisted');
    assert.equal(signOutRefreshCalls, 0, 'dropped sign-out commit does not notify onRefresh');
});

test('createCursorUsageStore enforces shared per-refresh byte budget across paginated pages and preserves cached records', async () => {
    const now = Date.parse('2026-10-20T12:00:00Z');
    const token = fakeJwt({ sub: 'budget-sub', exp: Math.floor((now + 600_000) / 1000) });
    const apiKey = 'budget-key';
    let serveMultiPage = false;

    const store = createCursorUsageStore({
        now: () => now,
        pageSize: 1,
        maxResponseBytes: 4_096,
        maxRefreshBytes: 1_200,
        fetch: async (input, init) => {
            const url = requestUrl(input);

            if (url.endsWith('/auth/exchange_user_api_key')) return jsonResponse({ accessToken: token });

            if (url.endsWith('/GetTeams')) return jsonResponse({ teams: [] });

            if (url.endsWith('/GetMe')) return jsonResponse({ userId: 7 });

            const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { page?: number };
            const page = body.page ?? 1;

            if (!serveMultiPage) {
                return jsonResponse({
                    totalUsageEventsCount: 1,
                    usageEventsDisplay:
                        page === 1
                            ? [
                                  {
                                      timestamp: String(now - 5_000),
                                      model: 'gpt-5',
                                      conversationId: 'conv-budget',
                                      tokenUsage: { inputTokens: 42, outputTokens: 8, totalCents: 1 },
                                  },
                              ]
                            : [],
                });
            }

            // Each page is ~350 bytes (well under maxResponseBytes=4096), but 4 pages exceed maxRefreshBytes=1200.
            return jsonResponse({
                totalUsageEventsCount: 4,
                usageEventsDisplay: [
                    {
                        timestamp: String(now - page * 1_000),
                        model: `gpt-5-padding-${'x'.repeat(200)}`,
                        conversationId: 'conv-budget',
                        tokenUsage: { inputTokens: 100, outputTokens: 20, totalCents: 2 },
                    },
                ],
            });
        },
    });

    // Seed a valid cached record first.
    const initial = await store.readAccounts([apiKey], {
        nowMs: now,
        retentionStartMs: now - 60_000,
    });
    const initialRecords = initial.get(apiKey)?.transcripts.records('conv-budget', { parsed: 0, records: new Map() });

    assert.equal(initialRecords?.[0]?.length, 1);
    assert.equal(initialRecords?.[0]?.[0]?.totals.uncachedInputTokens, 42);

    // After TTL expires, multi-page refresh exceeds shared maxRefreshBytes -> aborts and preserves cached record.
    serveMultiPage = true;

    const afterBudgetExceeded = await store.readAccounts([apiKey], {
        nowMs: now + CURSOR_ACCOUNT_TTL_MS + 1_000,
        retentionStartMs: now - 60_000,
    });
    const preserved = afterBudgetExceeded
        .get(apiKey)
        ?.transcripts.records('conv-budget', { parsed: 0, records: new Map() });

    assert.equal(preserved?.[0]?.length, 1, 'previously cached record preserved when shared refresh budget exceeded');
    assert.equal(preserved?.[0]?.[0]?.totals.uncachedInputTokens, 42);
});
