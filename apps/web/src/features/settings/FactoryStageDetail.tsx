import {
    STAGE_ROLES,
    STAGE_THREAD_KINDS,
    duplicateReviewer,
    type BuiltinReviewer,
    type ExecutionOverride,
    type ExecutionStage,
    type FACTORY_ROLES,
    type FactoryModelGroup,
    type FactoryRole,
    type FactorySettings,
    type FactoryStage,
    type ThreadKind,
} from '@lar-factory/shared/factory-settings';
import { Text } from '@lar-works/design-system';

import { describeExecution, instructionText, overrideCount, withOverride } from './FactoryDraft';
import { FactoryExecution } from './FactoryExecution';
import { FactoryReviewer } from './FactoryReviewer';
import {
    FactoryAction,
    FactorySettingsGroup,
    FactoryStagePanel,
    FactorySubroleRow,
    FactorySubroleSection,
    FactorySwitch,
} from '@/ui/board';

const threadLabels: Record<ThreadKind, string> = {
    shaping: 'Shaping thread',
    concept: 'Concept thread',
    decision: 'Decision thread',
    build: 'Build thread',
};

const roleLabels: Record<(typeof FACTORY_ROLES)[number], string> = {
    explore: 'Explore',
    diagnose: 'Diagnose',
    research: 'Research',
    prototype: 'Prototype',
    planner: 'Planner',
    implementer: 'Implementer',
    checks: 'Checks',
    'domain-docs': 'Domain docs',
    fixer: 'Fixer',
    approver: 'Approver',
    'ci-fixer': 'CI fixer',
    doubt: 'Doubt',
};

const stageMeta: Record<
    ExecutionStage,
    { title: string; description: string; inherited: string; subroleInherited: string }
> = {
    shaping: {
        title: 'Shaping',
        description: 'Shaping threads and research roles. Inherits from Project default in T3.',
        inherited: 'Project default in T3',
        subroleInherited: 'Same as Shaping',
    },
    planning: {
        title: 'Planning',
        description: 'Planner chooses slices before building. Inherits from Building.',
        inherited: 'Same as Building',
        subroleInherited: 'Same as Planning',
    },
    building: {
        title: 'Building',
        description: 'Implements slices, runs checks, and fixes issues. Inherits from Project default in T3.',
        inherited: 'Project default in T3',
        subroleInherited: 'Same as Building',
    },
    review: {
        title: 'Review',
        description: 'Reviews changes before handback. Inherits from Building. Doubt and the approver remain required.',
        inherited: 'Same as Building',
        subroleInherited: 'Same as Review',
    },
};

