import type { ItemStats } from '@lar-factory/shared';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, vi } from 'vite-plus/test';

import { protocolStatsInputs } from '../../test/execution-observations.ts';
import {
    assistant,
    claudeHome,
    codexHome,
    codexSession,
    codexTokens,
    statsDb,
    t3Settings,
    tempDir,
    usageRates,
} from '../../test/stats-db.ts';
import type { FixtureThread } from '../../test/stats-db.ts';
import { readT3Db, threadRows, threadSessions } from '../t3/t3-db.ts';
import { issueKey, namedIssue } from '../threads/item-threads.ts';
import { CURSOR_ACCOUNT_CACHE_FILE_NAME, CURSOR_ACCOUNT_TTL_MS, cursorCredentialKey } from './cursor-cache.ts';
import { DEDUP_RECORDS_PER_CHUNK, itemStats } from './item-stats.ts';
import type { StatsSources } from './item-stats.ts';
import { createReadTrace } from './read-trace.ts';
import type { ReadTrace } from './read-trace.ts';

/** A home folder, settings and price table that don't exist, so tests never read real transcripts. */
const NOWHERE = {
    settings: join(tmpdir(), 'no-such-dir', 'settings.json'),
    rates: join(tmpdir(), 'no-such-dir', 'usage-model-rates.json'),
    home: join(tmpdir(), 'no-such-dir', 'home'),
};

const NOW = Date.parse('2026-10-20T12:00:00Z');
const REPO = 'maddec01/lar-factory';
const MIN = 60_000;

/** A finished ten-minute turn. */
function turn(id: string) {
    return { id, startedAt: '2026-10-20T09:00:00Z', completedAt: '2026-10-20T09:10:00Z' };
}

/**
 * An item's stats by repo and issue number: the fixtures name each item's root threads in their first message, and the
 * reader gets those threads' IDs, as the item's work record would hold them.
 */
type IssueStats = ((repo: string, number: number) => ItemStats | null) & { priced: boolean };

async function reader(db: string, sources: Partial<StatsSources> = {}): Promise<IssueStats> {
    const { sqlRows, sqlSessions } = readT3Db(db, (open) => ({
        sqlRows: threadRows(open),
        sqlSessions: threadSessions(open),
    }));

    {
        const before = await itemStats({ db, ...NOWHERE, ...sources }, sqlRows, NOW, { sessions: sqlSessions });
        const threadIds = (repo: string, number: number) =>
            sqlRows.threads
                .filter(
                    (t) =>
                        (t.root ?? t.id) === t.id &&
                        typeof t.text === 'string' &&
                        namedIssue(t.text) === issueKey(repo, number),
                )
                .map((t) => t.id);
        const previous = process.env.T3_STATE_DB;

        process.env.T3_STATE_DB = db;

        try {
            const { rows, sessions } = await protocolStatsInputs();
            const after = await itemStats({ db, ...NOWHERE, ...sources }, rows, NOW, { sessions });

            return Object.assign(
                (repo: string, number: number) => {
                    const actual = after(threadIds(repo, number));

                    assert.deepEqual(actual, before(threadIds(repo, number)), 'protocol and SQL stats parity');

                    return actual;
                },
                { priced: after.priced },
            );
        } finally {
            if (previous === undefined) delete process.env.T3_STATE_DB;
            else process.env.T3_STATE_DB = previous;
        }
    }
}

/** A ten-minute root turn naming issue `n`, from 09:00. */
function root(n: number): FixtureThread {
    return { id: `root-${n}`, messages: [`Build ${REPO}#${n}`], turns: [turn(`root-${n}`)] };
}

/** A turn-less subagent child of `root(n)` running from `start` to `end` (HH:MM on the test day). */
function subagent(
    id: string,
    n: number,
    start: string,
    end: string | null,
    extra: Partial<FixtureThread> = {},
): FixtureThread {
    const at = (hm: string) => `2026-10-20T${hm}:00Z`;

    return { id, rootThreadId: `root-${n}`, subagent: { startedAt: at(start), completedAt: end && at(end) }, ...extra };
}

test("a subagent adds the part of its run outside its parent's turns, and parallel siblings add up", async (t) => {
    const stats = await reader(
        statsDb(t, [
            root(1),
            subagent('background', 1, '09:10', '09:25'),
            root(2),
            subagent('foreground', 2, '09:02', '09:08'),
            // A Codex-style child: its own turns count, not its run, which T3 repeats.
            root(3),
            {
                id: 'codex',
                rootThreadId: 'root-3',
                subagent: [
                    { startedAt: '2026-10-20T09:01:00Z', completedAt: '2026-10-20T09:30:00Z' },
                    { startedAt: '2026-10-20T09:01:00Z', completedAt: '2026-10-20T09:30:00Z' },
                ],
                turns: [
                    { id: 'c1', startedAt: '2026-10-20T09:01:00Z', completedAt: '2026-10-20T09:04:00Z' },
                    { id: 'c2', startedAt: '2026-10-20T09:05:00Z', completedAt: '2026-10-20T09:09:00Z' },
                ],
            },
            root(4),
            subagent('left', 4, '09:10', '09:25'),
            subagent('right', 4, '09:10', '09:25'),
            // One child's repeated runs are merged before counting.
            root(5),
            {
                id: 'repeated',
                rootThreadId: 'root-5',
                subagent: [
                    { startedAt: '2026-10-20T09:10:00Z', completedAt: '2026-10-20T09:20:00Z' },
                    { startedAt: '2026-10-20T09:15:00Z', completedAt: '2026-10-20T09:25:00Z' },
                ],
            },
        ]),
    );

    assert.equal(stats(REPO, 1)?.agentMs, 25 * MIN);
    assert.equal(stats(REPO, 2)?.agentMs, 10 * MIN, 'a parent waiting on its subagent counts once');
    assert.equal(stats(REPO, 3)?.agentMs, 10 * MIN, "a child working inside its parent's turn adds nothing");
    assert.equal(stats(REPO, 4)?.agentMs, 40 * MIN);
    assert.equal(stats(REPO, 5)?.agentMs, 25 * MIN);
});

