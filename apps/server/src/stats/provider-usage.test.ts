import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'vite-plus/test';

import { tempDir } from '../../test/stats-db.ts';
import { openCodeSessions, parseOpenCodeMessage } from './opencode-usage.ts';
import {
    grokSessions,
    initialPiScanState,
    museSessions,
    parseGrokLine,
    parseMuseLine,
    parsePiLine,
    piRateModel,
    piSessions,
} from './provider-usage.ts';
import { dedupeUsageRecords, totalTokens, warmTranscripts } from './transcript-usage.ts';

test('Pi parses session, assistant (with responseModel), toolResult and compaction lines and discovers by path or ID', async (t) => {
    const dir = tempDir(t, 'lar-pi-');
    const sessionFile = join(dir, '2026-10-20_pi-sess-1.jsonl');
    const lines = [
        JSON.stringify({ type: 'session', id: 'pi-sess-1' }),
        JSON.stringify({
            type: 'message',
            id: 'm1',
            timestamp: '2026-10-20T09:00:00Z',
            message: {
                role: 'assistant',
                provider: 'anthropic',
                model: 'claude-sonnet-4-5',
                responseModel: 'claude-sonnet-4-5-20250929',
                usage: { input: 100, cacheRead: 50, cacheWrite: 20, output: 30, reasoning: 10, cost: { total: 0 } },
            },
        }),
        JSON.stringify({
            type: 'compaction',
            id: 'c1',
            timestamp: '2026-10-20T09:01:00Z',
            usage: { input: 10, output: 5, cost: { total: 0.02 } },
        }),
    ];

    writeFileSync(sessionFile, lines.join('\n') + '\n');

    const state = initialPiScanState();
    const parsed = lines.flatMap((line) => parsePiLine(line, state));

    assert.equal(parsed.length, 2);
    assert.equal(parsed[0]?.model, 'anthropic/claude-sonnet-4-5-20250929');
    assert.equal(parsed[0]?.rateModel, 'claude-sonnet-4-5-20250929');
    assert.equal(parsed[0]?.reportedCostUsd, null, 'zero Pi cost falls back to rate table');
    assert.equal(parsed[1]?.model, 'Tools/summaries');
    assert.equal(parsed[1]?.reportedCostUsd, 0.02);
    assert.equal(piRateModel('anthropic/claude-sonnet-4-5'), 'claude-sonnet-4-5');

    const discovered = await piSessions(dir);
    const byPath = discovered.files(sessionFile);
    const byId = discovered.files('pi-sess-1');

    assert.equal(byPath.length, 1);
    assert.equal(byId.length, 1);

    const pinned = await warmTranscripts(byPath);

    assert.equal(totalTokens(discovered.records(sessionFile, pinned).flat()), 200 + 15);
    assert.deepEqual((await piSessions(join(dir, 'missing'))).files('pi-sess-1'), []);
});

test('Muse parses model_completed and automated_review_completed envelopes, deduping by source_run_record_id', async (t) => {
    const home = tempDir(t, 'lar-muse-');
    const sessionDir = join(home, 'sessions', 'muse-sess-1');

    mkdirSync(sessionDir, { recursive: true });

    const envelope = (id: string, kind: 'model_completed' | 'automated_review_completed', sourceId: string) =>
        JSON.stringify({
            schema_version: 1,
            record_type: 'event',
            payload_type: 'runtime.session',
            payload_schema_version: kind === 'automated_review_completed' ? 3 : 1,
            id,
            recorded_at: 1_785_578_400_123_456,
            stream: { kind: 'session', id: 'muse-sess-1' },
            payload: {
                source_run_record_id: sourceId,
                event: {
                    kind,
                    model: { model_id: 'muse-wonder-full-1.0' },
                    usage: {
                        input_tokens: 100,
                        cache_read_tokens: 60,
                        cache_write_tokens: 10,
                        output_tokens: 20,
                        reasoning_tokens: 8,
                    },
                },
            },
        });
    const line1 = envelope('env-1', 'model_completed', 'inf-1');
    const copy = envelope('env-2', 'model_completed', 'inf-1');
    const review = envelope('env-3', 'automated_review_completed', 'inf-2');

    writeFileSync(join(sessionDir, 'session.jsonl'), [line1, copy, review].join('\n') + '\n');

    const [rec] = parseMuseLine(line1);

    assert.equal(rec?.timestampMs, 1_785_578_400_123);
    assert.equal(rec?.totals.uncachedInputTokens, 30);
    assert.equal(rec?.totals.cachedInputTokens, 60);
    assert.equal(rec?.totals.cacheCreationTokens, 10);

    const discovered = await museSessions(home);
    const files = discovered.files('muse-sess-1');
    const pinned = await warmTranscripts(files);
    const deduped = dedupeUsageRecords(discovered.records('muse-sess-1', pinned).flat());

    assert.equal(deduped.length, 2, 'copied envelope shares source_run_record_id');
    assert.equal(totalTokens(deduped), 240);
});

