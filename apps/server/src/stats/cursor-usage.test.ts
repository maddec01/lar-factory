import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'vite-plus/test';

import { createCursorUsageReader, cursorRateModel } from './cursor-usage.ts';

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