test("wall time is the time any of the item's agents worked: overlap once, no waits on the user, no idle gaps", async (t) => {
    const stats = await reader(
        statsDb(
            t,
            [
                root(1),
                subagent('left', 1, '09:10', '09:25'),
                subagent('right', 1, '09:15', '09:30'),
                {
                    id: 'waits',
                    messages: [`$lar-work ${REPO}#2`],
                    turns: [{ id: 'w', startedAt: '2026-10-20T09:00:00Z', completedAt: '2026-10-20T10:00:00Z' }],
                },
                root(3),
                {
                    id: 'later',
                    messages: [`$lar-work ${REPO}#3`],
                    turns: [{ id: 'l', startedAt: '2026-10-20T11:00:00Z', completedAt: '2026-10-20T11:05:00Z' }],
                },
            ],
            [{ turnId: 'w', createdAt: '2026-10-20T09:10:00Z', resolvedAt: '2026-10-20T09:40:00Z' }],
        ),
    );

    assert.equal(stats(REPO, 1)?.agentMs, 40 * MIN);
    assert.equal(stats(REPO, 1)?.wallMs, 30 * MIN, 'parallel subagents count their overlap once');
    assert.equal(stats(REPO, 2)?.wallMs, 30 * MIN, 'waits on the user are left out');
    assert.equal(stats(REPO, 3)?.wallMs, 15 * MIN, "the gap between threads isn't counted");
});

test("tokens are T3's totals over each session's own and subagent transcripts, each message once", async (t) => {
    const home = tempDir(t, 'lar-home-');

    claudeHome(
        t,
        {
            'session-a1': {
                main: [
                    { type: 'user', message: { role: 'user', content: 'Review the branch' } },
                    // One record per content block, each repeating the message's usage: counted once.
                    assistant('msg-1', 2, 1000, 5000, 40),
                    assistant('msg-1', 2, 1000, 5000, 40),
                    // A local placeholder and a model-less record never reached the API.
                    assistant('msg-placeholder', 0, 0, 0, 9, '<synthetic>'),
                    assistant('msg-modelless', 9, 9, 9, 9, ''),
                ],
                subagents: { a1: [assistant('msg-2', 1, 0, 6000, 100)], a2: [assistant('msg-3', 10, 0, 0, 5)] },
            },
            'session-a2': { main: [assistant('msg-4', 0, 100, 0, 1)] },
            'session-other': { main: [assistant('msg-5', 99, 0, 0, 99)] },
        },
        join(home, '.claude'),
    );

    const stats = await reader(
        statsDb(t, [
            // A thread with two provider threads: both sessions count.
            {
                id: 'build',
                messages: [`Build ${REPO}#60`],
                sessions: ['session-a1', 'session-a2'],
                turns: [turn('t1')],
            },
            { id: 'other', messages: [`$lar-work ${REPO}#61`], sessions: ['session-other'] },
            { id: 'plain', messages: [`$lar-work ${REPO}#62`], sessions: ['session-none'], turns: [turn('t2')] },
        ]),
        { home },
    );

    assert.deepEqual(stats(REPO, 60), { agentMs: 10 * MIN, wallMs: 10 * MIN, tokens: 6042 + 6101 + 15 + 101 });
    assert.equal(stats(REPO, 61)?.tokens, 198);
    assert.deepEqual(stats(REPO, 62), { agentMs: 10 * MIN, wallMs: 10 * MIN, tokens: 0 }, 'no transcripts, no tokens');
});

test("an item totals its Claude and Codex threads, each Codex thread from its own instance's Codex home", async (t) => {
    const home = tempDir(t, 'lar-home-');
    const build = '01a13627-9790-70d0-8342-58f71022e222';
    const child = '01a13628-c84a-7f33-9a04-c55eb4c75845';
    const other = '01a13628-ffd8-70c1-a4a8-67217b17f950';

    claudeHome(t, { 'session-claude': { main: [assistant('msg-1', 2, 1000, 5000, 40)] } }, join(home, '.claude'));
    codexHome(
        t,
        {
            [build]: [
                ...codexSession(build),
                codexTokens('2026-10-20T09:01:00.000Z', 1000, 400, 50, [1000, 400, 50]),
                codexTokens('2026-10-20T09:02:00.000Z', 2000, 1500, 70, [3000, 1900, 120]),
            ],
            // A child thread's rollout opens with a copy of its parent's history, counted for the parent only.
            [child]: [
                ...codexSession(child, 'gpt-5.6-sol', build),
                codexTokens('2026-10-20T09:00:00.000Z', 1000, 400, 50, [1000, 400, 50]),
                codexTokens('2026-10-20T09:05:00.000Z', 300, 0, 9, [1300, 400, 59]),
            ],
        },
        join(home, '.codex'),
    );

    const elsewhere = codexHome(t, {
        [other]: [...codexSession(other), codexTokens('2026-10-20T09:01:00.000Z', 7, 0, 1)],
    });
    const db = statsDb(t, [
        {
            id: 'build',
            messages: [`Build ${REPO}#60`],
            turns: [turn('t1')],
            sessions: ['session-claude', { session: build, instance: 'codex', driver: 'codex' }],
        },
        { id: 'child', rootThreadId: 'build', sessions: [{ session: child, instance: 'codex', driver: 'codex' }] },
        {
            id: 'other',
            messages: [`$lar-work ${REPO}#61`],
            sessions: [{ session: other, instance: 'codex_work', driver: 'codex' }],
        },
    ]);
    const settings = t3Settings(t, { codex_work: { driver: 'codex', homePath: elsewhere } });
    const stats = await reader(db, { settings, home });

    assert.deepEqual(stats(REPO, 60), { agentMs: 10 * MIN, wallMs: 10 * MIN, tokens: 6042 + 1050 + 2070 + 309 });
    assert.equal(stats(REPO, 61)?.tokens, 8);
});

