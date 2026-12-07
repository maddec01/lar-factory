// Machine-wide workflow choices. No filesystem or provider access: both the server and lar-work use this contract.
import type { ModelChoice, ModelGroup } from './board-domain.ts';

export const FACTORY_STAGES = ['shaping', 'planning', 'building', 'review', 'retro'] as const;
export type FactoryStage = (typeof FACTORY_STAGES)[number];
export const EXECUTION_STAGES = ['shaping', 'planning', 'building', 'review'] as const;
export type ExecutionStage = (typeof EXECUTION_STAGES)[number];

export const THREAD_KINDS = ['shaping', 'concept', 'decision', 'build'] as const;
export type ThreadKind = (typeof THREAD_KINDS)[number];
export const FACTORY_ROLES = [
    'explore',
    'diagnose',
    'research',
    'prototype',
    'planner',
    'implementer',
    'checks',
    'domain-docs',
    'fixer',
    'approver',
    'ci-fixer',
    'doubt',
] as const;
export type FactoryRole = (typeof FACTORY_ROLES)[number] | `reviewer:${string}`;
export const BUILTIN_REVIEWERS = ['code', 'security', 'ui', 'performance'] as const;
export type BuiltinReviewer = (typeof BUILTIN_REVIEWERS)[number];

/** Parent stage for execution inheritance; null inherits from Project default in T3. */
export const STAGE_PARENT: Record<ExecutionStage, ExecutionStage | null> = {
    shaping: null,
    building: null,
    planning: 'building',
    review: 'building',
};

export const STAGE_THREAD_KINDS: Record<ExecutionStage, readonly ThreadKind[]> = {
    shaping: ['shaping', 'concept', 'decision'],
    planning: [],
    building: ['build'],
    review: [],
};

export const STAGE_ROLES: Record<ExecutionStage, readonly (typeof FACTORY_ROLES)[number][]> = {
    shaping: ['explore', 'diagnose', 'research', 'prototype', 'doubt'],
    planning: ['planner'],
    building: ['implementer', 'checks', 'fixer', 'domain-docs', 'ci-fixer'],
    review: ['approver'],
};

const THREAD_KIND_STAGE: Record<ThreadKind, ExecutionStage> = {
    shaping: 'shaping',
    concept: 'shaping',
    decision: 'shaping',
    build: 'building',
};

const ROLE_STAGE = Object.fromEntries(
    EXECUTION_STAGES.flatMap((stage) => STAGE_ROLES[stage].map((role) => [role, stage])),
) as Record<(typeof FACTORY_ROLES)[number], ExecutionStage>;

export function threadKindStage(kind: ThreadKind): ExecutionStage {
    return THREAD_KIND_STAGE[kind];
}

export function roleStage(role: FactoryRole): ExecutionStage {
    return role.startsWith('reviewer:') ? 'review' : ROLE_STAGE[role as (typeof FACTORY_ROLES)[number]];
}

/** Absent fields inherit independently. Provider support is checked at launch, never guessed by the settings store. */
export interface ExecutionOverride {
    model?: ModelChoice;
    effort?: string;
}

/** Named policies refer to today's builder.md Review section. The reviewer matcher owns their deterministic interpretation. */
export type ReviewerTrigger =
    | { version: 1; kind: 'policy'; policy: Exclude<BuiltinReviewer, 'code'> }
    | { version: 1; kind: 'rules'; any: { target: 'path-glob' | 'diff-text'; pattern: string }[] };

export type ReviewerMode = { kind: 'always' } | { kind: 'never' } | { kind: 'on-trigger'; trigger: ReviewerTrigger };
interface ReviewerBase {
    /** Built-ins keep the old review axis IDs; custom IDs do not depend on their editable names. */
    id: string;
    name: string;
    mode: ReviewerMode;
}

export type ReviewerDefinition = ReviewerBase &
    (
        | { instructions: { kind: 'builtin'; reviewer: BuiltinReviewer }; revisions?: never; trigger?: never }
        | {
              instructions: { kind: 'revision'; revision: number };
              revisions: { revision: number; text: string }[];
              trigger?: ReviewerTrigger;
          }
    );

/** Packaged triggers belong to the factory; only their mode is a user choice. */
export function builtinReviewerMode(id: BuiltinReviewer, kind: ReviewerMode['kind']): ReviewerMode {
    return kind === 'on-trigger'
        ? {
              kind,
              trigger:
                  id === 'code'
                      ? { version: 1, kind: 'rules', any: [{ target: 'path-glob', pattern: '**' }] }
                      : { version: 1, kind: 'policy', policy: id },
          }
        : { kind };
}

export interface FactorySettings {
    version: 2;
    stages: Partial<Record<ExecutionStage, ExecutionOverride>>;
    threadKinds: Partial<Record<ThreadKind, ExecutionOverride>>;
    roles: Partial<Record<FactoryRole, ExecutionOverride>>;
    reviewers: ReviewerDefinition[];
    /** Whether builds end with a Retro; settings saved before the switch, and runs that froze them, read as on. */
    retro?: boolean;
}

export type FactoryModelGroup = ModelGroup;

/** Settings editor data; contains no provider configuration or credentials. */
export interface FactorySettingsState {
    settings: FactorySettings;
    revision: string;
    defaults: Record<BuiltinReviewer, string>;
    models: FactoryModelGroup[];
    problem?: string;
}

/** Fresh values on every call: callers can edit a draft without changing anyone else's defaults. */
export function defaultFactorySettings(): FactorySettings {
    return {
        version: 2,
        stages: {},
        threadKinds: {},
        roles: {},
        reviewers: BUILTIN_REVIEWERS.map((id) => ({
            id,
            name: id === 'ui' ? 'UI' : id[0]!.toUpperCase() + id.slice(1),
            mode:
                id === 'code'
                    ? { kind: 'always' }
                    : { kind: 'on-trigger', trigger: { version: 1, kind: 'policy', policy: id } },
            instructions: { kind: 'builtin', reviewer: id },
        })),
        retro: true,
    };
}
