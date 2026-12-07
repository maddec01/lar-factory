import { expect, it } from 'vite-plus/test';

import { REASONING_EFFORT_OPTION_IDS } from './execution-target.ts';
import { resolveFactorySettings } from './factory-settings-resolve.ts';
import {
    STAGE_ROLES,
    STAGE_THREAD_KINDS,
    defaultFactorySettings,
    roleStage,
    threadKindStage,
} from './factory-settings.ts';

it('resolves the supporting shaping and build roles independently', () => {
    const settings = defaultFactorySettings();

    settings.threadKinds.build = { effort: 'high' };
    for (const role of ['explore', 'diagnose', 'research', 'prototype', 'checks', 'domain-docs', 'fixer'] as const) {
        settings.roles[role] = { effort: 'low' };
        expect(resolveFactorySettings(settings, 'build', role).effort).toBe('low');
        delete settings.roles[role];
        expect(resolveFactorySettings(settings, 'build', role).effort).toBe('high');
    }
});

it('resolves the five-stage inheritance hierarchy, including approver and newly added reviewers', () => {
    const projectDefault = {
        instanceId: 'antigravity',
        model: 'gemini-4-neon',
        options: [
            { id: 'thought_level', value: 'high' },
            { id: 'fast', value: true },
        ],
    };
    const shapingModel = { instanceId: 'claudeAgent', model: 'shaping-model' };
    const buildModel = { instanceId: 'codex', model: 'build-model' };
    const reviewModel = { instanceId: 'antigravity', model: 'review-model' };
    const settings = defaultFactorySettings();

    settings.reviewers.push({
        id: 'docs',
        name: 'Docs',
        mode: { kind: 'always' },
        instructions: { kind: 'revision', revision: 1 },
        revisions: [{ revision: 1, text: 'Check docs.' }],
    });

    // Without stage overrides, every stage inherits Project default in T3 (including thought_level).
    for (const kind of STAGE_THREAD_KINDS.shaping) {
        expect(threadKindStage(kind)).toBe('shaping');
        expect(resolveFactorySettings(settings, kind, undefined, { projectDefault })).toMatchObject({
            model: { instanceId: 'antigravity', model: 'gemini-4-neon' },
            effort: 'high',
            options: [{ id: 'fast', value: true }],
        });
    }
    expect(resolveFactorySettings(settings, 'build', 'reviewer:docs', { projectDefault })).toMatchObject({
        model: { instanceId: 'antigravity', model: 'gemini-4-neon' },
        effort: 'high',
        options: [{ id: 'fast', value: true }],
    });

    // Shaping and Building override Project default; Planning and Review inherit from Building.
    settings.stages.shaping = { model: shapingModel, effort: 'low' };
    settings.stages.building = { model: buildModel, effort: 'medium' };

    for (const kind of STAGE_THREAD_KINDS.shaping) {
        expect(resolveFactorySettings(settings, kind, undefined, { projectDefault })).toMatchObject({
            model: shapingModel,
            effort: 'low',
        });
    }
    for (const role of STAGE_ROLES.shaping) {
        expect(roleStage(role)).toBe('shaping');
        expect(resolveFactorySettings(settings, 'shaping', role, { projectDefault })).toMatchObject({
            model: shapingModel,
            effort: 'low',
        });
    }
    for (const role of [...STAGE_ROLES.building, 'planner', 'approver', 'reviewer:code', 'reviewer:docs'] as const) {
        expect(resolveFactorySettings(settings, 'build', role, { projectDefault })).toMatchObject({
            model: buildModel,
            effort: 'medium',
        });
    }

    // Planning and Review stage overrides apply on top of Building; sub-roles override their stage.
    settings.stages.planning = { effort: 'high' };
    settings.stages.review = { model: reviewModel, effort: 'low' };
    settings.roles.approver = { effort: 'high' };

    expect(resolveFactorySettings(settings, 'build', 'planner', { projectDefault })).toMatchObject({
        model: buildModel,
        effort: 'high',
    });
    expect(resolveFactorySettings(settings, 'build', 'reviewer:docs', { projectDefault })).toMatchObject({
        model: reviewModel,
        effort: 'low',
    });
    expect(resolveFactorySettings(settings, 'build', 'approver', { projectDefault })).toMatchObject({
        model: reviewModel,
        effort: 'high',
    });

    // Explicit thread selection passed at launch is preserved for the thread and its Building sub-roles.
    const threadSelection = {
        instanceId: 'antigravity',
        model: 'manual-model',
        options: [{ id: 'thought_level', value: 'medium' }],
    };

    expect(resolveFactorySettings(settings, 'build', undefined, { projectDefault, threadSelection })).toMatchObject({
        model: { instanceId: 'antigravity', model: 'manual-model' },
        effort: 'medium',
        options: [],
    });
    expect(resolveFactorySettings(settings, 'build', 'implementer', { projectDefault, threadSelection })).toMatchObject(
        {
            model: { instanceId: 'antigravity', model: 'manual-model' },
            effort: 'medium',
            options: [],
        },
    );
    expect(resolveFactorySettings(settings, 'build', 'planner', { projectDefault, threadSelection })).toMatchObject({
        model: { instanceId: 'antigravity', model: 'manual-model' },
        effort: 'high',
        options: [],
    });
});

it('extracts and strips every REASONING_EFFORT_OPTION_IDS key from selections', () => {
    const settings = defaultFactorySettings();

    for (const id of REASONING_EFFORT_OPTION_IDS) {
        const resolved = resolveFactorySettings(settings, 'build', 'implementer', {
            projectDefault: {
                instanceId: 'provider',
                model: 'model',
                options: [
                    { id, value: 'medium' },
                    { id: 'fastMode', value: true },
                ],
            },
        });

        expect(resolved.effort).toBe('medium');
        expect(resolved.options).toEqual([{ id: 'fastMode', value: true }]);
    }
});