test('a record forked threads share counts once, for the item whose thread produced it first', async (t) => {
    const home = tempDir(t, 'lar-home-');

    claudeHome(
        t,
        {
            original: { main: [assistant('msg-1', 0, 0, 500, 0), assistant('msg-2', 0, 0, 60, 0)] },
            // A fork copies the original's records forward, then adds its own.
            fork: {
                main: [
                    assistant('msg-1', 0, 0, 500, 0),
                    assistant('msg-2', 0, 0, 60, 0),
                    assistant('msg-3', 0, 0, 7, 0),
                ],
            },
        },
        join(home, '.claude'),
    );

    const stats = await reader(
        statsDb(t, [
            // Listed first, but created after the original.
            {
                id: 'forked',
                messages: [`$lar-work ${REPO}#61`],
                sessions: [{ session: 'fork', createdAt: '2026-10-20T10:00:00.000Z' }],
            },
            {
                id: 'first',
                messages: [`$lar-work ${REPO}#60`],
                sessions: [{ session: 'original', createdAt: '2026-10-20T09:00:00.000Z' }],
            },
        ]),
        { home },
    );

    assert.equal(stats(REPO, 60)?.tokens, 560);
    assert.equal(stats(REPO, 61)?.tokens, 7);
});

const close = (actual: number | undefined, expected: number) =>
    assert.ok(actual !== undefined && Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);

test("API cost is T3's price for the item's records, with the aliases and overrides in T3's settings", async (t) => {
    const home = tempDir(t, 'lar-home-');

    claudeHome(
        t,
        {
            'session-a': {
                main: [
                    assistant('m1', 1000, 2000, 10000, 500, 'claude-opus-4-1'),
                    // No cache rates in the table: cached tokens cost the input rate.
                    assistant('m2', 1000, 1000, 1000, 0, 'claude-fable-5-1[1m]'),
                    // Aliased to a model only the user's override prices.
                    assistant('m3', 1000, 0, 0, 100, 'internal-model'),
                    // The provider's own cost goes ahead of the table.
                    { ...assistant('m4', 9999, 0, 0, 9999, 'claude-opus-4-1'), costUSD: 0.25 },
                    assistant('m5', 9999, 0, 0, 9999, 'mystery-model'),
                ],
            },
            'session-b': {
                main: [assistant('m6', 1000, 0, 0, 0, 'mystery-model'), assistant('m7', 1000, 0, 0, 0, 'opus')],
            },
        },
        join(home, '.claude'),
    );

    const db = statsDb(t, [
        { id: 'priced', messages: [`$lar-work ${REPO}#60`], sessions: ['session-a'] },
        { id: 'unpriced', messages: [`$lar-work ${REPO}#61`], sessions: ['session-b'] },
    ]);
    const settings = t3Settings(
        t,
        {},
        {
            usageModelAliases: { 'internal-model': 'my-proxy' },
            usagePriceOverrides: {
                'my-proxy': { inputCostPerMillionTokens: 2, outputCostPerMillionTokens: 8 },
                broken: { inputCostPerMillionTokens: -1 },
            },
        },
    );
    const rates = usageRates(t, {
        'claude-opus-4-1': {
            input_cost_per_token: 1.5e-5,
            output_cost_per_token: 7.5e-5,
            cache_read_input_token_cost: 1.5e-6,
            cache_creation_input_token_cost: 1.875e-5,
        },
        'claude-fable-5-1': { input_cost_per_token: 1e-5, output_cost_per_token: 5e-5 },
    });
    const stats = await reader(db, { home, settings, rates });

    close(stats(REPO, 60)?.costUsd, 0.105 + 0.03 + 0.0028 + 0.25);
    assert.deepEqual(stats(REPO, 61), { agentMs: 0, wallMs: 0, tokens: 2000 }, 'nothing priced, no cost');
    // Without T3's price table there is no cost, and the rest of the stats stand.
    assert.deepEqual((await reader(db, { home, settings }))(REPO, 60), {
        agentMs: 0,
        wallMs: 0,
        tokens: 13500 + 3000 + 1100 + 9999 * 4,
    });
    assert.equal(stats.priced, true);
    assert.equal(
        (await reader(db, { home, settings })).priced,
        false,
        'the server logs when pricing goes and comes back',
    );
    assert.equal(
        (await reader(db, { home, settings, rates: usageRates(t, {}) })).priced,
        false,
        'an empty table prices nothing',
    );
});

/** A read of the sessions' figures for `items`, counting its pauses by step. */
async function chunkedRead(
    t: Parameters<typeof tempDir>[0],
    threads: FixtureThread[],
    sessions: Parameters<typeof claudeHome>[1],
    items: string[][],
) {
    const home = tempDir(t, 'lar-home-');

    claudeHome(t, sessions, join(home, '.claude'));

    const db = statsDb(t, threads);
    const previous = process.env.T3_STATE_DB;

    process.env.T3_STATE_DB = db;

    try {
        const { rows, sessions: inputs } = await protocolStatsInputs();
        const trace: ReadTrace = createReadTrace(async () => {});
        const stats = await itemStats({ db, ...NOWHERE, home }, rows, NOW, { sessions: inputs, items, trace });

        return { stats, trace, home };
    } finally {
        if (previous === undefined) delete process.env.T3_STATE_DB;
        else process.env.T3_STATE_DB = previous;
    }
}

