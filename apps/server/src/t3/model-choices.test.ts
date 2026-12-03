import { t3DefaultDetail } from '@lar-factory/shared';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'vite-plus/test';
import type { TestContext } from 'vite-plus/test';

import { tempDir } from '../../test/stats-db.ts';
import {
    awaitsModels,
    effectiveDefaults,
    findModelChoice,
    launchSelection,
    loadModelChoices,
    type ModelSources,
} from './model-choices.ts';
import { createReportedModels, mergeReportedModels } from './reported-models.ts';

const MANIFEST = {
    fetchedAtMs: 1,
    manifest: {
        currentModels: { codex: ['gpt-b', 'gpt-a'], claudeAgent: ['claude-opus', 'claude-new'], cursor: ['cursor-1'] },
        providers: {
            codex: {
                models: [
                    { slug: 'gpt-a', name: 'GPT A' },
                    { slug: 'gpt-b', name: 'GPT B' },
                ],
            },
            claudeAgent: {
                models: [
                    { slug: 'claude-opus', name: 'Claude Opus' },
                    { slug: 'claude-old', name: 'Claude Old' },
                ],
            },
            cursor: { models: [{ slug: 'cursor-1', name: 'Cursor 1' }] },
        },
    },
};

function files(t: TestContext, settings: unknown, manifest: unknown = MANIFEST) {
    const dir = tempDir(t, 'lar-model-choices-');
    const write = (name: string, value: unknown) => {
        writeFileSync(join(dir, name), typeof value === 'string' ? value : JSON.stringify(value));

        return join(dir, name);
    };

    return {
        settings: write('settings.json', settings),
        manifest: write('model-manifest.json', manifest),
        clientSettings: join(dir, 'client-settings.json'),
        reported: new Map(),
    } satisfies ModelSources;
}

/** A T3 server config whose provider list reports these models. */
const config = (
    ...providers: { instanceId: string; driver?: string; enabled?: boolean; status?: string; models: object[] }[]
) => ({
    providers: providers.map((provider) => ({ driver: provider.instanceId, enabled: true, ...provider })),
});
const reports = (...providers: Parameters<typeof config>) => mergeReportedModels(new Map(), config(...providers))!;
const labels = (sources: ModelSources, instanceId: string) =>
    loadModelChoices(sources)
        .groups.find((group) => group.instanceId === instanceId)
        ?.models.map((m) => m.label);

const CODEX = {
    instanceId: 'codex',
    name: 'Codex · Default',
    models: [
        { slug: 'gpt-b', label: 'B' },
        { slug: 'gpt-a', label: 'A' },
    ],
};
const CLAUDE_MODELS = [
    { slug: 'claude-opus', label: 'Opus' },
    { slug: 'claude-new', label: 'New' },
];

test("before T3 reports, offers each enabled instance's current manifest models under short names", (t) => {
    assert.deepEqual(loadModelChoices(files(t, { providerInstances: {} })).groups, [
        CODEX,
        { instanceId: 'claudeAgent', name: 'Claude · Default', models: CLAUDE_MODELS },
    ]);
});

test("offers T3's reported list without legacy or hidden models, and keeps custom ones", (t) => {
    const sources = {
        ...files(t, {
            providerInstances: {
                codex: {
                    driver: 'codex',
                    config: {
                        customModels: ['gpt-old', 'gpt-hidden[1m]', { slug: 'gpt-hidden', name: 'GPT Mine' }, 'gpt-a'],
                    },
                },
            },
        }),
        reported: reports({
            instanceId: 'codex',
            models: [
                { slug: 'gpt-6.2-sol', name: 'GPT-6.2-Sol' },
                { slug: 'gpt-hidden', name: 'GPT-5 Hidden' },
                { slug: 'gpt-old', name: 'GPT-4 Old', isLegacy: true },
                { slug: 'gpt-dropped', name: 'GPT-4 Dropped', isLegacy: true },
            ],
        }),
    };

    writeFileSync(
        sources.clientSettings,
        JSON.stringify({ providerModelPreferences: { codex: { hiddenModels: ['gpt-hidden'] } } }),
    );

    const { groups } = loadModelChoices(sources);

    assert.deepEqual(groups[0]!.models, [
        { slug: 'gpt-6.2-sol', label: '6.2 Sol' },
        { slug: 'gpt-old', label: '4 Old' },
        { slug: 'gpt-hidden[1m]', label: '5 Hidden · 1M context' },
        { slug: 'gpt-hidden', label: 'GPT Mine' },
        // Only the manifest's list still has it as current, so the custom entry is what offers it.
        { slug: 'gpt-a', label: 'A' },
    ]);
    assert.ok(findModelChoice(groups, { instanceId: 'codex', model: 'gpt-6.2-sol' }));
    assert.equal(findModelChoice(groups, { instanceId: 'codex', model: 'gpt-b' }), null, 'only the manifest has it');
});

