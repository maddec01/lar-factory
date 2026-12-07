import { isRecord, type ModelSelectionOption } from '@lar-factory/shared';
import { executionSettingsOf, REASONING_EFFORT_OPTION_IDS } from '@lar-factory/shared/execution-target';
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

    const reported = new Map(actualOptions.map((option) => [option.id, option.value]));

    for (const [id, value] of reported) {
        if (attempt.launchOptions === undefined && EFFORT_OPTIONS.has(id) && requested.effort !== null) {
            if (value !== requested.effort) return mismatch();

            continue;
        }

        if (!expected.has(id) || expected.get(id) !== value) return mismatch();
    }

    const requestedModel = requested.model.model;
    const actualModel = actual.model.model;
    let suffixOptions: Set<string> | null = null;

    if (actualModel !== requestedModel) {
        suffixOptions = new Set<string>();

        for (const [id, value] of expected) {
            if (typeof value === 'string' && actualModel === `${requestedModel}-${value}`) suffixOptions.add(id);
        }

        if (
            attempt.launchOptions === undefined &&
            requested.effort !== null &&
            actualModel === `${requestedModel}-${requested.effort}`
        ) {
            for (const id of EFFORT_OPTIONS) suffixOptions.add(id);
        }

        if (suffixOptions.size === 0) return mismatch();
    }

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
