import type { ModelSelection } from './board-domain.ts';
import { REASONING_EFFORT_OPTION_IDS, reasoningEffortOption } from './execution-target.ts';
import { parseFactorySettings } from './factory-settings-parse.ts';
import {
    BUILTIN_REVIEWERS,
    FACTORY_ROLES,
    STAGE_PARENT,
    THREAD_KINDS,
    roleStage,
    threadKindStage,
    type ExecutionOverride,
    type ExecutionStage,
    type FactoryRole,
    type ReviewerDefinition,
    type ThreadKind,
} from './factory-settings.ts';

interface ResolutionContext {
    /** Today's T3 project selection, including its model-specific options. Omit to retain a symbolic Project default. */
    projectDefault?: ModelSelection | null;
    /** The actual owning thread's choice, including a manual Start selection. Roles inherit this when supplied. */
    threadSelection?: ModelSelection | null;
}

interface ResolutionState {
    selection: ModelSelection | null;
    effort: string | null;
}

function apply(
    base: ModelSelection | null,
    override: ExecutionOverride,
    project: ModelSelection | null,
): ModelSelection | null {
    if (!override.model) return base;

    // Options belong to a model. Explicit choices use project options only for that same model, as Start does today.
    const source = [base, project].find(
        (entry) => entry?.instanceId === override.model!.instanceId && entry.model === override.model!.model,
    );

    return { ...override.model, ...(source?.options ? { options: source.options } : {}) };
}

function step(
    state: ResolutionState,
    override: ExecutionOverride | undefined,
    project: ModelSelection | null,
): ResolutionState {
    if (!override) return state;

    return {
        selection: apply(state.selection, override, project),
        effort: override.effort ?? state.effort,
    };
}

function stageChain(stage: ExecutionStage): ExecutionStage[] {
    const parent = STAGE_PARENT[stage];

    return parent ? [...stageChain(parent), stage] : [stage];
}

const effortOf = (selection: ModelSelection | null) => {
    const value = reasoningEffortOption(selection?.options)?.value;

    return typeof value === 'string' ? value : null;
};

/**
 * Resolve machine choices without I/O. Null model/effort means inherit T3's default, never a hard-coded vendor.
 * Reviewers are the enabled policy set, with conditional triggers retained for the reviewer matcher; this does not match a diff.
 * Effort is returned separately so the execution bridge can use the selected provider's advertised option ID.
 */
export function resolveFactorySettings(
    settings: unknown,
    kind: ThreadKind,
    role?: FactoryRole,
    context: ResolutionContext = {},
) {
    const parsed = parseFactorySettings(settings);

    if (!THREAD_KINDS.includes(kind)) throw new Error(`Unknown thread kind: ${kind}.`);

    const roles: string[] = [...FACTORY_ROLES, ...parsed.reviewers.map((entry) => `reviewer:${entry.id}`)];

    if (role !== undefined && !roles.includes(role)) throw new Error(`Unknown factory role: ${role}.`);

    const project = context.projectDefault ?? null;
    const kindStage = threadKindStage(kind);
    let state: ResolutionState =
        context.threadSelection !== undefined
            ? { selection: context.threadSelection, effort: null }
            : step(
                  step({ selection: project, effort: null }, parsed.stages[kindStage], project),
                  parsed.threadKinds[kind],
                  project,
              );

    if (role !== undefined) {
        for (const stage of stageChain(roleStage(role))) {
            if (stage !== kindStage) state = step(state, parsed.stages[stage], project);
        }
        state = step(state, parsed.roles[role], project);
    }

    return structuredClone({
        model: state.selection ? { instanceId: state.selection.instanceId, model: state.selection.model } : null,
        effort: state.effort ?? effortOf(state.selection),
        // Return non-effort options separately to avoid a contradictory effort in a model selection.
        options: state.selection?.options?.filter((entry) => !REASONING_EFFORT_OPTION_IDS.includes(entry.id)) ?? [],
        reviewers: parsed.reviewers.filter((entry) => entry.mode.kind !== 'never'),
    });
}

/** A trusted skill-relative reference for built-ins; custom text is data, never a filesystem path. */
export function reviewerInstructions(
    reviewer: ReviewerDefinition,
): { path: string } | { text: string; revision: number } {
    if (BUILTIN_REVIEWERS.includes(reviewer.id as never))
        return { path: `skills/lar-build/agents/reviewer-${reviewer.id}.md` };

    const settings = parseFactorySettings({ version: 2, reviewers: [reviewer] });
    const valid = settings.reviewers.find((entry) => entry.id === reviewer.id)!;

    if (valid.instructions.kind === 'builtin')
        return { path: `skills/lar-build/agents/reviewer-${valid.instructions.reviewer}.md` };

    return valid.revisions![valid.instructions.revision - 1]!;
}