const ROOT_TURN = { startedAt: '2026-10-20T09:00:00Z', completedAt: '2026-10-20T09:10:00Z' };
const counted = (id: string, createdAt = '2026-10-20T08:00:00Z'): FixtureThread => ({
    id,
    sessions: [{ session: `session-${id}`, createdAt }],
    turns: [{ ...ROOT_TURN, id: `turn-${id}` }],
});

test('dedup yields in chunks of a bounded size, and its first copy still wins across them', async (t) => {
    const records = DEDUP_RECORDS_PER_CHUNK * 3;
    // One message opens both sessions, so it counts for the earlier thread only, whichever chunk reaches it.
    const shared = assistant('shared', 0, 0, 0, 1000);
    const lines = (name: string, count: number) =>
        Array.from({ length: count }, (_, i) => assistant(`${name}-${i}`, 0, 0, 0, 1));
    const { stats, trace } = await chunkedRead(
        t,
        [counted('a'), counted('b', '2026-10-20T08:30:00Z')],
        {
            'session-a': { main: [shared, ...lines('a', records / 2)] },
            'session-b': { main: [shared, ...lines('b', records / 2)] },
        },
        [['a'], ['b']],
    );

    assert.equal(trace.steps.dedup.pauses, 3);
    assert.equal(stats(['a'])?.tokens, 1000 + records / 2);
    assert.equal(stats(['b'])?.tokens, records / 2, 'the shared record counts once, for the earliest thread');
});

test('itemStats aggregates Pi, OpenCode, Muse and progressed Claude copies while failing soft on missing providers', async (t) => {
    const home = tempDir(t, 'lar-multi-provider-');

    // Pi session under default ~/.pi/agent/sessions/
    const piDir = join(home, '.pi', 'agent', 'sessions');

    mkdirSync(piDir, { recursive: true });

    const piFile = join(piDir, '2026-10-20_pi-1.jsonl');

    writeFileSync(
        piFile,
        [
            JSON.stringify({ type: 'session', id: 'pi-1' }),
            JSON.stringify({
                type: 'message',
                id: 'pm1',
                timestamp: '2026-10-20T09:05:00Z',
                message: {
                    role: 'assistant',
                    provider: 'anthropic',
                    model: 'claude-sonnet-4-5',
                    usage: { input: 1_000, output: 200 },
                },
            }),
        ].join('\n') + '\n',
    );

    // OpenCode SQLite DB under default ~/.local/share/opencode/opencode.db
    const ocDir = join(home, '.local', 'share', 'opencode');

    mkdirSync(ocDir, { recursive: true });

    const ocDb = new DatabaseSync(join(ocDir, 'opencode.db'));

    ocDb.exec('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT)');
    ocDb.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run(
        'oc-m1',
        'oc-1',
        Date.parse('2026-10-20T09:06:00Z'),
        JSON.stringify({
            role: 'assistant',
            modelID: 'kimi-k2',
            providerID: 'opencode-go',
            tokens: { input: 500, output: 100, reasoning: 50 },
            cost: 0,
        }),
    );
    ocDb.close();

    // Muse session under ~/.muse/sessions/muse-1/session.jsonl
    const museDir = join(home, '.muse', 'sessions', 'muse-1');

    mkdirSync(museDir, { recursive: true });
    writeFileSync(
        join(museDir, 'session.jsonl'),
        JSON.stringify({
            schema_version: 1,
            record_type: 'event',
            payload_type: 'runtime.session',
            payload_schema_version: 1,
            id: 'env-1',
            recorded_at: Date.parse('2026-10-20T09:07:00Z') * 1_000,
            stream: { kind: 'session', id: 'muse-1' },
            payload: {
                event: {
                    kind: 'model_completed',
                    model: 'claude-sonnet-4-5',
                    usage: { input_tokens: 400, cached_tokens: 100, output_tokens: 50 },
                },
            },
        }) + '\n',
    );

    // Claude session with two blocks for one message whose output progresses from 10 to 90.
    claudeHome(
        t,
        {
            'claude-1': {
                main: [assistant('m-prog', 100, 0, 0, 10, 'claude-sonnet-4-5')],
                subagents: { a1: [assistant('m-prog', 100, 0, 0, 90, 'claude-sonnet-4-5')] },
            },
        },
        join(home, '.claude'),
    );

    const db = statsDb(t, [
        {
            id: 't-all',
            messages: [`Build ${REPO}#99`],
            sessions: [
                { driver: 'pi', instance: 'pi', session: piFile },
                { driver: 'opencode', instance: 'opencode', session: 'oc-1' },
                { driver: 'muse', instance: 'muse', session: 'muse-1' },
                { driver: 'claudeAgent', instance: 'claudeAgent', session: 'claude-1' },
                // Missing provider directory (grok) must fail soft without breaking the others.
                { driver: 'grok', instance: 'grok', session: 'missing-grok' },
            ],
        },
    ]);
    const rates = usageRates(t, {
        'claude-sonnet-4-5': {
            input_cost_per_token: 3e-6,
            output_cost_per_token: 15e-6,
            cache_read_input_token_cost: 0.3e-6,
        },
        'opencode_go/kimi-k2': { input_cost_per_token: 1e-6, output_cost_per_token: 4e-6 },
    });
    const stats = await reader(db, { home, rates });
    const actual = stats(REPO, 99);

    // Pi: 1000+200=1200, OpenCode: 500+150=650, Muse: 300+100+50=450, Claude merged: 100+90=190
    assert.equal(actual?.tokens, 1200 + 650 + 450 + 190);

    const expectedCost =
        1000 * 3e-6 +
        200 * 15e-6 + // Pi (rateModel = claude-sonnet-4-5)
        500 * 1e-6 +
        150 * 4e-6 + // OpenCode (rateModel = opencode_go/kimi-k2)
        300 * 3e-6 +
        100 * 0.3e-6 +
        50 * 15e-6 + // Muse
        100 * 3e-6 +
        90 * 15e-6; // Claude merged copy (output 90)

    assert.ok(Math.abs((actual?.costUsd ?? NaN) - expectedCost) < 1e-9, `${actual?.costUsd} is not ${expectedCost}`);
});

