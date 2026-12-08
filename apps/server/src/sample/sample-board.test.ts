import type { BoardData } from '@lar-factory/shared';
import fixture from '@lar-factory/shared/test/sample.json' with { type: 'json' };
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vite-plus/test';

import { createBoardState } from '../board/board-state.ts';
import { createSampleBoard } from './sample-board.ts';
import { SAMPLE_DESK_SCENARIOS } from './sample-scenarios.ts';

test('sample scenarios project an unlisted Azure DevOps work record with its fallback URL and readable saved context', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'unlisted-azure-sample-test-'));

    vi.stubEnv('LAR_FACTORY_DATA_DIR', dir);

    const board = createBoardState(structuredClone(fixture) as unknown as BoardData);
    const sample = await createSampleBoard(board, fixture as unknown as BoardData);

    try {
        expect(SAMPLE_DESK_SCENARIOS).toContainEqual({ action: 'unlisted-azure-ticket' });

        const reply = await sample.sampleControl({ action: 'unlisted-azure-ticket' });

        expect(reply.status).toBe(200);

        const item = board.find((reply.body as { workId: string }).workId)!;

        expect(item).toBeDefined();
        expect(item.repo).toBe('lar-factory-sample/Mobile%20App/mobile-app');
        expect(item.number).toBe(7402);
        expect(item.recorded).toBe(true);
        expect(item.status).toBe('Queued');
        expect(item.needsYou).toBeUndefined();
        expect(item.url).toBe('https://dev.azure.com/lar-factory-sample/Mobile%20App/_workitems/edit/7402');

        // Confirm the seeded ticket is absent from the fake tracker's latest read after seeding.
        expect(await sample.itemDetails.labels(item)).toMatchObject({ status: 409 });

        const details = await sample.itemDetails.details(item);

        expect('error' in details).toBe(false);

        if ('error' in details) return;

        expect(details.body).toBe(details.record?.context);
        expect(details.body.length).toBeGreaterThan(0);
        expect(details.spec).toBeUndefined();
    } finally {
        sample.close();
        vi.unstubAllEnvs();
        rmSync(dir, { recursive: true, force: true });
    }
});