export function FactoryStageDetail({
    stage,
    draft,
    models,
    defaults,
    texts,
    editingId,
    onDraft,
    onTexts,
    onEditId,
}: {
    stage: FactoryStage;
    draft: FactorySettings;
    models: FactoryModelGroup[];
    defaults: Record<BuiltinReviewer, string>;
    texts: Record<string, string>;
    editingId: string | null;
    onDraft: (next: FactorySettings) => void;
    onTexts: (next: Record<string, string>) => void;
    onEditId: (id: string | null) => void;
}) {
    const buildingModel = draft.stages.building?.model;
    const buildingSummary = describeExecution(draft.stages.building, 'Project default in T3', models);

    if (stage === 'retro') {
        const retroOn = draft.retro !== false;

        return (
            <FactoryStagePanel
                stage="retro"
                title="Retro"
                description="Run a Retro when a build is handed back. Uses Building's model."
            >
                <FactorySwitch
                    label="Retro"
                    description={retroOn ? `Uses Building's model (${buildingSummary}).` : 'Off — builds skip Retro.'}
                    on={retroOn}
                    onChange={(retro) => onDraft({ ...draft, retro })}
                />
                <Text variant="caption" tone="muted">
                    Saved changes apply to future runs.
                </Text>
            </FactoryStagePanel>
        );
    }

    const meta = stageMeta[stage];
    const stageInheritedModel = stage === 'planning' || stage === 'review' ? buildingModel : undefined;
    const effectiveStageModel = draft.stages[stage]?.model ?? stageInheritedModel;
    const subroleOverrides = overrideCount(draft, stage, { includeReviewers: false });

    const setStage = (value: ExecutionOverride) =>
        onDraft({ ...draft, stages: withOverride(draft.stages, stage, value) });
    const setThreadKind = (kind: ThreadKind, value: ExecutionOverride) =>
        onDraft({ ...draft, threadKinds: withOverride(draft.threadKinds, kind, value) });
    const setRole = (role: FactoryRole, value: ExecutionOverride) =>
        onDraft({ ...draft, roles: withOverride(draft.roles, role, value) });

    const addReviewer = () => {
        const id = `custom-${crypto.randomUUID()}`;

        onDraft({
            ...draft,
            reviewers: [
                ...draft.reviewers,
                {
                    id,
                    name: 'New reviewer',
                    mode: { kind: 'always' },
                    instructions: { kind: 'revision', revision: 1 },
                    revisions: [],
                },
            ],
        });
        onTexts({ ...texts, [id]: '' });
        onEditId(id);
    };

    return (
        <FactoryStagePanel
            stage={stage}
            title={meta.title}
            description={meta.description}
            action={stage === 'review' ? <FactoryAction onClick={addReviewer}>Add reviewer</FactoryAction> : undefined}
        >
            <FactoryExecution
                label={meta.title}
                value={draft.stages[stage] ?? {}}
                groups={models}
                inherited={meta.inherited}
                inheritedModel={stageInheritedModel}
                onChange={setStage}
            />
            {stage === 'review' && (
                <FactorySettingsGroup
                    title="Reviewers"
                    description="Code always runs by default. Security, UI and Performance run on trigger."
                >
                    {draft.reviewers.map((reviewer) => {
                        const roleKey: FactoryRole = `reviewer:${reviewer.id}`;

                        return (
                            <FactoryReviewer
                                key={reviewer.id}
                                reviewer={reviewer}
                                editing={editingId === reviewer.id}
                                onEdit={() => onEditId(editingId === reviewer.id ? null : reviewer.id)}
                                text={texts[reviewer.id] ?? instructionText(reviewer, defaults)}
                                execution={draft.roles[roleKey] ?? {}}
                                groups={models}
                                inheritedModel={effectiveStageModel}
                                onExecution={(value) => setRole(roleKey, value)}
                                onChange={(next) =>
                                    onDraft({
                                        ...draft,
                                        reviewers: draft.reviewers.map((entry) =>
                                            entry.id === next.id ? next : entry,
                                        ),
                                    })
                                }
                                onText={(text) => onTexts({ ...texts, [reviewer.id]: text })}
                                onDuplicate={() => {
                                    const id = `custom-${crypto.randomUUID()}`;

                                    onDraft(
                                        duplicateReviewer(draft, reviewer.id, id, instructionText(reviewer, defaults)),
                                    );
                                    onEditId(id);
                                }}
                                onRemove={() => {
                                    const { [roleKey]: _role, ...roles } = draft.roles;
                                    const { [reviewer.id]: _text, ...rest } = texts;

                                    onDraft({
                                        ...draft,
                                        roles,
                                        reviewers: draft.reviewers.filter((entry) => entry.id !== reviewer.id),
                                    });
                                    onTexts(rest);
                                    onEditId(null);
                                }}
                            />
                        );
                    })}
                </FactorySettingsGroup>
            )}
            <FactorySubroleSection
                key={stage}
                label="Sub-role overrides"
                overrideCount={subroleOverrides}
                defaultOpen={subroleOverrides > 0}
            >
                {STAGE_THREAD_KINDS[stage].map((kind) => (
                    <FactorySubroleRow key={kind} label={threadLabels[kind]} kind="Thread">
                        <FactoryExecution
                            label={threadLabels[kind]}
                            value={draft.threadKinds[kind] ?? {}}
                            groups={models}
                            inherited={meta.subroleInherited}
                            inheritedModel={effectiveStageModel}
                            compact
                            onChange={(value) => setThreadKind(kind, value)}
                        />
                    </FactorySubroleRow>
                ))}
                {STAGE_ROLES[stage].map((role) => (
                    <FactorySubroleRow key={role} label={roleLabels[role]} kind="Role">
                        <FactoryExecution
                            label={roleLabels[role]}
                            value={draft.roles[role] ?? {}}
                            groups={models}
                            inherited={meta.subroleInherited}
                            inheritedModel={effectiveStageModel}
                            compact
                            onChange={(value) => setRole(role, value)}
                        />
                    </FactorySubroleRow>
                ))}
            </FactorySubroleSection>
        </FactoryStagePanel>
    );
}
