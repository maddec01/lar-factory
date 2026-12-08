import type { BoardData } from '@lar-factory/shared';
import { boardIssue } from '@lar-factory/shared/test/raw-items';
import { openWorkRecords, workRecordsPath, type WorkRecords } from '@lar-factory/work-records';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { test, type TestContext } from 'vite-plus/test';

import { checkouts } from './repo-support.ts';
import { shapePrompt, startBoard, until, writesRepository, type Board } from './server-support.ts';
import { projectsDb } from './stats-db.ts';

/** A home and T3 database that outlive each board started on them, as this Mac's do across a restart. */
function machine(t: TestContext, title = 'Issue 12') {
    const home = mkdtempSync(join(tmpdir(), 'lar-restart-home-'));

    t.onTestFinished(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
    checkouts(home, { 'lar-factory': 'git@github.com:maddec01/lar-factory.git' });

    const env = {
        HOME: home,
        T3_STATE_DB: projectsDb(t, [{ id: 'project-factory', root: `${home}/Developer/lar/lar-factory` }]),
    };

    /** Starts a board on this machine with the fake gh and t3 as `options` say, and `extra` in its environment; `recorded` imports issue 12 once, as onboarding did. */
    return (options: object = {}, recorded = false, extra: Record<string, string> = {}) =>
        startBoard(
            t,
            {
                items: [{ ...boardIssue(12, 'Queued'), content: { ...boardIssue(12, 'Queued').content!, title } }],
                recorded,
                ...options,
            },
            false,
            true,
            { ...env, FAST_LOCAL_REFRESH_ONLY: '1', ...extra },
        );
}

const start = (board: Board, workId: string) => board.postSession({ itemId: workId }, '/api/start');
const starts = async (board: Board) => (await board.t3Calls()).filter((args) => args[0] === 'launch').length;

/** The launch intents the work record holds, with each one's outcome. */
async function intents(board: Board, workId: string) {
    const records = await openWorkRecords(workRecordsPath(board.dataDir));

    try {
        return records
            .launchIntents({ workId })
            .map(({ threadId, failure, resolvedAt }) => ({ threadId, failure: !!failure, resolved: !!resolvedAt }));
    } finally {
        records.close();
    }
}

test(
    'a database upgraded by another process keeps the board alive with its cached view and one restart notice',
    { timeout: 20_000 },
    async (t) => {
        const board = await machine(t)({}, true);
        const records = await openWorkRecords(workRecordsPath(board.dataDir));
        let settledAt = '';

        try {
            while (!records.observations(board.id(12)).some((o) => o.of === 'ticket')) await sleep(20);

            settledAt = records.read(board.id(12)).updatedAt;
        } finally {
            records.close();
        }

        const before = await until(
            board,
            (data) =>
                data.fetchedAt !== null &&
                data.firstRead.settled &&
                data.items.some((item) => item.id === board.id(12) && item.updatedAt === settledAt),
        );
        // Simulate a newer lar-work process after this server has opened the database. No live user data is involved.
        const external = new DatabaseSync(workRecordsPath(board.dataDir));

        try {
            const version = Number(external.prepare('PRAGMA user_version').get()!.user_version);

            external.exec(`PRAGMA user_version = ${version + 1000}`);
        } finally {
            external.close();
        }

        const after = await until(board, (data) => data.localProblem === 'Restart Lar Factory to continue.');

        assert.deepEqual(after.items, before.items, 'a failed local read preserves the last successful items');
        assert.equal(after.error, 'Restart Lar Factory to continue.');
        assert.equal((await fetch(`${board.url}/healthz`)).status, 200);
        assert.equal((await fetch(`${board.url}/api/board`)).status, 200);

        // Two more local ticks, each pushing the board, must not crash the process.
        let pushes = 0;

        await until(board, () => ++pushes > 2);
        assert.equal((await fetch(`${board.url}/api/board`)).status, 200);
    },
);

/** Writes to the board's records from outside the board, as lar-work does. */
async function writeRecords<T>(dataDir: string, write: (records: WorkRecords) => T): Promise<T> {
    const records = await openWorkRecords(workRecordsPath(dataDir));

    try {
        return write(records);
    } finally {
        records.close();
    }
}

test(
    'a lar-work write while the board is closed shows after its restart, beside the records it held',
    { timeout: 30_000 },
    async (t) => {
        const boardOn = machine(t);
        const before = await boardOn({ items: [] });

        await until(before, (d) => d.fetchedAt !== null);

        const kept = await writeRecords(before.dataDir, (records) =>
            records.create({ title: 'Kept', repository: 'maddec01/lar-factory', kind: 'feature' }),
        );

        await until(before, (d) => d.items.some((i) => i.id === kept.workId));
        await before.stop();

        const moved = await writeRecords(before.dataDir, (records) =>
            records.update(kept.workId, kept.revision, { status: 'Shaping' }),
        );
        const added = await writeRecords(before.dataDir, (records) =>
            records.create({ title: 'Written while closed', repository: 'maddec01/lar-factory', kind: 'bug' }),
        );
        const after = await boardOn({ items: [] });
        const shown = await until(after, (d) => d.items.length === 2);

        assert.deepEqual(
            shown.items.map((i) => [i.id, i.status]).sort((a, b) => String(a).localeCompare(String(b))),
            [
                [kept.workId, 'Shaping'],
                [added.workId, 'List'],
            ].sort((a, b) => String(a).localeCompare(String(b))),
        );
        assert.equal(moved.revision, kept.revision + 1);
        assert.deepEqual([...(await before.calls()), ...(await after.calls())].filter(writesRepository), []);
    },
);

test('a successful start holds its thread after a restart, so Start there asks T3 for no other', async (t) => {
    const boardOn = machine(t);
    const before = await boardOn({}, true);
    const workId = before.id(12);

    await until(before, (d) => d.items.some((i) => i.id === workId));
    assert.equal((await start(before, workId)).status, 200);
    await before.stop();

    const after = await boardOn();

    await until(after, (d) => d.items.some((i) => i.id === workId));

    const again = await start(after, workId);

    assert.deepEqual([again.status, (await again.json()).thread?.threadId], [409, 'thread-1']);
    assert.equal(await starts(after), 0);
    assert.deepEqual(await intents(after, workId), [{ threadId: 'thread-1', failure: false, resolved: true }]);
});

test(
    'an uncertain start stays unresolved across a restart: T3 is read before anything, and no second thread starts',
    { timeout: 30_000 },
    async (t) => {
        const title = 'A long issue title '.repeat(6).trim();
        const boardOn = machine(t, title);
        const before = await boardOn({ t3: { fail: 'garbage' } }, true);
        const workId = before.id(12);

        await until(before, (d) => d.items.some((i) => i.id === workId));

        assert.equal((await (await start(before, workId)).json()).uncertain, true);

        const message = await shapePrompt(before, `#12 ${title}`, workId);

        await before.stop();

        const down = await boardOn({ t3: { fail: 'down' } });

        await until(down, (d) => d.items.some((i) => i.id === workId));

        const unread = await start(down, workId);

        assert.deepEqual([unread.status, (await unread.json()).uncertain], [202, true]);
        assert.equal(await starts(down), 0, "T3 that can't be read permits no retry");
        assert.ok(
            (await down.t3Calls()).some((args) => args[1] === 'list'),
            'the restarted board inspects T3 first',
        );
        await down.stop();

        const after = await boardOn({ t3: { recover: 'late', firstMessage: message } });

        await until(after, (d) => d.items.some((i) => i.id === workId));

        const settled = await start(after, workId);
        const recovered = (await settled.json()).thread;

        assert.deepEqual([settled.status, recovered?.threadId], [200, 'thread-1']);
        assert.ok(recovered.title.endsWith('…'));
        assert.ok(recovered.title.length <= 80);
        assert.equal(await starts(after), 0);
        assert.deepEqual(await intents(after, workId), [{ threadId: 'thread-1', failure: false, resolved: true }]);
        assert.equal(
            ((await after.board()) as BoardData).items.find((i) => i.id === workId)?.status,
            'Shaping',
            'settling a confirmed start moves into Shaping',
        );
    },
);