test('itemStats populates Antigravity tokens and API cost with model alias and rate-model resolution', async (t) => {
    const home = tempDir(t, 'lar-ag-home-');
    const stateDir = tempDir(t, 'lar-ag-state-');
    const settingsPath = join(stateDir, 'settings.json');
    const profileKey = createHash('sha256').update('antigravity').digest('hex');
    const convDir = join(stateDir, 'providers', 'antigravity', profileKey, 'antigravity-acp', 'conversations');

    mkdirSync(convDir, { recursive: true });

    const varint = (n: number) => {
        const bytes: number[] = [];

        do {
            const byte = n % 128;

            n = Math.floor(n / 128);
            bytes.push(byte + (n > 0 ? 128 : 0));
        } while (n > 0);

        return bytes;
    };
    const protoNumber = (field: number, value: number) => [...varint(field * 8), ...varint(value)];
    const protoBytes = (field: number, bytes: readonly number[]) => {
        const encoded = protoNumber(field, bytes.length);

        encoded[0] = encoded[0]! + 2;

        return [...encoded, ...bytes];
    };
    const protoText = (field: number, value: string) => protoBytes(field, [...Buffer.from(value)]);

    // Antigravity DB under T3's managed profile dir: model ID 1537 -> gemini-pro-orchestrator-neon
    // (aliased via usageModelAliases -> gemini-3-flash-high -> antigravityRateModel -> gemini-3-flash-preview).
    const agDb = new DatabaseSync(join(convDir, 'ag-sess-1.db'));

    agDb.exec('CREATE TABLE gen_metadata (idx INTEGER, data BLOB)');
    agDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
        0,
        new Uint8Array(
            protoBytes(1, [
                ...protoNumber(3, 1537),
                ...protoBytes(4, [
                    ...protoNumber(2, 1_000), // uncachedInputTokens
                    ...protoNumber(5, 500), // cachedInputTokens
                    ...protoNumber(3, 200), // outputTokens
                    ...protoText(11, 'ag-resp-1'),
                ]),
                ...protoBytes(9, protoBytes(4, protoNumber(1, 1_780_000_000))),
            ]),
        ),
    );
    agDb.close();

    // Corrupt sibling DB must fail soft without affecting the valid session or Claude stats.
    writeFileSync(join(convDir, 'corrupt-ag.db'), 'broken');

    claudeHome(
        t,
        { 'claude-ag-coexist': { main: [assistant('m1', 100, 0, 0, 50, 'claude-sonnet-4-5')] } },
        join(home, '.claude'),
    );
    writeFileSync(
        settingsPath,
        JSON.stringify({
            usageModelAliases: {
                'gemini-pro-orchestrator-neon': 'gemini-3-flash-high',
            },
        }),
    );

    const db = statsDb(t, [
        {
            id: 't-ag',
            messages: [`Build ${REPO}#105`],
            sessions: [
                { driver: 'antigravity', instance: 'antigravity', session: 'ag-sess-1' },
                { driver: 'claudeAgent', instance: 'claudeAgent', session: 'claude-ag-coexist' },
            ],
            turns: [turn('t-ag-1')],
        },
    ]);
    const rates = usageRates(t, {
        'gemini-3-flash-preview': {
            input_cost_per_token: 0.5e-6,
            cache_read_input_token_cost: 0.1e-6,
            output_cost_per_token: 3e-6,
        },
        'claude-sonnet-4-5': {
            input_cost_per_token: 3e-6,
            output_cost_per_token: 15e-6,
        },
    });
    const stats = await reader(db, { home, settings: settingsPath, rates });
    const actual = stats(REPO, 105);

    // Antigravity: 1000 + 500 + 200 = 1700; Claude: 100 + 50 = 150.
    assert.equal(actual?.tokens, 1_850);

    const expectedCost = 1_000 * 0.5e-6 + 500 * 0.1e-6 + 200 * 3e-6 + 100 * 3e-6 + 50 * 15e-6;

    assert.ok(Math.abs((actual?.costUsd ?? NaN) - expectedCost) < 1e-9, `${actual?.costUsd} is not ${expectedCost}`);
});

test('itemStats makes no Cursor HTTP requests when no session has driver cursor even with a valid Cursor API key', async (t) => {
    const home = tempDir(t, 'lar-no-cursor-home-');
    const stateDir = tempDir(t, 'lar-no-cursor-state-');
    const settingsPath = join(stateDir, 'settings.json');
    let fetchCalls = 0;

    writeFileSync(
        settingsPath,
        JSON.stringify({
            providerInstances: {
                cursor: {
                    driver: 'cursor',
                    environment: [{ name: 'CURSOR_API_KEY', value: 'valid-unused-cursor-key' }],
                },
            },
        }),
    );

    claudeHome(
        t,
        { 'claude-only': { main: [assistant('m1', 100, 0, 0, 50, 'claude-sonnet-4-5')] } },
        join(home, '.claude'),
    );

    const db = statsDb(t, [
        {
            id: 't-claude',
            messages: [`Build ${REPO}#106`],
            sessions: ['claude-only'],
            turns: [turn('t-claude-1')],
        },
    ]);
    const stats = await reader(db, {
        home,
        settings: settingsPath,
        cursorFetch: async () => {
            fetchCalls++;

            return new Response('{}', { status: 200 });
        },
    });

    assert.equal(stats(REPO, 106)?.tokens, 150);
    assert.equal(fetchCalls, 0);
});

