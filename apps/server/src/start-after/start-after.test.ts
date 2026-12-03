import { blockedText } from '@lar-factory/shared';
import type { BoardData } from '@lar-factory/shared';
import { openWorkRecords, type WorkRecords } from '@lar-factory/work-records';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vite-plus/test';

import { LISTED, MANIFEST_ONLY, reportedModelSource } from '../../test/reported-model-source.ts';
import { createBoardState } from '../board/board-state.ts';
import { recordItems } from '../items/record-items.ts';
import { armedWorkGone, createStartAfter } from './start-after.ts';

const REPO = 'maddec01/lar-factory';
const at = (records: WorkRecords, workId: string) => records.read(workId).revision;
/** Each kind of blocker with the local facts that complete it, the last fact left out until `finish`. */
const BLOCKERS: {
    kind: 'decision' | 'build';
    start: (records: WorkRecords, workId: string) => void;
    finish: (records: WorkRecords, workId: string) => void;
}[] = [
    {
        kind: 'decision',
        start(records, workId) {
            const concept = records.create({ title: 'Concept', repository: REPO, kind: 'concept', status: 'Shaping' });

            records.setParent(workId, at(records, workId), concept.workId);
            records.setBody(workId, at(records, workId), 'answer', 'Use SQLite.');
            records.setBody(workId, at(records, workId), 'domain-drafts', 'None.');
        },
        finish(records, workId) {
            const concept = records.read(workId).parentId!;

            records.setBody(concept, at(records, concept), 'map', '# Map\n\nSettled.');
        },
    },
    {
        kind: 'build',
        start(records, workId) {
            records.setPullRequest(workId, at(records, workId), `${REPO}#90`);
            records.observe(workId, at(records, workId), { of: 'pr', state: 'open' });
        },
        finish: (records, workId) => void records.observe(workId, at(records, workId), { of: 'pr', state: 'merged' }),
    },
];

for (const { kind, start, finish } of BLOCKERS) {
    test(`Start after waits on a ${kind} blocker until its local facts complete it, never on its Status or thread`, async (t) => {
        const dir = mkdtempSync(join(tmpdir(), 'lar-start-after-'));
        const records = await openWorkRecords(join(dir, 'work-records.db'));

        t.onTestFinished(() => {
            records.close();
            rmSync(dir, { recursive: true, force: true });
        });

        const blocker = records.create({
            title: `The ${kind}`,
            repository: REPO,
            kind,
            status: kind === 'build' ? 'In progress' : 'Shaping',
        });
        const work = records.create({ title: 'Waiting work', repository: REPO, kind: 'feature', status: 'Queued' });

        records.addBlocker(work.workId, work.revision, blocker.workId);
        start(records, blocker.workId);
        records.update(blocker.workId, at(records, blocker.workId), { status: 'Done' });
        records.addThread(blocker.workId, at(records, blocker.workId), `thread-${kind}`, 'build');

        const board = createBoardState({ items: recordItems(records, [], [REPO]), repos: [] } as unknown as BoardData);
        const reread = () => board.applyRead(recordItems(records, [], [REPO]), board.revision(), (items) => items);
        const started: unknown[][] = [];
        const deps = {
            file: join(dir, 'armed.json'),
            offerModelChoices: () => [],
            modelsPending: () => false,
            gone: () => false,
            commands: {
                startRefusal: () => null,
                start: async (...args: unknown[]) => {
                    started.push(args);

                    return { status: 200, body: { error: null } };
                },
                startBuild: async () => ({ status: 200, body: { error: null } }),
            },
        };
        const startAfter = createStartAfter({ board, ...deps });

        assert.equal(blockedText(board.find(work.workId)!), `Blocked by The ${kind} until it completes`);
        assert.equal(startAfter.arm(work.workId, undefined).status, 200);

        const restarted = createBoardState({ items: [], repos: [] } as unknown as BoardData);

        createStartAfter({ board: restarted, ...deps });
        assert.deepEqual(restarted.snapshot().armed, { [work.workId]: {} }, 'a restart keeps the armed start');
        await startAfter.startUnblocked();
        assert.deepEqual(started, []);

        finish(records, blocker.workId);
        reread();
        await startAfter.startUnblocked();
        assert.deepEqual(started, [[work.workId, undefined, true]]);
    });
}

