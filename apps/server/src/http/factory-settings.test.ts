import type { BoardData } from '@lar-factory/shared';
import type { FactorySettingsState } from '@lar-factory/shared/factory-settings';
import { mkdirSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { expect, test, vi } from 'vite-plus/test';

import { tempDir } from '../../test/stats-db.ts';
import { createBoardState } from '../board/board-state.ts';
import { factorySettingsService } from '../settings/factory-settings.ts';
import { createBoardServer, type HttpDeps } from './http.ts';

test('settings reads and writes use the existing origin, app-secret and body guards', async (t) => {
    const save = vi.fn(() => ({ status: 200, body: { error: null } }));
    const read = vi.fn(() => ({ settings: { version: 1 } }));
    const { server, endStreams } = createBoardServer({
        board: createBoardState({ repos: [], items: [], modelChoices: [] } as unknown as BoardData),
        ready: () => undefined,
        appSecret: 'test-secret',
        sample: true,
        sampleControl: async () => ({ status: 200, body: {} }),
        factorySettings: { read, save },
    } as unknown as HttpDeps);

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.onTestFinished(
        () =>
            new Promise<void>((resolve) => {
                endStreams();
                server.close(() => resolve());
            }),
    );

    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const url = `${origin}/api/factory-settings`;
    const headers = { Origin: origin, 'Content-Type': 'application/json', 'X-Board-Secret': 'test-secret' };

    expect((await fetch(url)).status).toBe(200);
    expect(read).toHaveBeenCalledWith([]);
    expect(
        (await fetch(url, { method: 'POST', headers: { ...headers, Origin: 'https://foreign.invalid' }, body: '{}' }))
            .status,
    ).toBe(403);
    expect(
        (await fetch(url, { method: 'POST', headers: { ...headers, 'X-Board-Secret': 'wrong' }, body: '{}' })).status,
    ).toBe(403);
    expect((await fetch(url, { method: 'POST', headers, body: '[]' })).status).toBe(400);
    expect(save).not.toHaveBeenCalled();
    expect(
        (await fetch(url, { method: 'POST', headers, body: '{"revision":"current","settings":{"version":1}}' })).status,
    ).toBe(200);
    expect(save).toHaveBeenCalledWith({ revision: 'current', settings: { version: 1 } });
});

test('HTTP save and load round-trip preserves stage overrides, custom reviewers and retro', async (t) => {
    const dir = tempDir(t, 'lar-http-settings-');
    const agents = join(dir, 'skills', 'lar-build', 'agents');

    mkdirSync(agents, { recursive: true });
    for (const id of ['code', 'security', 'ui', 'performance'])
        writeFileSync(join(agents, `reviewer-${id}.md`), `Default ${id}`);

    const { server, endStreams } = createBoardServer({
        board: createBoardState({ repos: [], items: [], modelChoices: [] } as unknown as BoardData),
        ready: () => undefined,
        appSecret: 'test-secret',
        sample: false,
        factorySettings: factorySettingsService(dir, dir),
    } as unknown as HttpDeps);

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.onTestFinished(
        () =>
            new Promise<void>((resolve) => {
                endStreams();
                server.close(() => resolve());
            }),
    );

    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const url = `${origin}/api/factory-settings`;
    const headers = { Origin: origin, 'Content-Type': 'application/json', 'X-Board-Secret': 'test-secret' };
    const initial = (await (await fetch(url)).json()) as FactorySettingsState;
    const next = structuredClone(initial.settings);

    next.stages.building = { model: { instanceId: 'antigravity', model: 'gemini-4-neon' }, effort: 'high' };
    next.stages.review = { effort: 'medium' };
    next.retro = false;
    next.reviewers.push({
        id: 'api',
        name: 'API',
        mode: { kind: 'always' },
        instructions: { kind: 'revision', revision: 1 },
        revisions: [{ revision: 1, text: 'Check API contracts.' }],
    });

    const saved = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ revision: initial.revision, settings: next }),
    });

    expect(saved.status).toBe(200);

    const reloaded = (await (await fetch(url)).json()) as FactorySettingsState;

    expect(reloaded.settings).toEqual(next);
});