test('Grok splits remaining cost across unticked models and dedupes copies using smallest copy', async (t) => {
    const home = tempDir(t, 'lar-grok-');
    const sessionDir = join(home, 'sessions', 'grok-sess-1');

    mkdirSync(sessionDir, { recursive: true });

    const turn = (inputA: number) =>
        JSON.stringify({
            timestamp: 1_785_578_400,
            params: {
                sessionId: 'grok-sess-1',
                update: {
                    sessionUpdate: 'turn_completed',
                    prompt_id: 'p1',
                    usage: {
                        inputTokens: inputA + 100,
                        outputTokens: 50,
                        costUsdTicks: 10_000_000_000, // $1.00
                        modelUsage: {
                            'grok-a': { inputTokens: inputA, outputTokens: 0, costUsdTicks: 4_000_000_000 },
                            'grok-b': { inputTokens: 100, outputTokens: 50 },
                        },
                    },
                },
            },
        });

    writeFileSync(join(sessionDir, 'updates.jsonl'), [turn(300), turn(100)].join('\n') + '\n');

    const first = parseGrokLine(turn(300));

    assert.equal(first.length, 2);
    assert.equal(first[0]?.reportedCostUsd, 0.4);
    assert.equal(first[1]?.reportedCostUsd, 0.6);

    const discovered = await grokSessions(home);
    const pinned = await warmTranscripts(discovered.files('grok-sess-1'));
    const deduped = dedupeUsageRecords(discovered.records('grok-sess-1', pinned).flat());

    assert.equal(deduped.length, 2);
    assert.equal(deduped[0]?.totals.uncachedInputTokens, 100, 'smallestGrokCopy keeps the smaller copy');
});