test('an armed start whose item the board does not show stays armed until the records or the onboarded list say it is gone', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'start-after-gone-'));
    const records = await openWorkRecords(join(dir, 'work-records.db'));

    try {
        const file = join(dir, 'armed.json');
        const work = records.create({ title: 'Ticketless', repository: REPO, kind: 'build', status: 'Ready' });
        let list: () => { repo: string }[] = () => [{ repo: REPO }];
        const board = createBoardState({ items: [], repos: [] } as unknown as BoardData);

        writeFileSync(file, JSON.stringify({ [work.workId]: {}, gone: {} }));

        const startAfter = createStartAfter({
            board,
            file,
            offerModelChoices: () => [],
            modelsPending: () => false,
            gone: armedWorkGone(records, () => list()),
            commands: {
                startRefusal: () => null,
                start: async () => ({ status: 200, body: { error: null } }),
                startBuild: async () => ({ status: 200, body: { error: null } }),
            },
        });

        await startAfter.startUnblocked();
        assert.deepEqual(
            board.snapshot().armed,
            { [work.workId]: {} },
            'an empty board proves nothing, and a work ID with no record is gone',
        );
        list = () => {
            throw new Error('unreadable');
        };
        await startAfter.startUnblocked();
        assert.deepEqual(board.snapshot().armed, { [work.workId]: {} }, 'an unreadable list proves nothing');
        list = () => [];
        await startAfter.startUnblocked();
        assert.deepEqual(board.snapshot().armed, {}, 'a repository off the list is gone');
        assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {});

        list = () => [{ repo: REPO }];

        const gone = armedWorkGone(records, () => list());

        assert.equal(gone(work.workId), false);
        records.update(work.workId, records.read(work.workId).revision, { status: 'In progress' });
        assert.equal(gone(work.workId), true, 'it moved on from Ready');

        const aside = records.create({ title: 'Aside', repository: REPO, kind: 'build', status: 'Ready' });

        records.setAside(aside.workId, aside.revision);
        assert.equal(gone(aside.workId), true, 'set aside');
        assert.equal(armedWorkGone(null, () => list())(work.workId), false, 'unreadable records prove nothing');
    } finally {
        records.close();
        rmSync(dir, { recursive: true, force: true });
    }
});

test('Start after retains authorization across a capacity hold and launches once when room returns', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'start-after-capacity-'));
    const records = await openWorkRecords(join(dir, 'work.db'));

    t.onTestFinished(() => {
        records.close();
        rmSync(dir, { recursive: true, force: true });
    });

    const build = records.create({ title: 'Waiting build', repository: REPO, kind: 'build', status: 'Ready' });
    const blocker = records.create({ title: 'Prerequisite', repository: REPO, kind: 'decision' });

    records.addBlocker(build.workId, at(records, build.workId), blocker.workId);

    const board = createBoardState({ items: recordItems(records, [], [REPO]), repos: [] } as unknown as BoardData);
    let attempts = 0;
    const startAfter = createStartAfter({
        board,
        file: join(dir, 'armed.json'),
        gone: () => false,
        offerModelChoices: () => [],
        modelsPending: () => false,
        commands: {
            startRefusal: () => null,
            start: async () => {
                throw Error('A build must use Start build.');
            },
            startBuild: async (...args) => {
                assert.deepEqual(args.slice(2), [true, { automatic: true }]);

                return ++attempts === 1
                    ? { status: 409, body: { error: 'Shared build capacity is full.', hold: true } }
                    : { status: 200, body: { error: null } };
            },
        },
    });

    assert.equal(startAfter.arm(build.workId, undefined).status, 200);
    records.setBody(blocker.workId, at(records, blocker.workId), 'answer', 'Settled.');
    records.setBody(blocker.workId, at(records, blocker.workId), 'domain-drafts', 'None.');
    board.applyRead(recordItems(records, [], [REPO]), board.revision(), (items) => items);
    await startAfter.startUnblocked();
    assert.ok(board.snapshot().armed?.[build.workId]);
    assert.deepEqual(board.snapshot().armedErrors, {}, 'a capacity hold is waiting, not a failed start');
    await startAfter.startUnblocked();
    await startAfter.startUnblocked();
    assert.equal(attempts, 2);
    assert.equal(board.snapshot().armed?.[build.workId], undefined);
});