test('itemStats attributes Cursor remote usage by conversationId with rateModel, aliases, overrides, reportedCostUsd, and global dedupe', async (t) => {
    const stateDir = tempDir(t, 'lar-cursor-state-');
    const secretsDir = join(stateDir, 'secrets');
    const settingsPath = join(stateDir, 'settings.json');
    const token = [
        Buffer.from(JSON.stringify({ alg: 'HS256' })).toString('base64url'),
        Buffer.from(JSON.stringify({ sub: 'cursor-acct-1', exp: Math.floor((NOW + 600_000) / 1000) })).toString(
            'base64url',
        ),
        'sig',
    ].join('.');

    mkdirSync(secretsDir, { recursive: true });
    // Stored sign-in credential for the default `cursor` instance.
    writeFileSync(
        join(secretsDir, `provider-auth-${createHash('sha256').update('6:cursorcursor').digest('hex')}.bin`),
        JSON.stringify({
            version: 1,
            backendUrl: 'https://api2.cursor.sh',
            apiKey: 'stored-cursor-key',
            createdAtMs: NOW - 60_000,
            apiKeyExpiresAtMs: NOW + 600_000,
        }),
    );
    writeFileSync(
        settingsPath,
        JSON.stringify({
            providerInstances: {
                'cursor-work': {
                    driver: 'cursor',
                    environment: [{ name: 'CURSOR_API_KEY', value: 'env-cursor-key' }],
                },
            },
            usageModelAliases: {
                'cursor-alias-model': 'cursor-grok-3-fast',
            },
            usagePriceOverrides: {
                'cursor-override-model': { inputCostPerMillionTokens: 10, outputCostPerMillionTokens: 20 },
            },
        }),
    );

    const cursorFetch: typeof fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const auth = (init?.headers as Record<string, string>)?.authorization;

        if (url.endsWith('/auth/exchange_user_api_key')) {
            return new Response(JSON.stringify({ accessToken: token }), { status: 200 });
        }

        if (url.endsWith('/GetTeams')) return new Response(JSON.stringify({ teams: [] }), { status: 200 });

        if (url.endsWith('/GetMe')) return new Response(JSON.stringify({ userId: 9 }), { status: 200 });

        if (url.endsWith('/GetFilteredUsageEvents')) {
            assert.equal(auth, `Bearer ${token}`);

            return new Response(
                JSON.stringify({
                    totalUsageEventsCount: 3,
                    usageEventsDisplay: [
                        // Matched via reportedCostUsd (totalCents = 25 => $0.25)
                        {
                            timestamp: String(NOW - 10_000),
                            model: 'cursor-claude-sonnet-4-5-high',
                            conversationId: 'conv-a',
                            tokenUsage: { inputTokens: 1_000, outputTokens: 200, totalCents: 25 },
                        },
                        // Matched via alias -> cursor-grok-3-fast -> cursorRateModel -> xai/grok-3
                        {
                            timestamp: String(NOW - 8_000),
                            model: 'cursor-alias-model',
                            conversationId: 'conv-a',
                            tokenUsage: { inputTokens: 500, outputTokens: 100 },
                        },
                        // Matched via price override (beats reportedCostUsd)
                        {
                            timestamp: String(NOW - 6_000),
                            model: 'cursor-override-model',
                            conversationId: 'conv-b',
                            tokenUsage: { inputTokens: 100_000, outputTokens: 50_000, totalCents: 999 },
                        },
                    ],
                }),
                { status: 200 },
            );
        }

        return new Response('not found', { status: 404 });
    };

    const db = statsDb(t, [
        {
            id: 't-cur-1',
            messages: [`Build ${REPO}#107`],
            sessions: [{ driver: 'cursor', instance: 'cursor', session: 'conv-a', createdAt: '2026-10-20T08:00:00Z' }],
            turns: [turn('t-cur-1-turn')],
        },
        {
            id: 't-cur-2',
            messages: [`Build ${REPO}#108`],
            sessions: [
                { driver: 'cursor', instance: 'cursor-work', session: 'conv-b', createdAt: '2026-10-20T08:05:00Z' },
            ],
            turns: [turn('t-cur-2-turn')],
        },
    ]);
    const rates = usageRates(t, {
        'xai/grok-3': { input_cost_per_token: 2e-6, output_cost_per_token: 8e-6 },
    });
    let resolveRefresh!: () => void;
    const refreshed = new Promise<void>((resolve) => {
        resolveRefresh = resolve;
    });

    await reader(db, { settings: settingsPath, rates, cursorFetch, onCursorRefresh: resolveRefresh });
    await refreshed;

    const stats = await reader(db, { settings: settingsPath, rates, cursorFetch });

    const item107 = stats(REPO, 107);
    const expected107Cost = 0.25 + 500 * 2e-6 + 100 * 8e-6;

    assert.equal(item107?.tokens, 1_000 + 200 + 500 + 100);
    assert.ok(
        Math.abs((item107?.costUsd ?? NaN) - expected107Cost) < 1e-9,
        `${item107?.costUsd} != ${expected107Cost}`,
    );

    const item108 = stats(REPO, 108);

    // Override: 100k * $10/M + 50k * $20/M = $1 + $1 = $2
    assert.equal(item108?.tokens, 150_000);
    assert.ok(Math.abs((item108?.costUsd ?? NaN) - 2) < 1e-9, `${item108?.costUsd} != 2`);
});

