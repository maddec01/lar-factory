import { defaultFactorySettings, type FactorySettingsState } from '@lar-factory/shared/factory-settings';
import { expect, test, vi } from 'vite-plus/test';

import { $, $$, fetchMock, mountPage, openOptions, sample, settle, text } from '@/test/PageTest';

let state: FactorySettingsState;
let failSave = false;
const button = (label: string) => $$<HTMLButtonElement>('button').find((entry) => text(entry) === label)!;
const stageNode = (stage: string) => $<HTMLButtonElement>(`.factory-stage-node[data-stage="${stage}"]`)!;
const input = (label: string) => $<HTMLInputElement>(`[aria-label="${label}"]`)!;

async function enter(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element) as object, 'value')!.set!.call(element, value);
    await settle(() => element.dispatchEvent(new Event('input', { bubbles: true })));
}

async function pick(label: string, option: string, index = 0) {
    await openOptions($$<HTMLButtonElement>(`[aria-label="${label}"]`)[index]!);
    await settle(() =>
        $$<HTMLElement>('[role="option"]')
            .find((entry) => text(entry) === option)!
            .click(),
    );
    await settle(() => vi.advanceTimersByTime(50));
}

async function save() {
    await settle(() => button('Save changes').click());
}

async function selectStage(stage: string) {
    await settle(() => stageNode(stage).click());
}

async function openSubroles() {
    const summary = $$<HTMLElement>('summary').find((entry) => text(entry).includes('Sub-role overrides'))!;

    await settle(() => summary.click());
}

async function open() {
    failSave = false;
    state = {
        settings: defaultFactorySettings(),
        revision: '0',
        defaults: {
            code: 'Default code',
            security: 'Default security',
            ui: 'Default UI',
            performance: 'Default performance',
        },
        models: [
            {
                instanceId: 'codex',
                name: 'Codex',
                models: [
                    {
                        slug: 'model-a',
                        label: 'Model A',
                        efforts: [
                            { value: 'high', label: 'High' },
                            { value: 'xhigh', label: 'Extra high' },
                        ],
                    },
                    {
                        slug: 'model-b',
                        label: 'Model B',
                        efforts: [{ value: 'low', label: 'Low' }],
                    },
                ],
            },
            {
                instanceId: 'antigravity',
                name: 'Antigravity',
                models: [
                    {
                        slug: 'gemini-4-neon',
                        label: 'Gemini 4 Neon',
                        efforts: [
                            { value: 'low', label: 'Low' },
                            { value: 'medium', label: 'Medium' },
                            { value: 'high', label: 'High' },
                        ],
                    },
                ],
            },
        ],
    };
    fetchMock.mockImplementation((async (url: string, init?: RequestInit) => {
        if (url === '/api/factory-settings') {
            if (init?.method === 'POST') {
                if (failSave)
                    return new Response(JSON.stringify({ error: 'Settings changed in another window.' }), {
                        status: 409,
                    });

                const body = JSON.parse(init.body as string) as FactorySettingsState;

                state = { ...state, settings: body.settings, revision: String(Number(state.revision) + 1) };
            }

            return new Response(JSON.stringify(state));
        }

        return new Response(JSON.stringify(sample));
    }) as never);
    await mountPage(sample);
    await settle(() => $<HTMLButtonElement>('.open-settings')!.click());
    await settle(() => vi.advanceTimersByTime(50));
    await settle(() => button('Reviewers and models').click());
}

test('renders the 5-stage process diagram and updates Retro live without a model picker', async () => {
    await open();

    const stages = $$<HTMLButtonElement>('.factory-stage-node[data-stage]').map((node) => node.dataset.stage);

    expect(stages).toEqual(['shaping', 'planning', 'building', 'review', 'retro']);
    expect(text(stageNode('retro'))).toContain('On');
    expect(stageNode('retro').dataset.enabled).toBe('true');

    await selectStage('retro');
    expect($('[aria-label="Retro provider"]')).toBeNull();
    expect($('[aria-label="Retro model"]')).toBeNull();
    expect($('[aria-label="Retro effort"]')).toBeNull();

    const retro = () => $<HTMLButtonElement>('[role="switch"][aria-label="Retro"]')!;

    expect(retro().getAttribute('aria-checked')).toBe('true');
    await settle(() => retro().click());
    expect(stageNode('retro').dataset.enabled).toBe('false');
    expect(text(stageNode('retro'))).toContain('Off');

    await save();
    expect(state.settings.retro).toBe(false);
    expect(retro().getAttribute('aria-checked')).toBe('false');
});

