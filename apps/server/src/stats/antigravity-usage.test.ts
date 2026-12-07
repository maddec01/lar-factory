import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'vite-plus/test';

import { tempDir } from '../../test/stats-db.ts';
import { antigravityRateModel, antigravitySessions } from './antigravity-usage.ts';
import { createReadTrace } from './read-trace.ts';

function protoNumber(field: number, value: number): number[] {
    const varint = (n: number) => {
        const bytes: number[] = [];

        do {
            const byte = n % 128;

            n = Math.floor(n / 128);
            bytes.push(byte + (n > 0 ? 128 : 0));
        } while (n > 0);

        return bytes;
    };

    return [...varint(field * 8), ...varint(value)];
}

function protoBytes(field: number, bytes: readonly number[]): number[] {
    const encoded = protoNumber(field, bytes.length);

    encoded[0] = encoded[0]! + 2;

    return [...encoded, ...bytes];
}

function protoText(field: number, value: string): number[] {
    return protoBytes(field, [...Buffer.from(value)]);
}

function createConversationDb(
    dbPath: string,
    seed: {
        generations?: readonly (readonly [number, Uint8Array])[];
        steps?: readonly (readonly [number, Uint8Array | null])[];
        trajectory?: Uint8Array;
    },
) {
    const db = new DatabaseSync(dbPath);

    try {
        db.exec('CREATE TABLE gen_metadata (idx INTEGER, data BLOB)');
        db.exec('CREATE TABLE steps (idx INTEGER, metadata BLOB)');

        for (const [idx, data] of seed.generations ?? []) {
            db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(idx, data);
        }

        for (const [idx, data] of seed.steps ?? []) {
            db.prepare('INSERT INTO steps VALUES (?, ?)').run(idx, data);
        }

        if (seed.trajectory !== undefined) {
            db.exec('CREATE TABLE trajectory_metadata_blob (data BLOB)');
            db.prepare('INSERT INTO trajectory_metadata_blob VALUES (?)').run(seed.trajectory);
        }
    } finally {
        db.close();
    }
}

const emptyPinned = { records: new Map(), parsed: 0 };

test('antigravitySessions parses generation, step, and retry protobufs, deduplicating shared response IDs', async (t) => {
    const root = tempDir(t, 'lar-antigravity-parse-');
    const conversations = join(root, 'conversations');

    mkdirSync(conversations, { recursive: true });

    const stamp = protoNumber(1, 1_780_000_000);
    const primaryUsage = [
        ...protoNumber(2, 100), // uncachedInputTokens
        ...protoNumber(3, 40), // outputTokens
        ...protoNumber(4, 5), // cacheCreationTokens
        ...protoNumber(5, 20), // cachedInputTokens
        ...protoNumber(9, 10), // reasoningTokens
        ...protoText(11, 'response-1'),
    ];
    // Retry on a different model (1026 = claude-opus-4-6) with reasoning + visible output exceeding field 3.
    const retryUsage = [
        ...protoNumber(1, 1026),
        ...protoNumber(2, 12),
        ...protoNumber(3, 3),
        ...protoNumber(9, 4),
        ...protoNumber(10, 5),
        ...protoText(11, 'retry-1'),
    ];
    const generation = protoBytes(1, [
        ...protoBytes(4, primaryUsage),
        ...protoText(19, 'Gemini 3.8 Flash (Medium)'),
        ...protoBytes(9, protoBytes(4, stamp)),
    ]);
    const step = [
        ...protoBytes(9, primaryUsage),
        ...protoBytes(8, stamp),
        ...protoBytes(28, protoBytes(2, retryUsage)),
    ];

    createConversationDb(join(conversations, 'session-1.db'), {
        generations: [[0, new Uint8Array(generation)]],
        steps: [
            [0, new Uint8Array(step)],
            [1, null],
        ],
    });

    const discovered = await antigravitySessions(root, createReadTrace());
    const records = discovered.records('session-1', emptyPinned).flat();

    assert.equal(records.length, 2);

    const primary = records.find((r) => r.dedupeKey === 'antigravity:11:response-1');
    const retry = records.find((r) => r.dedupeKey === 'antigravity:11:retry-1');

    assert.deepEqual(primary, {
        provider: 'antigravity',
        sessionId: 'session-1',
        timestampMs: 1_780_000_000_000,
        model: 'gemini-3.8-flash-medium',
        rateModel: 'gemini-3.8-flash',
        totals: {
            uncachedInputTokens: 100,
            cachedInputTokens: 20,
            cacheCreationTokens: 5,
            outputTokens: 40,
            reasoningTokens: 10,
        },
        reportedCostUsd: null,
        speed: 'standard',
        dedupeKey: 'antigravity:11:response-1',
    });
    assert.deepEqual(retry, {
        provider: 'antigravity',
        sessionId: 'session-1',
        timestampMs: 1_780_000_000_000,
        model: 'claude-opus-4-6',
        totals: {
            uncachedInputTokens: 12,
            cachedInputTokens: 0,
            cacheCreationTokens: 0,
            outputTokens: 9,
            reasoningTokens: 4,
        },
        reportedCostUsd: null,
        speed: 'standard',
        dedupeKey: 'antigravity:11:retry-1',
    });
});