test('OpenCode reads SQLite messages with session_v2 fork dedupe, legacy JSON files, and fails soft on corrupt DBs', async (t) => {
    const root = tempDir(t, 'lar-opencode-');
    const dbPath = join(root, 'opencode.db');
    const db = new DatabaseSync(dbPath);

    db.exec(`
        CREATE TABLE session_v2 (id TEXT PRIMARY KEY, fork_session_id TEXT, fork_boundary TEXT, time_created INTEGER);
        CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT);
    `);

    const msgData = (
        model: string,
        providerID: string,
        input: number,
        output: number,
        reasoning: number,
        cost: number,
    ) =>
        JSON.stringify({
            role: 'assistant',
            model: { id: model, providerID },
            tokens: { input, output, reasoning, cache: { read: 0, write: 0 } },
            cost,
        });

    db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?)').run('parent', null, null, 1_000);
    db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?)').run(
        'fork',
        'parent',
        JSON.stringify({ type: 'through', messageID: 'm1' }),
        2_000,
    );
    db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)').run(
        'm1',
        'parent',
        'assistant',
        1,
        1_500,
        msgData('kimi-k2', 'opencode-go', 100, 20, 10, 0),
    );
    // Copied into fork with a new id, same seq and earlier created time: must be deduped.
    db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)').run(
        'm1-copy',
        'fork',
        'assistant',
        1,
        1_500,
        msgData('kimi-k2', 'opencode-go', 100, 20, 10, 0),
    );
    // Fork's own new message after fork creation.
    db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)').run(
        'm2',
        'fork',
        'compaction',
        2,
        2_500,
        msgData('glm-4-free', 'opencode', 40, 10, 0, 0),
    );
    db.close();

    // Corrupt secondary DB must be skipped without breaking opencode.db.
    writeFileSync(join(root, 'opencode-broken.db'), 'not a sqlite file');

    // Legacy JSON message for another session.
    const legacyDir = join(root, 'storage', 'message', 'legacy-sess');

    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(
        join(legacyDir, 'm-legacy.json'),
        JSON.stringify({
            role: 'assistant',
            sessionID: 'legacy-sess',
            modelID: 'claude-sonnet-4-5',
            time: { created: 3_000 },
            tokens: { input: 50, output: 10, reasoning: 5 },
            cost: 0.12,
        }),
    );

    const discovered = await openCodeSessions(root);
    const parentRecs = discovered.records('parent', { records: new Map(), parsed: 0 }).flat();
    const forkRecs = discovered.records('fork', { records: new Map(), parsed: 0 }).flat();
    const legacyRecs = discovered.records('legacy-sess', { records: new Map(), parsed: 0 }).flat();

    assert.equal(parentRecs.length, 1);
    assert.equal(parentRecs[0]?.rateModel, 'opencode_go/kimi-k2');
    assert.equal(parentRecs[0]?.totals.outputTokens, 30, 'output includes reasoning');
    assert.equal(parentRecs[0]?.reportedCostUsd, null, 'non-free zero cost falls back to rate table');

    assert.equal(forkRecs.length, 1, 'copied parent message deduped via session_v2 fork_boundary');
    assert.equal(forkRecs[0]?.model, 'glm-4-free');
    assert.equal(forkRecs[0]?.reportedCostUsd, 0, 'opencode gateway -free model keeps $0 reported cost');

    assert.equal(legacyRecs.length, 1);
    assert.equal(legacyRecs[0]?.reportedCostUsd, 0.12);

    assert.equal(parseOpenCodeMessage('{bad json'), null);
    assert.deepEqual(
        (await openCodeSessions(join(root, 'missing'))).records('parent', { records: new Map(), parsed: 0 }),
        [],
    );
});

test('openCodeSessions skips symlinked .db and legacy .json entries', async (t) => {
    const root = tempDir(t, 'lar-oc-symlink-');
    const outside = tempDir(t, 'lar-oc-outside-');
    const legacyDir = join(root, 'storage', 'message', 'ses-legacy');

    mkdirSync(legacyDir, { recursive: true });

    const outsideDb = join(outside, 'opencode-linked.db');
    const db = new DatabaseSync(outsideDb);

    try {
        db.exec('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT)');
        db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run(
            'm-sym-db',
            'ses-db',
            1_780_000_000_000,
            JSON.stringify({
                role: 'assistant',
                modelID: 'kimi-k2',
                providerID: 'opencode-go',
                tokens: { input: 100, output: 20 },
                cost: 0.05,
            }),
        );
    } finally {
        db.close();
    }

    symlinkSync(outsideDb, join(root, 'opencode-linked.db'));

    const outsideJson = join(outside, 'm-sym-json.json');

    writeFileSync(
        outsideJson,
        JSON.stringify({
            role: 'assistant',
            sessionID: 'ses-legacy',
            modelID: 'kimi-k2',
            time: { created: 1_780_000_000_000 },
            tokens: { input: 50, output: 10 },
            cost: 0.02,
        }),
    );
    symlinkSync(outsideJson, join(legacyDir, 'm-sym-json.json'));

    const discovered = await openCodeSessions(root);

    assert.deepEqual(discovered.records('ses-db', { records: new Map(), parsed: 0 }), []);
    assert.deepEqual(discovered.records('ses-legacy', { records: new Map(), parsed: 0 }), []);
});
