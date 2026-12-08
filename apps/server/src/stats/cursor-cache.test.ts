import assert from 'node:assert/strict';
import { test } from 'vite-plus/test';

import {
    cursorCredentialKey,
    decodeCursorAccountCaches,
    encodeCursorAccountCaches,
    mergeCursorFetch,
} from './cursor-cache.ts';
import type { CursorAccountCache } from './cursor-cache.ts';
import type { UsageRecord } from './usage-record.ts';

function record(overrides: Partial<UsageRecord> & { timestampMs: number; dedupeKey: string }): UsageRecord {
    return {
        provider: 'cursor',
        model: 'cursor-claude-sonnet-4-5-high',
        rateModel: 'claude-sonnet-4-5',
        sessionId: 'conv-1',
        totals: {
            uncachedInputTokens: 100,
            cachedInputTokens: 20,
            cacheCreationTokens: 10,
            outputTokens: 50,
            reasoningTokens: 0,
        },
        reportedCostUsd: 0.05,
        speed: 'standard',
        ...overrides,
    };
}

test('encodeCursorAccountCaches and decodeCursorAccountCaches round-trip v2 caches, reconstruct rateModel, drop malformed accounts whole, and omit raw keys', () => {
    const rawKey = 'secret-cursor-api-key-plain';
    const credKey = cursorCredentialKey(rawKey);
    const cache: CursorAccountCache = {
        accountKey: 'acct-hash-1',
        sinceMs: 1_000,
        untilMs: 5_000,
        fetchedAtMs: 5_000,
        records: [
            record({
                timestampMs: 2_000,
                model: 'cursor-grok-3-fast',
                rateModel: 'xai/grok-3',
                sessionId: 'conv-a',
                dedupeKey: 'cursor-account:acct-hash-1:k1:0',
            }),
            record({
                timestampMs: 3_000,
                model: 'cursor-claude-sonnet-4-5-thinking-high',
                rateModel: 'claude-sonnet-4-5',
                sessionId: 'conv-a',
                reportedCostUsd: null,
                dedupeKey: 'cursor-account:acct-hash-1:k2:0',
            }),
        ],
    };

    const encoded = encodeCursorAccountCaches(new Map([[credKey, cache]]));

    assert.ok(!encoded.includes(rawKey), 'raw API key must never appear in encoded cache');
    assert.ok(encoded.includes(credKey));

    const parsed = JSON.parse(encoded) as { version: number; strings: string[]; accounts: Record<string, unknown> };

    assert.equal(parsed.version, 2);
    assert.ok(Array.isArray(parsed.strings));

    const decoded = decodeCursorAccountCaches(parsed);

    assert.deepEqual(decoded.get(credKey), cache);

    // Malformed account with one bad record must be dropped whole while valid accounts survive.
    const withMalformed = {
        ...parsed,
        accounts: {
            ...parsed.accounts,
            'api-key:bad-account': {
                accountKey: 'acct-bad',
                sinceMs: 0,
                untilMs: 5_000,
                fetchedAtMs: 5_000,
                records: [
                    [2_000, 0, 1, 10, 0, 0, 5, null, 'k-ok'],
                    [3_000, 999, 1, 10, 0, 0, 5, null, 'k-bad-model-index'],
                ],
            },
        },
    };
    const decodedMixed = decodeCursorAccountCaches(withMalformed);

    assert.equal(decodedMixed.size, 1);
    assert.ok(decodedMixed.has(credKey));
    assert.ok(!decodedMixed.has('api-key:bad-account'));
});

test('mergeCursorFetch replaces refetched range, preserves non-overlapping records, and prunes before retentionStartMs', () => {
    const initial: CursorAccountCache = {
        accountKey: 'acct-1',
        sinceMs: 1_000,
        untilMs: 10_000,
        fetchedAtMs: 10_000,
        records: [
            record({ timestampMs: 1_500, dedupeKey: 'k-pruned' }),
            record({ timestampMs: 4_000, dedupeKey: 'k-kept' }),
            record({ timestampMs: 8_000, dedupeKey: 'k-stale-in-overlap', reportedCostUsd: 0.01 }),
        ],
    };

    const refetched = [
        record({ timestampMs: 8_000, dedupeKey: 'k-finalized-in-overlap', reportedCostUsd: 0.09 }),
        record({ timestampMs: 11_000, dedupeKey: 'k-new' }),
    ];

    const merged = mergeCursorFetch(initial, 'acct-1', { sinceMs: 7_000, untilMs: 12_000 }, refetched, 12_000, 2_000);

    assert.equal(merged.changed, true);
    assert.equal(merged.cache.sinceMs, 2_000);
    assert.equal(merged.cache.untilMs, 12_000);
    assert.equal(merged.cache.fetchedAtMs, 12_000);
    assert.deepEqual(
        merged.cache.records.map((r) => r.dedupeKey),
        ['k-kept', 'k-finalized-in-overlap', 'k-new'],
    );

    // Repeating the same range with identical keys reports changed: false.
    const unchanged = mergeCursorFetch(
        merged.cache,
        'acct-1',
        { sinceMs: 7_000, untilMs: 12_000 },
        refetched,
        13_000,
        2_000,
    );

    assert.equal(unchanged.changed, false);
    assert.equal(unchanged.cache.fetchedAtMs, 13_000);
});
