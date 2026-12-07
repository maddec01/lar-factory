import {
    BUILTIN_REVIEWERS,
    STAGE_ROLES,
    STAGE_THREAD_KINDS,
    reviseReviewerInstructions,
    type BuiltinReviewer,
    type ExecutionOverride,
    type ExecutionStage,
    type FactoryModelGroup,
    type FactorySettings,
    type ReviewerDefinition,
} from '@lar-factory/shared/factory-settings';

type ModelChoice = NonNullable<ExecutionOverride['model']>;
type ModelOption = FactoryModelGroup['models'][number];

export const builtinReviewer = (id: string): id is BuiltinReviewer =>
    BUILTIN_REVIEWERS.some((builtin) => builtin === id);

export function instructionText(reviewer: ReviewerDefinition, defaults: Record<BuiltinReviewer, string>): string {
    return reviewer.instructions.kind === 'builtin'
        ? defaults[reviewer.instructions.reviewer]
        : (reviewer.revisions!.find(
              (entry) =>
                  entry.revision === (reviewer.instructions.kind === 'revision' ? reviewer.instructions.revision : 0),
          )?.text ?? '');
}

const hasOverride = (value: ExecutionOverride | undefined): boolean => Boolean(value?.model || value?.effort);

export function withOverride<K extends string>(
    map: Partial<Record<K, ExecutionOverride>>,
    key: K,
    value: ExecutionOverride,
): Partial<Record<K, ExecutionOverride>> {
    if (!hasOverride(value)) {
        const { [key]: _removed, ...rest } = map;

        return rest as Partial<Record<K, ExecutionOverride>>;
    }

    return { ...map, [key]: value };
}

export function overrideCount(
    draft: FactorySettings,
    stage: ExecutionStage,
    { includeReviewers = true }: { includeReviewers?: boolean } = {},
): number {
    const threadCount = STAGE_THREAD_KINDS[stage].filter((kind) => hasOverride(draft.threadKinds[kind])).length;
    const roleCount = STAGE_ROLES[stage].filter((role) => hasOverride(draft.roles[role])).length;
    const reviewerCount =
        includeReviewers && stage === 'review'
            ? draft.reviewers.filter((reviewer) => hasOverride(draft.roles[`reviewer:${reviewer.id}`])).length
            : 0;

    return threadCount + roleCount + reviewerCount;
}

function findModel(
    groups: readonly FactoryModelGroup[],
    choice: ModelChoice | undefined,
): { group: FactoryModelGroup; model: ModelOption } | undefined {
    if (!choice) return undefined;

    const group = groups.find((entry) => entry.instanceId === choice.instanceId);
    const model = group?.models.find((entry) => entry.slug === choice.model);

    return group && model ? { group, model } : undefined;
}

export function availableEfforts(
    groups: readonly FactoryModelGroup[],
    effectiveModel: ModelChoice | undefined,
): { value: string; label: string }[] {
    if (effectiveModel) return findModel(groups, effectiveModel)?.model.efforts ?? [];

    // Without a concrete model the eventual thread/project varies; offer only values T3 advertises somewhere.
    return [
        ...new Map(
            groups
                .flatMap((group) => group.models.flatMap((model) => model.efforts ?? []))
                .map((entry) => [entry.value, entry]),
        ).values(),
    ];
}

export function nextOverrideForModel(
    current: ExecutionOverride,
    nextModel: ModelChoice | undefined,
    groups: readonly FactoryModelGroup[],
    inheritedModel?: ModelChoice,
): ExecutionOverride {
    const next: ExecutionOverride = nextModel ? { model: nextModel } : {};

    if (current.effort) {
        const efforts = availableEfforts(groups, nextModel ?? inheritedModel);

        if (efforts.some((entry) => entry.value === current.effort)) next.effort = current.effort;
    }

    return next;
}

export function describeExecution(
    override: ExecutionOverride | undefined,
    inheritedLabel: string,
    groups: readonly FactoryModelGroup[],
    inheritedModel?: ModelChoice,
): string {
    const effective = override?.model ?? inheritedModel;
    const effortLabel = override?.effort
        ? (availableEfforts(groups, effective).find((entry) => entry.value === override.effort)?.label ??
          override.effort)
        : undefined;

    if (override?.model) {
        const found = findModel(groups, override.model);
        const modelLabel = found
            ? `${found.group.name} · ${found.model.label}`
            : `${override.model.instanceId} · ${override.model.model}`;

        return effortLabel ? `${modelLabel} · ${effortLabel}` : modelLabel;
    }

    return effortLabel ? `${inheritedLabel} · ${effortLabel}` : inheritedLabel;
}

/** A text draft becomes exactly one revision on Save, never a revision for each keystroke. */
export function prepareFactoryDraft(settings: FactorySettings, texts: Record<string, string>): FactorySettings {
    for (const reviewer of settings.reviewers) {
        if (!reviewer.name.trim()) throw new Error('Enter a name for every reviewer.');

        const text = texts[reviewer.id];

        if (builtinReviewer(reviewer.id) && text !== undefined)
            throw new Error('Duplicate a packaged reviewer before editing it.');

        if (text !== undefined && !text.trim()) throw new Error(`Enter instructions for ${reviewer.name}.`);

        if (
            reviewer.mode.kind === 'on-trigger' &&
            reviewer.mode.trigger.kind === 'rules' &&
            reviewer.mode.trigger.any.some((rule) => !rule.pattern.trim())
        )
            throw new Error(`Enter a pattern for every ${reviewer.name} trigger rule.`);
    }

    let result = structuredClone(settings);

    // New reviewers start with their first instruction revision.
    for (const reviewer of result.reviewers) {
        if (reviewer.instructions.kind === 'revision' && !reviewer.revisions!.length) {
            reviewer.revisions!.push({ revision: 1, text: texts[reviewer.id] ?? '' });
        }
    }
    for (const [id, text] of Object.entries(texts)) {
        const reviewer = result.reviewers.find((entry) => entry.id === id);

        if (
            !reviewer ||
            (reviewer.instructions.kind === 'revision' &&
                reviewer.revisions!.find(
                    (entry) => entry.revision === (reviewer.instructions as { revision: number }).revision,
                )?.text === text)
        )
            continue;

        result = reviseReviewerInstructions(result, id, text);
    }

    return result;
}
