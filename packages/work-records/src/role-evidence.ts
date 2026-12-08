import { isRecord, type ModelSelectionOption } from '@lar-factory/shared';
import {
    executionSettingsOf,
    REASONING_EFFORT_OPTION_IDS,
    reasoningEffortOption,
} from '@lar-factory/shared/execution-target';
import type { ExecutionModel } from '@lar-factory/shared/execution-target';
import type { ExecutionSettings, RoleRun, RoleRunFinish } from '@lar-factory/shared/run-settings';

import { executionSettings, runText } from './run-settings-input.ts';

const EFFORT_OPTIONS = new Set(REASONING_EFFORT_OPTION_IDS);

/** Accept the structured tool payload or its MCP structuredContent envelope, never agent-authored selections. */
function payload(input: unknown): Record<string, unknown> {
    if (isRecord(input) && isRecord(input.structuredContent)) input = input.structuredContent;

    if (!isRecord(input)) throw new Error('Expected T3 JSON object.');

    return input;
}

/** Keep unavailable instances in the list with a problem; never infer model families from their names. */
export function roleCapabilities(input: unknown): ExecutionModel[] {
    const value = payload(input);

    if (!Array.isArray(value.providers)) throw new Error('T3 capabilities must include providers.');

    return value.providers.flatMap((provider) => {
        if (!isRecord(provider) || !Array.isArray(provider.models)) throw new Error('Invalid T3 provider.');

        return provider.models.map((model): ExecutionModel => {
            if (!isRecord(model)) throw new Error('Invalid T3 model.');

            const options = model.options ?? [];

            if (!Array.isArray(options)) throw new Error('Invalid T3 capability options.');

            return {
                instanceId: runText(provider.providerInstanceId),
                model: runText(model.id),
                ...(provider.canRunChildTask !== true && { problem: 'T3 provider cannot run child tasks.' }),
                options: options.map((option) => {
                    if (
                        !isRecord(option) ||
                        !Array.isArray(option.values) ||
                        option.values.some((entry) => typeof entry !== 'string' && typeof entry !== 'boolean')
                    )
                        throw new Error('Invalid T3 capability option.');

                    const values = option.values as (string | boolean)[];
                    let fallback: string | boolean | undefined;

                    if (option.default !== undefined && option.default !== null) {
                        if (
                            (typeof option.default !== 'string' && typeof option.default !== 'boolean') ||
                            !values.includes(option.default)
                        )
                            throw new Error('Invalid T3 capability option default.');

                        fallback = option.default;
                    } else if (
                        values.every((entry) => typeof entry === 'boolean') &&
                        values.includes(true) &&
                        values.includes(false)
                    ) {
                        fallback = false;
                    }

                    return {
                        id: runText(option.id),
                        values,
                        ...(fallback !== undefined && { default: fallback }),
                    };
                }),
            };
        });
    });
}

function expectedOptionsOf(attempt: RoleRun) {
    const requested = attempt.requested;
    const defaults = new Map((attempt.optionDefaults ?? []).map((option) => [option.id, option.value]));
    const requestedOptions =
        attempt.launchOptions !== undefined
            ? new Map(attempt.launchOptions.map((option) => [option.id, option.value]))
            : new Map(
                  requested.options
                      .filter((option) => !EFFORT_OPTIONS.has(option.id))
                      .map((option) => [option.id, option.value]),
              );
    const expected = new Map<string, string | boolean>(defaults);

    if (attempt.launchOptions === undefined && requested.effort !== null) {
        for (const id of EFFORT_OPTIONS) expected.delete(id);
    }

    for (const [id, value] of requestedOptions) expected.set(id, value);

    return { defaults, requestedOptions, expected };
}

function matchingSuffixOptions(
    attempt: RoleRun,
    expected: ReadonlyMap<string, string | boolean>,
    actualModel: string,
): Set<string> | null {
    const requestedModel = attempt.requested.model!.model;

    if (actualModel === requestedModel) return null;

    const suffixOptions = new Set<string>();

    for (const [id, value] of expected) {
        if (typeof value === 'string' && actualModel === `${requestedModel}-${value}`) suffixOptions.add(id);
    }

    if (
        attempt.launchOptions === undefined &&
        attempt.requested.effort !== null &&
        actualModel === `${requestedModel}-${attempt.requested.effort}`
    ) {
        for (const id of EFFORT_OPTIONS) suffixOptions.add(id);
    }

    return suffixOptions;
}

/** Accept only the requested value or saved default for each option, in reported options or as a model suffix. */
function roleFinishMismatch(
    attempt: RoleRun,
    actual: ExecutionSettings,
    actualOptions: ModelSelectionOption[],
): string | null {
    const requested = attempt.requested;
    const mismatch = () =>
        `T3 execution mismatch: requested ${JSON.stringify(requested)}; reported ${JSON.stringify(actual)}. Hold this run; do not substitute a model or option.`;

    if (!requested.model || !actual.model || requested.model.instanceId !== actual.model.instanceId) return mismatch();

    const { requestedOptions, expected } = expectedOptionsOf(attempt);

    const reported = new Map(actualOptions.map((option) => [option.id, option.value]));

    for (const [id, value] of reported) {
        if (attempt.launchOptions === undefined && EFFORT_OPTIONS.has(id) && requested.effort !== null) {
            if (value !== requested.effort) return mismatch();

            continue;
        }

        if (!expected.has(id) || expected.get(id) !== value) return mismatch();
    }

    const suffixOptions = matchingSuffixOptions(attempt, expected, actual.model.model);

    if (suffixOptions && suffixOptions.size === 0) return mismatch();

    const missingRequested: string[] = [];

    for (const [id] of requestedOptions) {
        if (!reported.has(id)) missingRequested.push(id);
    }

    if (attempt.launchOptions === undefined && requested.effort !== null && actual.effort === null)
        missingRequested.push('effort');

    if (missingRequested.length > 0) {
        if (!suffixOptions || missingRequested.length > 1 || !suffixOptions.has(missingRequested[0]!))
            return mismatch();
    }

    return null;
}