test('itemStats preserves non-Cursor stats and timing when Cursor credentials are expired or remote fetch fails', async (t) => {
    const home = tempDir(t, 'lar-cursor-fail-home-');
    const stateDir = tempDir(t, 'lar-cursor-fail-state-');
    const secretsDir = join(stateDir, 'secrets');
    const settingsPath = join(stateDir, 'settings.json');

    mkdirSync(secretsDir, { recursive: true });
    // Expired stored credential for `cursor`.
    writeFileSync(
        join(secretsDir, `provider-auth-${createHash('sha256').update('6:cursorcursor').digest('hex')}.bin`),
        JSON.stringify({
            version: 1,
            backendUrl: 'https://api2.cursor.sh',
            apiKey: 'expired-key',
            createdAtMs: NOW - 120_000,
            apiKeyExpiresAtMs: NOW - 1_000,
        }),
    );
    writeFileSync(
        settingsPath,
        JSON.stringify({
            providerInstances: {
                'cursor-failing': {
                    driver: 'cursor',
                    environment: [{ name: 'CURSOR_API_KEY', value: 'bad-remote-key' }],
                },
            },
        }),
    );
    claudeHome(
        t,
        { 'claude-coexist': { main: [assistant('m1', 200, 0, 0, 100, 'claude-sonnet-4-5')] } },
        join(home, '.claude'),
    );

    const db = statsDb(t, [
        {
            id: 't-mixed',
            messages: [`Build ${REPO}#109`],
            sessions: [
                { driver: 'cursor', instance: 'cursor', session: 'conv-expired' },
                { driver: 'cursor', instance: 'cursor-failing', session: 'conv-fail' },
                { driver: 'claudeAgent', instance: 'claudeAgent', session: 'claude-coexist' },
            ],
            turns: [turn('t-mixed-1')],
        },
    ]);
    const rates = usageRates(t, {
        'claude-sonnet-4-5': { input_cost_per_token: 3e-6, output_cost_per_token: 15e-6 },
    });
    const stats = await reader(db, {
        home,
        settings: settingsPath,
        rates,
        cursorFetch: async () => new Response('upstream error', { status: 503 }),
    });
    const actual = stats(REPO, 109);

    assert.equal(actual?.agentMs, 10 * MIN);
    assert.equal(actual?.wallMs, 10 * MIN);
    assert.equal(actual?.tokens, 300);
    assert.ok(Math.abs((actual?.costUsd ?? NaN) - (200 * 3e-6 + 100 * 15e-6)) < 1e-9);
});

test('itemStats reuses fresh T3 Cursor cache read-only without HTTP calls or modifying stateDir', async (t) => {
    const stateDir = tempDir(t, 'lar-cursor-t3-cache-');
    const cacheDir = tempDir(t, 'lar-cursor-local-cache-');
    const settingsPath = join(stateDir, 'settings.json');
    const apiKey = 't3-fresh-cursor-key';

    writeFileSync(
        settingsPath,
        JSON.stringify({
            providerInstances: {
                cursor: {
                    driver: 'cursor',
                    environment: [{ name: 'CURSOR_API_KEY', value: apiKey }],
                },
            },
        }),
    );

    const t3CachePath = join(stateDir, CURSOR_ACCOUNT_CACHE_FILE_NAME);
    const t3CacheSinceMs = NOW - 7 * 24 * 60 * 60 * 1000;
    // Hand-written literal T3 usage-cursor-account-cache-v2.json fixture with sinceMs > 0.
    const t3CacheContent = JSON.stringify({
        version: 2,
        strings: ['cursor-claude-sonnet-4-5-high', 'conv-t3-cached'],
        accounts: {
            [cursorCredentialKey(apiKey)]: {
                accountKey: 'acct-t3-fresh',
                sinceMs: t3CacheSinceMs,
                untilMs: NOW - 10_000,
                fetchedAtMs: NOW - 10_000,
                records: [[NOW - 15_000, 0, 1, 800, 100, 0, 200, 0.15, 'cursor-account:acct-t3-fresh:k1:0']],
            },
        },
    });

    writeFileSync(t3CachePath, t3CacheContent);

    const db = statsDb(t, [
        {
            id: 't-t3-cache',
            messages: [`Build ${REPO}#110`],
            sessions: [{ driver: 'cursor', instance: 'cursor', session: 'conv-t3-cached' }],
            turns: [turn('t-t3-cache-1')],
        },
    ]);
    const rates = usageRates(t, {
        'claude-sonnet-4-5': { input_cost_per_token: 3e-6, output_cost_per_token: 15e-6 },
    });
    let fetchCalls = 0;
    const stats = await reader(db, {
        settings: settingsPath,
        rates,
        cursorCacheDir: cacheDir,
        cursorFetch: async () => {
            fetchCalls++;

            return new Response('{}', { status: 200 });
        },
    });
    const actual = stats(REPO, 110);

    assert.equal(fetchCalls, 0);
    assert.equal(actual?.tokens, 1_100);
    assert.ok(Math.abs((actual?.costUsd ?? NaN) - 0.15) < 1e-9);
    assert.deepEqual(readdirSync(stateDir).sort(), ['settings.json', CURSOR_ACCOUNT_CACHE_FILE_NAME]);
    assert.equal(readFileSync(t3CachePath, 'utf8'), t3CacheContent);
});

