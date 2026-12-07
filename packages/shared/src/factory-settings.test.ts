import { describe, expect, it } from 'vite-plus/test';

import { parseFactorySettings } from './factory-settings-parse.ts';
import { resolveFactorySettings, reviewerInstructions } from './factory-settings-resolve.ts';
import { duplicateReviewer, reviseReviewerInstructions } from './factory-settings-reviewers.ts';
import { defaultFactorySettings, FACTORY_ROLES, THREAD_KINDS } from './factory-settings.ts';

const projectDefault = {
    instanceId: 'codex',
    model: 'project-model',
    options: [
        { id: 'reasoningEffort', value: 'high' },
        { id: 'fast', value: true },
    ],
};
const other = { instanceId: 'claudeAgent', model: 'another-model' };

it('migrates missing settings to the exact former modes and references, with every role inheriting its thread', () => {
    const defaults = parseFactorySettings(undefined);

    expect(defaults.reviewers.map(({ id, mode }) => [id, mode.kind])).toEqual([
        ['code', 'always'],
        ['security', 'on-trigger'],
        ['ui', 'on-trigger'],
        ['performance', 'on-trigger'],
    ]);
    for (const reviewer of defaults.reviewers)
        expect(reviewerInstructions(reviewer)).toEqual({ path: `skills/lar-build/agents/reviewer-${reviewer.id}.md` });
    for (const kind of THREAD_KINDS) {
        for (const role of [...FACTORY_ROLES, ...defaults.reviewers.map((entry) => `reviewer:${entry.id}` as const)]) {
            expect(resolveFactorySettings(defaults, kind, role, { projectDefault })).toMatchObject({
                model: { instanceId: 'codex', model: 'project-model' },
                effort: 'high',
                options: [{ id: 'fast', value: true }],
            });
        }
    }
    expect(resolveFactorySettings(undefined, 'build')).toMatchObject({ model: null, effort: null });
});

it('resolves kind and role overrides independently and inherits a manually selected owning thread', () => {
    const settings = defaultFactorySettings();

    settings.threadKinds.build = { model: other, effort: 'medium' };
    settings.roles.planner = { effort: 'low' };
    expect(resolveFactorySettings(settings, 'build', 'planner', { projectDefault })).toMatchObject({
        model: other,
        effort: 'low',
        options: [],
    });
    // Store only model identity, never provider options, in overrides.
    settings.roles.implementer = { model: { instanceId: projectDefault.instanceId, model: projectDefault.model } };
    expect(resolveFactorySettings(settings, 'build', 'implementer', { projectDefault })).toMatchObject({
        model: { instanceId: 'codex', model: 'project-model' },
        effort: 'medium',
        options: [{ id: 'fast', value: true }],
    });
    expect(resolveFactorySettings(settings, 'shaping', 'approver', { projectDefault })).toMatchObject({
        effort: 'high',
    });
    expect(
        resolveFactorySettings(settings, 'build', 'approver', {
            projectDefault,
            threadSelection: { ...other, options: [{ id: 'effort', value: 'max' }] },
        }),
    ).toMatchObject({ model: other, effort: 'max' });
});

it('duplicates packaged instructions and trigger, and only edits the custom copy', () => {
    const original = defaultFactorySettings();
    const first = duplicateReviewer(original, 'security', 'security-copy', 'Packaged security text.');
    const second = reviseReviewerInstructions(first, 'security-copy', 'Check the contract and errors.');
    const copy = second.reviewers.find((entry) => entry.id === 'security-copy')!;

    expect(original.reviewers).toHaveLength(4);
    expect(copy.name).toBe('Security (copy)');
    expect(copy.mode).toEqual(original.reviewers[1]!.mode);
    expect(copy.revisions).toEqual([
        { revision: 1, text: 'Packaged security text.' },
        { revision: 2, text: 'Check the contract and errors.' },
    ]);
    expect(reviewerInstructions(copy)).toEqual({ revision: 2, text: 'Check the contract and errors.' });
    expect(() => reviseReviewerInstructions(first, 'security', 'text')).toThrow('Duplicate');
    expect(() => reviseReviewerInstructions(first, 'missing', 'text')).toThrow('known reviewer');
    expect(() => duplicateReviewer(first, 'security', 'security-copy', 'text')).toThrow('new ID');
    expect(second.reviewers[1]).not.toHaveProperty('revisions');
    original.reviewers[1]!.mode = { kind: 'never' };

    const disabled = duplicateReviewer(original, 'security', 'disabled-copy', 'Security text').reviewers.at(-1)!;

    expect(disabled.mode).toEqual({ kind: 'never' });
    expect(disabled.trigger).toEqual({ version: 1, kind: 'policy', policy: 'security' });
});

describe('invalid settings are refused instead of silently changing the selected policy', () => {
    it.each([null, { version: 3 }])('refuses %j', (value) =>
        expect(() => parseFactorySettings(value)).toThrow('Invalid factory settings'),
    );
    it('refuses malformed, duplicate and unsafe reviewer definitions and unknown resolution inputs', () => {
        const defaults = defaultFactorySettings();
        const base = defaults.reviewers[0]!;

        for (const change of [
            { id: '../code' },
            { instructions: { kind: 'builtin', reviewer: 'security' } },
            { instructions: { kind: 'revision', revision: 2 } },
            { mode: { kind: 'on-trigger' } },
            { mode: { kind: 'on-trigger', trigger: { version: 2, kind: 'policy', policy: 'ui' } } },
            { revisions: [{ revision: 2, text: 'gap' }] },
        ]) {
            expect(() => parseFactorySettings({ ...defaults, reviewers: [{ ...base, ...change }] })).toThrow(
                'Invalid factory settings',
            );
        }
        expect(() => parseFactorySettings({ ...defaults, reviewers: [base, base] })).toThrow(
            'Invalid factory settings',
        );
        expect(() => resolveFactorySettings(defaults, 'gate' as never)).toThrow('Unknown thread kind');
        expect(() => resolveFactorySettings(defaults, 'build', 'unknown' as never)).toThrow('Unknown factory role');
    });
});

it('reads saved settings without Retro as on, keeps it off once saved, and rejects a non-switch value', () => {
    const { retro: _, ...saved } = defaultFactorySettings();

    expect(parseFactorySettings(saved).retro).toBe(true);
    expect(parseFactorySettings({ ...saved, retro: false }).retro).toBe(false);
    expect(() => parseFactorySettings({ ...saved, retro: 'off' })).toThrow('Invalid factory settings');
});

it('loads legacy settings without stages while keeping threadKinds and roles, and refuses retro model overrides', () => {
    const { stages: _, ...legacy } = defaultFactorySettings();

    legacy.threadKinds.build = { model: other, effort: 'medium' };
    legacy.roles.planner = { effort: 'low' };
    legacy.retro = false;

    const parsed = parseFactorySettings(legacy);

    expect(parsed.stages).toEqual({});
    expect(parsed.threadKinds.build).toEqual({ model: other, effort: 'medium' });
    expect(parsed.roles.planner).toEqual({ effort: 'low' });
    expect(parsed.retro).toBe(false);
    expect(() => parseFactorySettings({ ...parsed, stages: { retro: { effort: 'low' } } })).toThrow(
        'Invalid factory settings',
    );
});
