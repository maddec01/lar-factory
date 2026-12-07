import {
    parseFactorySettings,
    type FactorySettings,
    type FactorySettingsState,
    type FactoryStage,
} from '@lar-factory/shared/factory-settings';
import { Loading, useSettingsDraft } from '@lar-works/design-system';
import { useEffect, useState } from 'react';

import { builtinReviewer, describeExecution, overrideCount, prepareFactoryDraft } from './FactoryDraft';
import { FactoryStageDetail } from './FactoryStageDetail';
import { readFactorySettings, saveFactorySettings, unreadable } from '@/services/settings/settings.service';
import {
    FactoryProcessDiagram,
    FactoryReviewerChip,
    FactorySettingsLayout,
    FactoryStageNode,
    LoadFailed,
} from '@/ui/board';

function FactoryEditor({ initial }: { initial: FactorySettingsState }) {
    const [saved, setSaved] = useState(initial);
    const [draft, setDraft] = useState<FactorySettings>(initial.settings);
    const [selectedStage, setSelectedStage] = useState<FactoryStage>('shaping');
    const [texts, setTexts] = useState<Record<string, string>>({});
    const [editingId, setEditingId] = useState<string | null>(null);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const dirty = JSON.stringify(draft) !== JSON.stringify(saved.settings) || Object.keys(texts).length > 0;
    const reset = () => {
        setDraft(saved.settings);
        setTexts({});
        setError(null);
    };
    const save = async () => {
        setSaving(true);
        setError(null);

        try {
            const next = parseFactorySettings(prepareFactoryDraft(draft, texts));
            const result = await saveFactorySettings(next, saved.revision);

            setSaved({ ...saved, ...result, problem: undefined });
            setDraft(result.settings);
            setTexts({});
        } catch (problem) {
            const message = problem instanceof Error ? problem.message : 'Couldn’t save settings.';

            setError(message);
            throw problem;
        } finally {
            setSaving(false);
        }
    };

    useSettingsDraft({ dirty, save, reset, error });

    const buildingModel = draft.stages.building?.model;
    const retroOn = draft.retro !== false;
    const shapingOverrides = overrideCount(draft, 'shaping');
    const planningOverrides = overrideCount(draft, 'planning');
    const buildingOverrides = overrideCount(draft, 'building');
    const reviewOverrides = overrideCount(draft, 'review');

    return (
        <FactorySettingsLayout busy={saving} problem={error ?? saved.problem}>
            <FactoryProcessDiagram label="Factory process stages">
                <FactoryStageNode
                    stage="shaping"
                    step={1}
                    title="Shaping"
                    summary={describeExecution(draft.stages.shaping, 'Project default in T3', saved.models)}
                    badge={shapingOverrides > 0 ? `${shapingOverrides} custom` : undefined}
                    selected={selectedStage === 'shaping'}
                    onSelect={() => setSelectedStage('shaping')}
                />
                <FactoryStageNode
                    stage="planning"
                    step={2}
                    title="Planning"
                    summary={describeExecution(draft.stages.planning, 'Same as Building', saved.models, buildingModel)}
                    badge={planningOverrides > 0 ? `${planningOverrides} custom` : undefined}
                    selected={selectedStage === 'planning'}
                    onSelect={() => setSelectedStage('planning')}
                />
                <FactoryStageNode
                    stage="building"
                    step={3}
                    title="Building"
                    summary={describeExecution(draft.stages.building, 'Project default in T3', saved.models)}
                    badge={buildingOverrides > 0 ? `${buildingOverrides} custom` : undefined}
                    selected={selectedStage === 'building'}
                    onSelect={() => setSelectedStage('building')}
                />
                <FactoryStageNode
                    stage="review"
                    step={4}
                    title="Review"
                    summary={describeExecution(draft.stages.review, 'Same as Building', saved.models, buildingModel)}
                    badge={reviewOverrides > 0 ? `${reviewOverrides} custom` : undefined}
                    selected={selectedStage === 'review'}
                    onSelect={() => setSelectedStage('review')}
                >
                    {draft.reviewers.map((reviewer) => (
                        <FactoryReviewerChip
                            key={reviewer.id}
                            name={reviewer.name}
                            mode={reviewer.mode.kind}
                            custom={!builtinReviewer(reviewer.id)}
                        />
                    ))}
                </FactoryStageNode>
                <FactoryStageNode
                    stage="retro"
                    step={5}
                    title="Retro"
                    summary={retroOn ? 'Uses Building' : 'Skipped'}
                    badge={retroOn ? 'On' : 'Off'}
                    selected={selectedStage === 'retro'}
                    enabled={retroOn}
                    onSelect={() => setSelectedStage('retro')}
                />
            </FactoryProcessDiagram>

            <FactoryStageDetail
                stage={selectedStage}
                draft={draft}
                models={saved.models}
                defaults={saved.defaults}
                texts={texts}
                editingId={editingId}
                onDraft={setDraft}
                onTexts={setTexts}
                onEditId={setEditingId}
            />
        </FactorySettingsLayout>
    );
}

export function FactorySettingsSection() {
    const [state, setState] = useState<FactorySettingsState | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [attempt, setAttempt] = useState(0);

    useEffect(() => {
        let active = true;

        void readFactorySettings().then(
            (value) => {
                if (active) setState(value);
            },
            (problem: unknown) => {
                if (active)
                    setError(problem instanceof Error ? problem.message : 'Couldn’t load reviewer and model settings.');
            },
        );

        return () => {
            active = false;
        };
    }, [attempt]);

    return state ? (
        <FactoryEditor initial={state} />
    ) : error ? (
        <LoadFailed
            what="reviewer and model settings"
            reason={error === unreadable ? undefined : error}
            onRetry={() => {
                setError(null);
                setAttempt(attempt + 1);
            }}
        />
    ) : (
        <Loading presentation="status" label="Loading reviewer and model settings…" />
    );
}