test('itemStats persists Lar Factory Cursor cache, applies failure cooldown while keeping cached and non-Cursor stats, and deduplicates shared accounts', async (t) => {
    const home = tempDir(t, 'lar-cursor-e2e-home-');
    const stateDir = tempDir(t, 'lar-cursor-e2e-state-');
    const cacheDir = tempDir(t, 'lar-cursor-e2e-cache-');
    const settingsPath = join(stateDir, 'settings.json');
    const token = [
        Buffer.from(JSON.stringify({ alg: 'HS256' })).toString('base64url'),
        Buffer.from(JSON.stringify({ sub: 'shared-cursor-acct', exp: Math.floor((NOW + 3_600_000) / 1000) })).toString(
            'base64url',
        ),
        'sig',
    ].join('.');

    writeFileSync(
        settingsPath,
        JSON.stringify({
            providerInstances: {
                'cursor-a': {
                    driver: 'cursor',
                    environment: [{ name: 'CURSOR_API_KEY', value: 'key-alpha' }],
                },
                'cursor-b': {
                    driver: 'cursor',
                    environment: [{ name: 'CURSOR_API_KEY', value: 'key-beta' }],
                },
            },
        }),
    );
    claudeHome(
        t,
        { 'claude-e2e': { main: [assistant('m1', 100, 0, 0, 50, 'claude-sonnet-4-5')] } },
        join(home, '.claude'),
    );

    const db = statsDb(t, [
        {
            id: 't-e2e',
            messages: [`Build ${REPO}#111`],
            sessions: [
                { driver: 'cursor', instance: 'cursor-a', session: 'conv-shared' },
                { driver: 'claudeAgent', instance: 'claudeAgent', session: 'claude-e2e' },
            ],
            turns: [turn('t-e2e-1')],
        },
        {
            id: 't-e2e-child',
            rootThreadId: 't-e2e',
            sessions: [{ driver: 'cursor', instance: 'cursor-b', session: 'conv-shared' }],
        },
    ]);
    const rates = usageRates(t, {
        'claude-sonnet-4-5': { input_cost_per_token: 3e-6, output_cost_per_token: 15e-6 },
    });

    let failRemote = false;
    let totalHttpCalls = 0;
    const cursorFetch: typeof fetch = async (input) => {
        totalHttpCalls++;

        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

        if (failRemote) return new Response('rate limited', { status: 429 });

        if (url.endsWith('/auth/exchange_user_api_key')) {
            return new Response(JSON.stringify({ accessToken: token }), { status: 200 });
        }

        if (url.endsWith('/GetTeams')) return new Response(JSON.stringify({ teams: [] }), { status: 200 });

        if (url.endsWith('/GetMe')) return new Response(JSON.stringify({ userId: 1 }), { status: 200 });

        if (url.endsWith('/GetFilteredUsageEvents')) {
            return new Response(
                JSON.stringify({
                    totalUsageEventsCount: 2,
                    usageEventsDisplay: [
                        {
                            timestamp: String(NOW - 5_000),
                            model: 'cursor-claude-sonnet-4-5',
                            conversationId: 'conv-shared',
                            tokenUsage: { inputTokens: 400, outputTokens: 100, totalCents: 20 },
                        },
                        {
                            timestamp: String(NOW - 4_000),
                            model: 'cursor-claude-sonnet-4-5',
                            conversationId: 'conv-unrelated-other-project',
                            tokenUsage: { inputTokens: 900, outputTokens: 100, totalCents: 50 },
                        },
                    ],
                }),
                { status: 200 },
            );
        }

        return new Response('not found', { status: 404 });
    };

    const { sqlRows, sqlSessions } = readT3Db(db, (open) => ({
        sqlRows: threadRows(open),
        sqlSessions: threadSessions(open),
    }));
    let resolveInitialRefresh!: () => void;
    const initialRefreshed = new Promise<void>((resolve) => {
        resolveInitialRefresh = resolve;
    });
    const sources: StatsSources = {
        db,
        home,
        settings: settingsPath,
        rates,
        cursorCacheDir: cacheDir,
        cursorFetch,
        onCursorRefresh: resolveInitialRefresh,
    };

    // Initial read returns immediately with local Claude stats + timing while Cursor refreshes in the background.
    const initial = await itemStats(sources, sqlRows, NOW, { sessions: sqlSessions });

    assert.equal(initial(['t-e2e'])?.tokens, 150);
    assert.equal(initial(['t-e2e'])?.agentMs, 10 * MIN);
    assert.equal(initial(['t-e2e'])?.wallMs, 10 * MIN);

    await initialRefreshed;

    // Next read serves both keys deduplicated to the same account without double-counting.
    const first = await itemStats(sources, sqlRows, NOW, { sessions: sqlSessions });
    const firstStats = first(['t-e2e']);

    assert.equal(firstStats?.tokens, 500 + 150, 'Cursor (500) + Claude (150), not double-counted across two keys');
    assert.equal(firstStats?.agentMs, 10 * MIN);
    assert.equal(firstStats?.wallMs, 10 * MIN);

    const persisted = readFileSync(join(cacheDir, CURSOR_ACCOUNT_CACHE_FILE_NAME), 'utf8');

    assert.ok(!persisted.includes('key-alpha') && !persisted.includes('key-beta'));
    assert.ok(!persisted.includes('conv-unrelated-other-project'), 'unrelated conversations are not persisted');
    assert.ok(persisted.includes(cursorCredentialKey('key-alpha')));
    assert.ok(persisted.includes(cursorCredentialKey('key-beta')));
    assert.deepEqual(readdirSync(stateDir), ['settings.json'], 'never writes to T3 stateDir');

    // After TTL expires, remote fails -> triggers cooldown, returns cached Cursor + Claude stats immediately.
    failRemote = true;

    const callsBeforeFailure = totalHttpCalls;
    const failedTime = NOW + CURSOR_ACCOUNT_TTL_MS + 1_000;
    const onFailure = await itemStats(sources, sqlRows, failedTime, { sessions: sqlSessions });
    const failedStats = onFailure(['t-e2e']);

    assert.equal(failedStats?.tokens, 500 + 150);
    assert.equal(failedStats?.agentMs, 10 * MIN);
    await vi.waitFor(() => {
        assert.ok(totalHttpCalls > callsBeforeFailure, 'attempted background remote refresh after TTL expired');
    });

    // Wait briefly for the failing background refresh to record cooldown, then verify immediate retry skips remote.
    const callsAfterFailure = totalHttpCalls;
    const duringCooldown = await itemStats(sources, sqlRows, failedTime + 10_000, { sessions: sqlSessions });

    assert.equal(totalHttpCalls, callsAfterFailure, 'cooldown prevents immediate repeat HTTP calls');
    assert.equal(duringCooldown(['t-e2e'])?.tokens, 500 + 150);
});