test('antigravitySessions learns model IDs across roots, merges multi-key copies, and resolves rate models', async (t) => {
    const rootA = tempDir(t, 'lar-ag-root-a-');
    const rootB = tempDir(t, 'lar-ag-root-b-');

    mkdirSync(join(rootA, 'conversations'), { recursive: true });
    mkdirSync(join(rootB, 'conversations'), { recursive: true });

    const trajStamp = protoBytes(2, protoNumber(1, 1_780_000_500));

    // Root A teaches numeric model ID 9999 -> gemini-4-neon (high) and carries key 11 + key 12.
    const genA = protoBytes(1, [
        ...protoNumber(3, 9999),
        ...protoText(19, 'Gemini 4 Neon (High)'),
        ...protoBytes(4, [
            ...protoNumber(2, 50),
            ...protoNumber(3, 10),
            ...protoText(11, 'resp-shared'),
            ...protoText(12, 'req-shared'),
        ]),
    ]);

    createConversationDb(join(rootA, 'conversations', 'sess-a.db'), {
        generations: [[0, new Uint8Array(genA)]],
        trajectory: new Uint8Array(trajStamp),
    });

    // Root B has an unnamed record using numeric ID 9999 (resolved via learning from Root A)
    // plus a copy of resp-shared identified only by key 12 with a larger output token count.
    const stepB1 = [
        ...protoBytes(24, protoNumber(1, 9999)),
        ...protoBytes(9, [...protoNumber(2, 200), ...protoNumber(3, 30), ...protoText(11, 'resp-b')]),
        ...protoBytes(8, protoNumber(1, 1_780_001_000)),
    ];
    const stepB2 = [
        ...protoBytes(9, [...protoNumber(2, 50), ...protoNumber(3, 25), ...protoText(12, 'req-shared')]),
        ...protoBytes(8, protoNumber(1, 1_780_000_600)),
    ];

    createConversationDb(join(rootB, 'conversations', 'sess-b.db'), {
        steps: [
            [0, new Uint8Array(stepB1)],
            [1, new Uint8Array(stepB2)],
        ],
    });

    const discovered = await antigravitySessions([rootA, rootB], createReadTrace());
    const recsA = discovered.records('sess-a', emptyPinned).flat();
    const recsB = discovered.records('sess-b', emptyPinned).flat();

    // Shared record stays attributed to sess-a with merged max output (25) and better step timestamp.
    assert.equal(recsA.length, 1);
    assert.equal(recsA[0]?.totals.outputTokens, 25);
    assert.equal(recsA[0]?.timestampMs, 1_780_000_600_000);
    assert.equal(recsA[0]?.model, 'gemini-4-neon-high');
    assert.equal(recsA[0]?.rateModel, 'gemini-4-neon');

    // sess-b only has resp-b, with model learned from rootA.
    assert.equal(recsB.length, 1);
    assert.equal(recsB[0]?.model, 'gemini-4-neon-high');
    assert.equal(recsB[0]?.rateModel, 'gemini-4-neon');

    // Rate model aliases match T3 Code's antigravityRateModel.
    assert.equal(antigravityRateModel('gemini-pro-orchestrator-neon'), 'gemini-4-neon');
    assert.equal(antigravityRateModel('gemini-pro-orchestrator-argon'), 'gemini-4-argon');
    assert.equal(antigravityRateModel('gemini-pro-orchestrator'), 'gemini-4-carbon');
    assert.equal(antigravityRateModel('gemini-3-flash-agent-a'), 'gemini-3.5-flash');
    assert.equal(antigravityRateModel('gemini-3-flash-high'), 'gemini-3-flash-preview');
    assert.equal(antigravityRateModel('gemini-3.7-flash-safety-le'), 'gemini-3.7-flash');
});