test("names models as T3's own pickers do", (t) => {
    const providerInstances = {
        codex: { driver: 'codex' },
        claudeAgent: {
            driver: 'claudeAgent',
            config: { customModels: ['claude-opus-5-5[1m]', { slug: 'mine', name: 'Claude Of Mine' }] },
        },
        antigravity: { driver: 'antigravity', enabled: true },
        opencode: { driver: 'opencode', enabled: true },
    };
    const named = (...names: string[]) => names.map((name) => ({ slug: name, name }));
    const sources = {
        ...files(t, { providerInstances }),
        reported: reports(
            {
                instanceId: 'codex',
                models: [...named('GPT-6.2-Sol', 'GPT-5.5'), { slug: 's', name: 'GPT-6 Long', shortName: 'Tiny' }],
            },
            {
                instanceId: 'claudeAgent',
                models: [{ slug: 'claude-opus-5-5', name: 'Claude Opus 5.5', aliases: ['opus'] }],
            },
            { instanceId: 'antigravity', models: named('Gemini 4 Neon', 'Gemini 3.8 Flash', 'Orchestrator (Neon)') },
            {
                instanceId: 'opencode',
                models: named('Gemini 3.8 Flash', 'Gemini 4 Neon', 'Anthropic: Claude Opus 5.5'),
            },
        ),
    };

    assert.deepEqual(labels(sources, 'codex'), ['6.2 Sol', 'GPT-5.5', 'Tiny']);
    assert.deepEqual(labels(sources, 'claudeAgent'), ['Opus 5.5', 'Opus 5.5 · 1M context', 'Claude Of Mine']);
    assert.deepEqual(labels(sources, 'antigravity'), ['4 Neon', '3.8 Flash', 'Orchestrator (Neon)']);
    assert.deepEqual(labels(sources, 'opencode'), ['Gemini 3.8 Flash', '4 Neon', 'Opus 5.5']);
});

