import { describe, expect, it } from 'vite-plus/test';

import {
    executionMismatch,
    executionSettingsOf,
    executionTarget,
    REASONING_EFFORT_OPTION_IDS,
    type ExecutionModel,
} from './execution-target.ts';
import { resolveFactorySettings } from './factory-settings-resolve.ts';
import { defaultFactorySettings } from './factory-settings.ts';
import { t3DefaultDetail } from './presentation.ts';

const models: ExecutionModel[] = [
    {
        instanceId: 'claude-work',
        model: 'opus',
        options: [
            { id: 'effort', values: ['low', 'high'] },
            { id: 'fastMode', values: [true, false] },
        ],
    },
    { instanceId: 'codex-work', model: 'sol', options: [{ id: 'reasoningEffort', values: ['medium', 'high'] }] },
];

describe('exact execution targets', () => {
    it('maps effort onto the model option that carries it across all T3 reasoning effort option IDs', () => {
        expect(REASONING_EFFORT_OPTION_IDS).toEqual([
            'reasoningEffort',
            'effort',
            'reasoning',
            'variant',
            'reasoning_effort',
            'thinking_level',
            'thought_level',
        ]);

        for (const id of REASONING_EFFORT_OPTION_IDS) {
            const capability: ExecutionModel = {
                instanceId: `inst-${id}`,
                model: 'model-a',
                options: [
                    { id, values: ['low', 'medium', 'high'] },
                    { id: 'fastMode', values: [true, false] },
                ],
            };
            const request = {
                model: { instanceId: capability.instanceId, model: 'model-a' },
                effort: 'medium',
                options: [],
            };
            const selection = executionTarget(request, [capability]);

            expect(selection).toEqual({ ...request.model, options: [{ id, value: 'medium' }] });
            expect(executionSettingsOf(selection)).toEqual(request);
            expect(executionMismatch(request, executionSettingsOf(selection))).toBeNull();
            expect(
                t3DefaultDetail(
                    {
                        modelChoices: [
                            {
                                instanceId: capability.instanceId,
                                name: 'Provider',
                                models: [{ slug: 'model-a', label: 'Model A' }],
                            },
                        ],
                    },
                    selection,
                ),
            ).toBe('Provider Model A, medium');
            expect(
                resolveFactorySettings(defaultFactorySettings(), 'build', undefined, { projectDefault: selection }),
            ).toMatchObject({
                model: request.model,
                effort: 'medium',
                options: [],
            });
        }
    });

    it('holds unavailable models, providers, efforts and other options without changing the request', () => {
        const request = { model: { instanceId: 'codex-work', model: 'sol' }, effort: 'high', options: [] };

        expect(() => executionTarget(request, [])).toThrow(/codex-work\/sol.*unavailable/);
        expect(() => executionTarget(request, [{ ...models[1]!, problem: 'Provider is disabled.' }])).toThrow(
            /disabled/,
        );
        expect(() => executionTarget({ ...request, effort: 'ultra' }, models)).toThrow(/reasoningEffort=ultra/);
        expect(() => executionTarget({ ...request, options: [{ id: 'fastMode', value: true }] }, models)).toThrow(
            /fastMode=true/,
        );
        expect(() => executionTarget({ ...request, model: null }, models)).toThrow(/no resolved/);
        expect(request.options).toEqual([]);
    });
});