function optionMap(options: readonly ModelSelectionOption[]): Map<string, string | boolean> {
    return new Map(
        options.filter((option) => !EFFORT_OPTIONS.has(option.id)).map((option) => [option.id, option.value]),
    );
}

function effectiveExecutionSettings(attempt: RoleRun, actual: ExecutionSettings) {
    const options = optionMap(actual.options);
    let model = actual.model ? { ...actual.model } : null;
    let effort = actual.effort;
    const requested = attempt.requested;

    if (!model || !requested.model || model.instanceId !== requested.model.instanceId)
        return { model, effort, options };

    const { defaults, expected } = expectedOptionsOf(attempt);
    const requestedModel = requested.model.model;

    const suffixIds = matchingSuffixOptions(attempt, expected, model.model);

    if (suffixIds) {
        if (suffixIds.size === 0) return { model, effort, options };

        const suffixValue = model.model.slice(requestedModel.length + 1);

        model = { instanceId: model.instanceId, model: requestedModel };

        if (effort === null && [...suffixIds].some((id) => EFFORT_OPTIONS.has(id))) effort = suffixValue;

        for (const id of suffixIds) {
            if (!EFFORT_OPTIONS.has(id) && !options.has(id)) options.set(id, expected.get(id)!);
        }
    }

    for (const [id, value] of defaults) {
        if (!EFFORT_OPTIONS.has(id) && !options.has(id)) options.set(id, value);
    }

    const requestedEffort =
        attempt.launchOptions !== undefined
            ? (reasoningEffortOption(attempt.launchOptions)?.value ?? null)
            : requested.effort;

    if (effort === null && requestedEffort === null) {
        const defaultEffort = reasoningEffortOption(attempt.optionDefaults)?.value;

        if (typeof defaultEffort === 'string') effort = defaultEffort;
    }

    return { model, effort, options };
}

/** True when two terminal T3 reports describe the same execution for an already-ended attempt. */
export function sameRoleReport(
    attempt: RoleRun,
    existing: RoleRun['report'],
    incoming: RoleRunFinish['report'],
): boolean {
    if (existing === null || incoming === null) return existing === incoming;

    if (existing.source !== incoming.source || existing.reference !== incoming.reference) return false;

    const left = effectiveExecutionSettings(attempt, existing.actual);
    const right = effectiveExecutionSettings(attempt, incoming.actual);

    return (
        (left.model === null) === (right.model === null) &&
        left.model?.instanceId === right.model?.instanceId &&
        left.model?.model === right.model?.model &&
        left.effort === right.effort &&
        left.options.size === right.options.size &&
        [...left.options].every(([id, value]) => right.options.get(id) === value)
    );
}

/** Missing or malformed evidence stays unknown and holds; only T3's terminal result can complete an attempt. */
export function roleFinish(attempt: RoleRun, input: unknown): RoleRunFinish {
    let report: RoleRunFinish['report'] = null;
    let failure: string | null;
    let detail: string | undefined;

    try {
        const value = payload(input);
        const model = value.executedModel ?? value.model;

        detail = typeof value.summary === 'string' ? value.summary : undefined;

        if (!Array.isArray(value.options)) throw new Error('T3 did not report execution options.');

        const effort = value.options.find((option) => isRecord(option) && EFFORT_OPTIONS.has(String(option.id)));
        const actual = executionSettings({
            model: { instanceId: value.providerInstanceId, model },
            effort: isRecord(effort) ? effort.value : null,
            options: value.options.map((option) => {
                if (!isRecord(option)) throw new Error('Invalid T3 execution option.');

                return { id: option.id, value: option.value };
            }),
        });

        if (actual.options.filter((option) => EFFORT_OPTIONS.has(option.id)).length > 1)
            throw new Error('T3 reported conflicting effort options.');

        report = {
            source: 't3',
            reference: runText(value.taskId),
            actual: executionSettingsOf({ ...actual.model!, options: actual.options }),
        };
        failure = roleFinishMismatch(attempt, report.actual, actual.options);

        if (!failure && (value.status !== 'completed' || value.hasPendingChildRuns !== false))
            failure = `T3 task ${report.reference} is not finished successfully (${String(value.status)}, pending children: ${String(value.hasPendingChildRuns)}).${detail ? ` ${detail}` : ''}`;
    } catch (error) {
        failure = `Cannot verify T3 execution: ${(error as Error).message}${detail ? ` ${detail}` : ''}`;
    }

    return {
        executionId: attempt.executionId,
        ...(detail?.trim() && { summary: detail.slice(0, 10000) }),
        report,
        result: failure ? 'failed' : 'completed',
        ...(failure && { failure }),
    };
}