test('the Project default in T3 line names current, legacy and aliased models on their own instance', (t) => {
    const { groups, names } = loadModelChoices({
        ...files(t, { providerInstances: { antigravity: { driver: 'antigravity', enabled: true } } }),
        reported: reports(
            {
                instanceId: 'antigravity',
                models: [{ slug: 'gemini-4-neon', name: 'Gemini 4 Neon', aliases: ['antigravity-default'] }],
            },
            {
                instanceId: 'claudeAgent',
                models: [
                    { slug: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
                    { slug: 'claude-opus-4-8', name: 'Claude Opus 4.8', isLegacy: true },
                ],
            },
        ),
    });
    const line = (instanceId: string, model: string) =>
        t3DefaultDetail({ modelChoices: groups, modelNames: names }, { instanceId, model });

    assert.equal(line('antigravity', 'gemini-4-neon'), 'Antigravity · Default 4 Neon');
    assert.equal(line('antigravity', 'antigravity-default'), 'Antigravity · Default 4 Neon');
    assert.equal(line('claudeAgent', 'claude-opus-4-8'), 'Claude · Default Opus 4.8');
    assert.equal(line('claudeAgent', 'claude-opus-4-8[1m]'), 'Claude · Default Opus 4.8 · 1M context');
});

test('a failed or poorer read keeps the last good list, and before one the manifest is used', async (t) => {
    const files_ = files(t, { providerInstances: {} });
    const good = config({ instanceId: 'codex', models: [{ slug: 'gpt-new', name: 'GPT-9 New' }] });
    let now = 0;
    let available = false;
    let reads = 0;
    let answer: () => unknown = () => {
        throw Error('T3 is gone');
    };
    let changes = 0;
    const reported = createReportedModels({
        read: async () => {
            reads += 1;

            return answer();
        },
        available: () => available,
        changed: () => {
            changes += 1;
        },
        now: () => now,
    });
    const read = async (next: () => unknown) => {
        answer = next;
        now += 60_000;
        await reported.refresh();
    };
    const sources = () => ({ ...files_, reported: reported.list() });

    await reported.refresh();
    assert.equal(reads, 0, 'sample and disconnected boards never ask T3');
    available = true;
    await reported.refresh();
    assert.equal(reads, 1);
    assert.deepEqual(labels(sources(), 'codex'), ['B', 'A']);
    assert.equal(awaitsModels(sources(), 'codex'), true);
    assert.equal(awaitsModels(sources(), 'cursor'), false, 'a disabled instance has nothing to wait for');

    answer = () => good;
    await reported.refresh();
    assert.equal(changes, 0, 'at most one read a minute');

    await read(() => good);
    assert.deepEqual(labels(sources(), 'codex'), ['9 New']);
    assert.equal(awaitsModels(sources(), 'codex'), false);
    // A good read that omits an instance is no list for it.
    assert.deepEqual(labels(sources(), 'claudeAgent'), ['Opus', 'New']);
    assert.equal(awaitsModels(sources(), 'claudeAgent'), true);

    for (const poorer of [
        () => {
            throw Error('T3 is gone');
        },
        () => ({}),
        () => config(),
        () => config({ instanceId: 'codex', models: [] }),
        () => config({ instanceId: 'codex', models: [{ slug: 'mine', name: 'mine', isCustom: true }] }),
        () => config({ instanceId: 'codex', enabled: false, models: [{ slug: 'default', name: 'Default' }] }),
    ]) {
        await read(poorer);
        assert.deepEqual(labels(sources(), 'codex'), ['9 New']);
        assert.equal(awaitsModels(sources(), 'codex'), false);
    }
    assert.equal(changes, 1);

    const custom = { instanceId: 'claudeAgent', models: [{ slug: 'mine', name: 'mine', isCustom: true }] };

    await read(() => config({ ...custom, status: 'warning' }));
    assert.equal(awaitsModels(sources(), 'claudeAgent'), true, 'not checked yet');
    await read(() => config({ ...custom, status: 'ready' }));
    assert.equal(awaitsModels(sources(), 'claudeAgent'), false, 'a checked provider with only custom models');
});

test('no other settings or provider value leaves the option list', (t) => {
    const choices = loadModelChoices({
        ...files(t, {
            apiKey: 'SECRET-1',
            providerInstances: {
                claudeAgent: {
                    driver: 'claudeAgent',
                    displayName: 'VI',
                    config: { homePath: 'SECRET-2', binaryPath: 'SECRET-3', launchArgs: ['SECRET-4'] },
                },
            },
        }),
        reported: reports({
            instanceId: 'codex',
            auth: { email: 'SECRET-5' },
            models: [
                {
                    slug: 'gpt-a',
                    name: 'GPT-6 A',
                    subProvider: 'SECRET-6',
                    capabilities: {
                        optionDescriptors: [
                            {
                                id: 'reasoningEffort',
                                type: 'select',
                                options: [{ id: 'high', label: 'High', secret: 'SECRET-7' }, { id: false }],
                            },
                            { id: 'serviceTier', type: 'select', options: [{ id: 'SECRET-8', label: 'Fast' }] },
                        ],
                    },
                },
            ],
        } as never),
    });

    assert.deepEqual(choices.groups[1]!.models, [
        { slug: 'gpt-a', label: '6 A', efforts: [{ value: 'high', label: 'High' }] },
    ]);
    assert.doesNotMatch(JSON.stringify(choices), /SECRET/);
});

test('a choice is offered only as an enabled instance and one of its models', () => {
    const groups = [CODEX];

    assert.deepEqual(findModelChoice(groups, { instanceId: 'codex', model: 'gpt-a' }), {
        instanceId: 'codex',
        model: 'gpt-a',
    });
    for (const choice of [
        { instanceId: 'codex', model: 'gpt-z' },
        { instanceId: 'cursor', model: 'gpt-a' },
        { instanceId: 'codex' },
        { model: 'gpt-a' },
        { instanceId: 'codex', model: 'gpt-a', extra: 1 },
        'codex',
        null,
        [],
    ]) {
        assert.equal(findModelChoice(groups, choice), null, JSON.stringify(choice));
    }
});

const GLOBAL = {
    instanceId: 'codex',
    model: 'gpt-a',
    options: [
        { id: 'reasoningEffort', value: 'xhigh' },
        { id: 'serviceTier', value: 'default' },
    ],
};
const OVERRIDE = { instanceId: 'claudeAgent', model: 'claude-opus', options: [{ id: 'effort', value: 'medium' }] };
const noLegacy = () => {
    throw Error('folded settings never read the database');
};

test('the T3 Project default follows the project override when settings are folded, ignoring the project row', () => {
    const settings = {
        projectSettingsFolded: true,
        defaultModelSelection: GLOBAL,
        projectSettingsOverrides: { p: { defaultModelSelection: OVERRIDE } },
    };

    assert.deepEqual(effectiveDefaults(settings, 'p', noLegacy).selection, OVERRIDE);
    assert.deepEqual(effectiveDefaults(settings, 'other', noLegacy).selection, GLOBAL);
});

test("the runtime mode follows the project override, then the global setting, then T3's own default", () => {
    const folded = { projectSettingsFolded: true };

    assert.equal(effectiveDefaults(folded, 'p', noLegacy).runtimeMode, 'full-access');
    assert.equal(effectiveDefaults({ ...folded, defaultRuntimeMode: 'auto' }, 'p', noLegacy).runtimeMode, 'auto');
    assert.equal(
        effectiveDefaults(
            {
                ...folded,
                defaultRuntimeMode: 'auto',
                projectSettingsOverrides: { p: { defaultRuntimeMode: 'approval-required' } },
            },
            'p',
            noLegacy,
        ).runtimeMode,
        'approval-required',
    );
});

test("a choice takes the default's options only for the same instance and model", () => {
    const choice = { instanceId: OVERRIDE.instanceId, model: OVERRIDE.model };

    assert.deepEqual(launchSelection(choice, OVERRIDE), OVERRIDE);
    assert.deepEqual(launchSelection(choice, { ...choice }), choice);
    assert.deepEqual(launchSelection(choice, GLOBAL), choice);
    assert.deepEqual(launchSelection(choice, null), choice);
});
