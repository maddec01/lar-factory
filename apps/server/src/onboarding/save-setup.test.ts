import { REPOSITORY_OPERATIONS } from '@lar-factory/shared';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect, type TestContext } from 'vite-plus/test';

import { readRepositoryList } from '../config/repository-config.ts';
import { readRepositorySetups, setOverride } from '../config/repository-settings.ts';
import { saveSetup, type SaveReads } from './save-setup.ts';

const repo = 'team/app';
const answers = { repo, projectId: 'app', itemSource: { kind: 'issues' }, domainDocs: { kind: 'off' }, skills: [] };
const allowed: SaveReads = {
    access: async () => Object.fromEntries(REPOSITORY_OPERATIONS.map((op) => [op, 'allowed'])),
};

async function folder(t: TestContext) {
    const dir = await mkdtemp(join(tmpdir(), 'local-setup-'));

    t.onTestFinished(() => rm(dir, { recursive: true, force: true }));

    return dir;
}

test('onboarding saves local settings, optional purpose and sharing on by default', async (t) => {
    const dir = await folder(t);

    expect(await saveSetup(answers, dir, allowed)).toEqual({ onboarding: [] });
    expect(readRepositorySetups(dir)[0]).toMatchObject({
        repo,
        role: '',
        structureSync: true,
        domainDocs: { kind: 'off' },
        buildMethod: 'prove-it',
    });

    const file = JSON.parse(await readFile(join(dir, 'repository-settings.json'), 'utf8'));

    expect(file.repositories[0].settings.structureSync).toBe(true);
    expect(file.repositories[0].settings).not.toHaveProperty('shared');
    setOverride(repo, 'domainDocs', { kind: 'repository', glossary: 'GLOSSARY.md', adrs: 'docs/adr' }, dir);
    setOverride(repo, 'domainDocs', undefined, dir);
    expect(readRepositorySetups(dir)[0]?.domainDocs).toEqual({ kind: 'off' });
});

test('Azure onboarding saves its selected team without writing to Azure', async (t) => {
    const dir = await folder(t);

    expect(
        await saveSetup(
            {
                ...answers,
                repo: 'org/project/app',
                structureSync: false,
                itemSource: { kind: 'azure-board', team: 'App Team' },
            },
            dir,
            { access: async () => ({}) },
        ),
    ).toEqual({ onboarding: [] });
    expect(readRepositorySetups(dir)[0]?.itemSource).toEqual({ kind: 'azure-board', team: 'App Team' });
});

test('a refused list read stops onboarding before saving anything', async (t) => {
    const dir = await folder(t);
    const result = await saveSetup({ ...answers, structureSync: false }, dir, {
        ...allowed,
        source: async () => {
            throw new Error('Read work items denied');
        },
    });

    expect(result).toEqual({ status: 403, error: "Can't read the selected issue list. Read work items denied" });
    expect(readRepositoryList(dir)).toEqual([]);
});

const vocabularyReads = {
    github: async (path: string) =>
        path.endsWith('/labels?per_page=100') ? [[{ name: 'bug' }]] : [{ owner: { type: 'User' } }],
    azure: async () => ({ value: [{ name: 'Bug' }] }),
};

test('onboarding saves existing vocabulary and explicit none using read-only discovery', async (t) => {
    const dir = await folder(t);
    const vocabulary = { bug: { type: null, labels: ['bug'] }, feature: { type: null, labels: [] } };

    expect(await saveSetup({ ...answers, vocabulary }, dir, { ...allowed, vocabulary: vocabularyReads })).toEqual({
        onboarding: [],
    });
    expect(readRepositorySetups(dir)[0]?.vocabulary.bug).toEqual(vocabulary.bug);
    expect(readRepositorySetups(dir)[0]?.vocabularySources.feature).toBe('local');
});
test('onboarding refuses missing terms and unverified field access before persistence', async (t) => {
    for (const labels of [['missing'], ['bug']]) {
        const dir = await folder(t);

        expect(
            await saveSetup({ ...answers, structureSync: false, vocabulary: { bug: { type: null, labels } } }, dir, {
                access: async () => ({}),
                vocabulary: vocabularyReads,
            }),
        ).toMatchObject({ status: labels[0] === 'missing' ? 400 : 403 });
        expect(readRepositoryList(dir)).toEqual([]);
    }
});

test('onboarding saves a chosen Build method and refuses an invalid one', async (t) => {
    const dir = await folder(t);

    expect(await saveSetup({ ...answers, buildMethod: 'waterfall' }, dir, allowed)).toMatchObject({ status: 400 });
    expect(readRepositoryList(dir)).toEqual([]);

    expect(await saveSetup({ ...answers, buildMethod: 'tdd' }, dir, allowed)).toEqual({ onboarding: [] });
    expect(readRepositorySetups(dir)[0]).toMatchObject({
        buildMethod: 'tdd',
        sources: { buildMethod: 'local' },
    });
});