test('manages reviewers in Review stage, reflects modes and custom reviewers in the diagram, and persists model overrides', async () => {
    await open();
    await selectStage('review');

    const reviewChips = () =>
        $$<HTMLElement>('.factory-stage-node[data-stage="review"] .factory-reviewer-chip').map((chip) => ({
            text: text(chip),
            mode: chip.dataset.mode,
            custom: chip.dataset.custom,
        }));

    expect(reviewChips()[0]).toEqual({ text: 'Code', mode: 'always', custom: undefined });

    await settle(() => button('Add reviewer').click());
    expect(document.activeElement).toBe(input('Reviewer name'));
    await enter(input('Reviewer name'), 'Docs');
    await enter($<HTMLTextAreaElement>('textarea')!, 'Check examples');
    await pick('Docs review mode', 'On trigger');
    await enter(input('Rule 1 pattern'), 'docs/**');

    expect(reviewChips().at(-1)).toEqual({ text: 'Docs · trigger', mode: 'on-trigger', custom: 'true' });

    await save();

    const id = state.settings.reviewers.at(-1)!.id;

    expect(state.settings.reviewers.at(-1)).toMatchObject({
        name: 'Docs',
        mode: { kind: 'on-trigger', trigger: { any: [{ target: 'path-glob', pattern: 'docs/**' }] } },
    });

    await pick('Docs review mode', 'Never');
    expect(reviewChips().at(-1)).toEqual({ text: 'Docs · off', mode: 'never', custom: 'true' });
    await save();

    await settle(() => button('General').click());
    await settle(() => button('Reviewers and models').click());
    await selectStage('review');

    await settle(() => button('Edit').click());
    await pick('Docs review mode', 'On trigger');
    expect(input('Rule 1 pattern').value).toBe('docs/**');
    await enter(input('Reviewer name'), 'Documentation');
    await enter($<HTMLTextAreaElement>('textarea')!, 'Check examples and links');
    await pick('Documentation reviewer provider', 'Antigravity');
    await pick('Documentation reviewer effort', 'Medium');
    expect(text(stageNode('review'))).toContain('1 custom');
    await save();

    expect(state.settings.reviewers.at(-1)!.id).toBe(id);
    expect(state.settings.reviewers.at(-1)!.revisions).toHaveLength(2);
    expect(state.settings.roles[`reviewer:${id}`]).toEqual({
        model: { instanceId: 'antigravity', model: 'gemini-4-neon' },
        effort: 'medium',
    });

    await settle(() => $<HTMLButtonElement>('[aria-label="Duplicate Code"]')!.click());
    expect(state.settings.reviewers).toHaveLength(5);
    expect(reviewChips().some((chip) => chip.text.includes('Code (copy)') && chip.custom === 'true')).toBe(true);
    await save();
    expect(state.settings.reviewers).toHaveLength(6);

    await settle(() =>
        $$<HTMLButtonElement>('button')
            .find((entry) => text(entry) === 'Delete')!
            .click(),
    );
    await save();
    expect(state.settings.reviewers).toHaveLength(5);
    expect(state.settings.roles[`reviewer:${id}`]).toBeUndefined();
    expect(text(stageNode('review'))).not.toContain('custom');
});

test('configures stages and sub-role drill-downs, resets incompatible effort on model switch, and keeps failed drafts on conflict', async () => {
    await open();

    // Shaping stage with Codex Extra high, then switch to Model B (no Extra high) -> resets effort to inherit.
    await pick('Shaping provider', 'Codex');
    await pick('Shaping effort', 'Extra high');
    expect(text(stageNode('shaping'))).toContain('Codex · Model A · Extra high');

    await pick('Shaping model', 'Model B');
    expect(text($('[aria-label="Shaping effort"]')!)).toBe('Project default in T3');
    expect(text(stageNode('shaping'))).toContain('Codex · Model B');
    expect(text(stageNode('shaping'))).not.toContain('Extra high');

    // Shaping sub-role drill-down with Antigravity / Gemini thought_level.
    await openSubroles();
    await pick('Doubt provider', 'Antigravity');
    await pick('Doubt effort', 'Medium');

    // Building stage + CI fixer sub-role + conflict recovery.
    await selectStage('building');
    await pick('Building provider', 'Codex');
    await pick('Building effort', 'High');
    await openSubroles();
    await pick('CI fixer effort', 'High');

    failSave = true;
    await save();
    expect(text(document.body)).toContain('Settings changed in another window.');
    expect(text($('[aria-label="Building model"]')!)).toContain('Model A');

    failSave = false;
    await save();
    expect(state.settings.stages.shaping).toEqual({
        model: { instanceId: 'codex', model: 'model-b' },
    });
    expect(state.settings.roles.doubt).toEqual({
        model: { instanceId: 'antigravity', model: 'gemini-4-neon' },
        effort: 'medium',
    });
    expect(state.settings.stages.building).toEqual({
        model: { instanceId: 'codex', model: 'model-a' },
        effort: 'high',
    });
    expect(state.settings.roles['ci-fixer']).toEqual({ effort: 'high' });

    // Planning inherits from Building and allows Antigravity thought_level override; reload round-trips cleanly.
    await selectStage('planning');
    await pick('Planning provider', 'Antigravity');
    await pick('Planning effort', 'Medium');
    await save();

    await settle(() => button('General').click());
    await settle(() => button('Reviewers and models').click());
    expect(text(stageNode('planning'))).toContain('Antigravity · Gemini 4 Neon · Medium');
    await selectStage('planning');
    expect(text($('[aria-label="Planning provider"]')!)).toBe('Antigravity');
    expect(text($('[aria-label="Planning model"]')!)).toBe('Gemini 4 Neon');
    expect(text($('[aria-label="Planning effort"]')!)).toBe('Medium');

    // Clearing sub-role override back to inherit removes it cleanly.
    await selectStage('building');
    await pick('CI fixer effort', 'Same as Building');
    await save();
    expect(state.settings.roles['ci-fixer']).toBeUndefined();
});

test('resets sub-role disclosure open state when switching stages', async () => {
    await open();

    const subroles = () => $<HTMLDetailsElement>('.factory-stage-panel details')!;

    expect(subroles().open).toBe(false);
    await openSubroles();
    expect(subroles().open).toBe(true);

    // Switching to another stage with zero overrides closes the disclosure.
    await selectStage('building');
    expect(subroles().open).toBe(false);

    // Setting an override on Shaping opens it automatically when switching back.
    await selectStage('shaping');
    await openSubroles();
    await pick('Doubt effort', 'High');
    await selectStage('planning');
    expect(subroles().open).toBe(false);
    await selectStage('shaping');
    expect(subroles().open).toBe(true);
});