test("an armed start waits while T3 hasn't listed its instance's models, then starts", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'start-after-models-'));
    const records = await openWorkRecords(join(dir, 'work.db'));

    t.onTestFinished(() => {
        records.close();
        rmSync(dir, { recursive: true, force: true });
    });

    const source = reportedModelSource(dir);
    const work = records.create({ title: 'Waiting', repository: REPO, kind: 'build', status: 'Ready' });
    const other = records.create({ title: 'Blocked', repository: REPO, kind: 'build', status: 'Ready' });

    records.addBlocker(other.workId, at(records, other.workId), work.workId);

    const file = join(dir, 'armed.json');
    const started: unknown[] = [];

    writeFileSync(file, JSON.stringify({ [work.workId]: { model: LISTED } }));

    const board = createBoardState({ items: recordItems(records, [], [REPO]), repos: [] } as unknown as BoardData);
    const startAfter = createStartAfter({
        board,
        file,
        gone: () => false,
        offerModelChoices: source.offerModelChoices,
        modelsPending: source.modelsPending,
        commands: {
            startRefusal: () => null,
            start: async () => ({ status: 200, body: { error: null } }),
            startBuild: async (_id, model) => {
                started.push(model);

                return { status: 200, body: { error: null } };
            },
        },
    });

    await startAfter.startUnblocked();
    source.readWithoutCodex();
    await startAfter.startUnblocked();
    assert.deepEqual(board.snapshot().armed, { [work.workId]: { model: LISTED } });
    assert.deepEqual(board.snapshot().armedErrors, {});
    assert.deepEqual(started, []);

    source.readCodex();
    assert.equal(startAfter.arm(other.workId, LISTED).status, 200);
    assert.equal(startAfter.arm(other.workId, MANIFEST_ONLY).status, 422);
    await startAfter.startUnblocked();
    assert.deepEqual(started, [LISTED]);
    assert.equal(board.snapshot().armed?.[work.workId], undefined);
});

test('a Start after error that clears with its cause never arms its decision again until a person does', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'start-after-clear-'));
    const records = await openWorkRecords(join(dir, 'work.db'));

    t.onTestFinished(() => {
        records.close();
        rmSync(dir, { recursive: true, force: true });
    });

    const concept = records.create({ title: 'Concept', repository: REPO, kind: 'concept', status: 'Shaping' });

    records.addThread(concept.workId, concept.revision, 'shaper', 'shape');

    const decision = records.createPart({
        parentId: concept.workId,
        parentRevision: at(records, concept.workId),
        title: 'Decision',
        repository: REPO,
        kind: 'decision',
        body: 'Method: grill\nChoose.',
        blockerIds: [],
    }).workId;
    const board = createBoardState({ items: recordItems(records, [], [REPO]), repos: [] } as unknown as BoardData);
    let reason: string | null = 'Merging.';
    let starts = 0;
    const startAfter = createStartAfter({
        board,
        records,
        file: join(dir, 'armed.json'),
        gone: () => false,
        offerModelChoices: () => [],
        modelsPending: () => false,
        commands: {
            startRefusal: () => ({ error: reason }),
            start: async () => {
                starts++;

                return { status: 409, body: { error: reason }, repeatable: true };
            },
            startBuild: async () => ({ status: 200, body: { error: null } }),
        },
    });
    const refresh = async () => {
        startAfter.recheck();
        await startAfter.startUnblocked();
    };

    await startAfter.startUnblocked();
    assert.deepEqual(board.snapshot().armedErrors, { [decision]: 'Merging.' });
    reason = 'Another reason.';
    await refresh();
    assert.deepEqual(board.snapshot().armedErrors, { [decision]: 'Another reason.' });
    reason = null;
    await refresh();
    await refresh();
    assert.deepEqual(board.snapshot().armedErrors, {});
    assert.deepEqual(board.snapshot().armed, {});
    assert.equal(starts, 1);

    // Start after arms only blocked work, so the person arms it while a blocker is open.
    const blocker = records.create({ title: 'Blocker', repository: REPO, kind: 'build', status: 'List' }).workId;
    const reread = () => board.update({ items: recordItems(records, [], [REPO]) });

    records.addBlocker(decision, at(records, decision), blocker);
    reread();
    assert.equal(startAfter.arm(decision, undefined).status, 200);
    records.removeBlocker(decision, at(records, decision), blocker);
    reread();
    await refresh();
    assert.equal(starts, 2);
});
