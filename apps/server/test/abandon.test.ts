import type { BoardData } from '@lar-factory/shared';
import { boardIssue } from '@lar-factory/shared/test/raw-items';
import assert from 'node:assert/strict';
import { test } from 'vite-plus/test';

import { startBoard, until } from './server-support.ts';
import type { Board } from './server-support.ts';

const abandon = (board: Board, itemId: string) => board.postSession({ itemId }, '/api/abandon');
const closeTicket = (board: Board, itemId: string) => board.postSession({ itemId }, '/api/close-ticket');

const has = (data: BoardData, id: string) => data.items.some((i) => i.id === id);
const writes = async (board: Board) =>
    (await board.httpCalls()).filter(
        ([kind, url]) => kind === 'http-patch' && url === 'https://api.github.com/repos/maddec01/lar-factory/issues/12',
    );

test('Abandon sets the item aside and the board drops it at once, and only Close ticket closes the issue as not planned', async (t) => {
    const board = await startBoard(t, { items: [boardIssue(12, 'List'), boardIssue(13, 'List')] });

    await until(board, (d) => d.items.length === 2);

    const response = await abandon(board, board.id(12));

    assert.equal(response.status, 200);

    const result = await response.json();

    assert.equal(result.error, null);
    assert.ok(!has(result.board, board.id(12)));
    assert.ok(has(result.board, board.id(13)));
    assert.deepEqual(await writes(board), []);
    assert.equal((await closeTicket(board, board.id(12))).status, 200);
    assert.deepEqual(await writes(board), [
        [
            'http-patch',
            'https://api.github.com/repos/maddec01/lar-factory/issues/12',
            JSON.stringify({ state: 'closed', state_reason: 'not_planned' }),
        ],
    ]);
    assert.ok(!(await board.calls()).some((args) => args[0] === 'issue' && args[1] === 'close'));
});
