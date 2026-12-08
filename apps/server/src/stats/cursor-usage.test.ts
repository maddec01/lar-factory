import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
import { createCursorUsageReader, createCursorUsageStore, cursorRateModel } from './cursor-usage.ts';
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

test('cursorRateModel strips cursor prefix, thinking/effort/fast suffixes, and prefixes xai/ for grok models', () => {
    assert.equal(cursorRateModel('cursor-claude-sonnet-4-5-thinking-high-fast'), 'claude-sonnet-4-5');
    assert.equal(cursorRateModel('cursor-grok-code-fast'), 'xai/grok-code');
    assert.equal(cursorRateModel('grok-3-thinking-medium'), 'xai/grok-3');
    assert.equal(cursorRateModel('gpt-5-xhigh'), 'gpt-5');
    assert.equal(cursorRateModel('claude-opus-4-6-max'), 'claude-opus-4-6');
});

test('createCursorUsageReader exchanges API key with redirect:error, paginates personal and team scopes, and deduplicates overlapping boundaries', async () => {
    const now = Date.parse('2026-10-20T12:00:00Z');
    const token = fakeJwt({ sub: 'user-sub-1', exp: Math.floor((now + 600_000) / 1000) });
    const requests: { url: string; init: RequestInit; body: Record<string, unknown> }[] = [];

    const sharedEvent = {
        timestamp: String(now - 5_000),
        model: 'cursor-claude-sonnet-4-5-high',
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
            model: 'cursor-grok-3-fast',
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
            model: 'cursor-claude-sonnet-4-5',
            conversationId: 'conv-2',
            tokenUsage: { inputTokens: 50, outputTokens: 25 },
        },
    ];
    const teamEvent = {
        timestamp: String(now - 3_000),
        model: 'gpt-5-medium',
        conversationId: 'conv-team',
        tokenUsage: { inputTokens: 600, outputTokens: 150, totalCents: 8 },
    };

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
                totalUsageEventsCount: 1,
                usageEventsDisplay: [teamEvent],
            });
        }

        return new Response('not found', { status: 404 });
    };

    const reader = createCursorUsageReader({ fetch: mockFetch, now: () => now, pageSize: 2 });
    const result = await reader.readAccountUsage('test-cursor-key', now - 60_000.7, now - 0.2);

    assert.equal(result.error, null);
    assert.equal(result.accountKey, createHash('sha256').update('user-sub-1').digest('hex'));
    assert.equal(result.records.length, 4);

    const bySession = (id: string) => result.records.filter((r) => r.sessionId === id);

    assert.equal(bySession('conv-1').length, 2, 'overlapping boundary copy removed');
    assert.equal(bySession('conv-1')[0]!.rateModel, 'xai/grok-3');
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
    assert.equal(bySession('conv-team')[0]!.rateModel, 'gpt-5');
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
    const store = createCursorUsageStore({
        reader: {
            async readAccountUsage(_key, sinceMs, endDate) {
                attempts.push({ sinceMs, endDate });

                return { accountKey: null, records: [], missing: false, error: 'rate limited' };
            },
        },
    });

    // First attempt fails -> returns previously cached record and enters 60s cooldown.
    const first = await store.readAccounts([apiKey], { nowMs: now, retentionStartMs, cacheDir });

    assert.equal(attempts.length, 1);
    assert.deepEqual(first.get(apiKey)?.transcripts.records('conv-cached', { parsed: 0, records: new Map() }), [
        [cachedRecord],
    ]);

    // Immediate retry within 60s cooldown makes zero remote calls and still returns cached records.
    const duringCooldown = await store.readAccounts([apiKey], {
        nowMs: now + CURSOR_ACCOUNT_TTL_MS - 1,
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

    await store.readAccounts([apiKey], {
        nowMs: now + CURSOR_ACCOUNT_TTL_MS,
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