test('antigravitySessions fails soft on missing roots, non-conversation DBs, and corrupt files', async (t) => {
    const root = tempDir(t, 'lar-ag-corrupt-');
    const conversations = join(root, 'conversations');

    mkdirSync(conversations, { recursive: true });

    // Non-conversation SQLite DB (e.g. conversation_summaries.db)
    const summaryDb = new DatabaseSync(join(conversations, 'conversation_summaries.db'));

    summaryDb.exec('CREATE TABLE summaries (id TEXT PRIMARY KEY)');
    summaryDb.close();

    // Corrupt SQLite file
    writeFileSync(join(conversations, 'corrupt.db'), 'not a sqlite database');

    // Valid SQLite DB with corrupt protobuf blob
    createConversationDb(join(conversations, 'bad-proto.db'), {
        generations: [[0, new Uint8Array([0xff, 0xff, 0xff])]],
    });

    // Valid session alongside corrupt ones
    const validGen = protoBytes(1, [
        ...protoNumber(3, 1532),
        ...protoBytes(4, [...protoNumber(2, 80), ...protoNumber(3, 20), ...protoText(11, 'ok-1')]),
        ...protoBytes(9, protoBytes(4, protoNumber(1, 1_780_000_000))),
    ]);

    createConversationDb(join(conversations, 'good.db'), {
        generations: [[0, new Uint8Array(validGen)]],
    });

    const discovered = await antigravitySessions([join(root, 'does-not-exist'), root], createReadTrace());
    const good = discovered.records('good', emptyPinned).flat();

    assert.equal(good.length, 1);
    assert.equal(good[0]?.model, 'gemini-4-neon');
    assert.equal(good[0]?.totals.uncachedInputTokens, 80);
    assert.equal(good[0]?.totals.outputTokens, 20);
    assert.deepEqual(discovered.records('corrupt', emptyPinned), []);
    assert.deepEqual(discovered.records('bad-proto', emptyPinned), []);
});

test('antigravitySessions skips symlinked .db entries', async (t) => {
    const root = tempDir(t, 'lar-ag-symlink-');
    const outside = tempDir(t, 'lar-ag-outside-');
    const conversations = join(root, 'conversations');

    mkdirSync(conversations, { recursive: true });

    const validGen = protoBytes(1, [
        ...protoNumber(3, 1532),
        ...protoBytes(4, [...protoNumber(2, 50), ...protoNumber(3, 10), ...protoText(11, 'sym-1')]),
        ...protoBytes(9, protoBytes(4, protoNumber(1, 1_780_000_000))),
    ]);
    const targetDb = join(outside, 'linked.db');

    createConversationDb(targetDb, { generations: [[0, new Uint8Array(validGen)]] });
    symlinkSync(targetDb, join(conversations, 'linked.db'));

    const discovered = await antigravitySessions(root, createReadTrace());

    assert.deepEqual(discovered.records('linked', emptyPinned), []);
});
