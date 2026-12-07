import { Badge, Button, Disclosure, OptionSelect, Text } from '@lar-works/design-system';
import { ChevronRightIcon, CopyPlus } from '@lar-works/design-system/icons';
import { Fragment, type ReactNode } from 'react';

import { buttonKind } from './ButtonKinds';

type ChoiceOption = { value: string; label: string; disabled?: boolean };

type ChoiceProps = {
    label: string;
    value: string;
    options: ChoiceOption[];
    disabled?: boolean;
    onChange: (value: string) => void;
};

export function FactoryReviewerMode(props: ChoiceProps) {
    return <OptionSelect {...props} presentation="inline" />;
}

export function FactoryProcessDiagram({ label, children }: { label: string; children: ReactNode[] }) {
    return (
        <nav className="factory-process-diagram" aria-label={label}>
            <ol className="factory-process-track">
                {children.map((node, index) => (
                    <Fragment key={index}>
                        {index > 0 && (
                            <li className="factory-process-connector" aria-hidden="true">
                                <ChevronRightIcon />
                            </li>
                        )}
                        <li className="factory-process-step">{node}</li>
                    </Fragment>
                ))}
            </ol>
        </nav>
    );
}

export function FactoryStageNode({
    stage,
    step,
    title,
    summary,
    badge,
    selected,
    enabled = true,
    onSelect,
    children,
}: {
    stage: string;
    step: number;
    title: string;
    summary: string;
    badge?: string;
    selected: boolean;
    enabled?: boolean;
    onSelect: () => void;
    children?: ReactNode;
}) {
    return (
        <button
            type="button"
            className="factory-stage-node"
            data-stage={stage}
            data-selected={selected ? 'true' : 'false'}
            data-enabled={enabled ? 'true' : 'false'}
            aria-pressed={selected}
            onClick={onSelect}
        >
            <span className="factory-stage-head">
                <span className="factory-stage-title">
                    <span className="factory-stage-step">{step}</span>
                    <Text variant="label">{title}</Text>
                </span>
                {badge && (
                    <Badge tone="neutral" size="sm" muted={!enabled}>
                        {badge}
                    </Badge>
                )}
            </span>
            <Text variant="caption" tone="muted">
                {summary}
            </Text>
            {children && <span className="factory-stage-extras">{children}</span>}
        </button>
    );
}

export function FactoryReviewerChip({
    name,
    mode,
    custom,
}: {
    name: string;
    mode: 'always' | 'on-trigger' | 'never';
    custom?: boolean;
}) {
    const modeLabel = mode === 'always' ? 'Always' : mode === 'on-trigger' ? 'On trigger' : 'Never';

    return (
        <span
            className="factory-reviewer-chip"
            data-mode={mode}
            data-custom={custom ? 'true' : undefined}
            title={`${name}: ${modeLabel}${custom ? ' (Custom)' : ''}`}
        >
            {name}
            {mode === 'on-trigger' && <span className="factory-reviewer-chip-mode"> · trigger</span>}
            {mode === 'never' && <span className="factory-reviewer-chip-mode"> · off</span>}
        </span>
    );
}

export function FactoryStagePanel({
    stage,
    title,
    description,
    action,
    children,
}: {
    stage: string;
    title: string;
    description: string;
    action?: ReactNode;
    children: ReactNode;
}) {
    return (
        <section className="factory-stage-panel" data-stage-panel={stage} aria-label={`${title} stage settings`}>
            <header className="factory-stage-panel-header">
                <div className="factory-stage-panel-heading">
                    <Text variant="label">{title}</Text>
                    <Text variant="caption" tone="muted">
                        {description}
                    </Text>
                </div>
                {action && <div className="factory-settings-actions">{action}</div>}
            </header>
            <div className="factory-stage-panel-body">{children}</div>
        </section>
    );
}

export function FactoryExecutionFields({
    context,
    provider,
    model,
    effort,
    compact,
}: {
    context: string;
    provider: Omit<ChoiceProps, 'label'>;
    model: Omit<ChoiceProps, 'label'>;
    effort: Omit<ChoiceProps, 'label'>;
    compact?: boolean;
}) {
    return (
        <div className={`factory-execution-fields${compact ? ' factory-execution-fields-compact' : ''}`}>
            <div className="factory-execution-field">
                <Text variant="caption" tone="muted">
                    Provider
                </Text>
                <OptionSelect {...provider} presentation="field" label={`${context} provider`} />
            </div>
            <div className="factory-execution-field">
                <Text variant="caption" tone="muted">
                    Model
                </Text>
                <OptionSelect {...model} presentation="field" label={`${context} model`} />
            </div>
            <div className="factory-execution-field">
                <Text variant="caption" tone="muted">
                    Effort
                </Text>
                <OptionSelect {...effort} presentation="field" label={`${context} effort`} />
            </div>
        </div>
    );
}

export function FactorySubroleSection({
    label,
    overrideCount,
    defaultOpen,
    children,
}: {
    label: string;
    overrideCount: number;
    defaultOpen?: boolean;
    children: ReactNode;
}) {
    const badge = overrideCount === 0 ? 'Optional' : overrideCount === 1 ? '1 override' : `${overrideCount} overrides`;

    return (
        <div className="factory-subrole-section">
            <Disclosure label={label} presentation="group" badge={badge} defaultOpen={defaultOpen}>
                <div className="factory-subrole-list">{children}</div>
            </Disclosure>
        </div>
    );
}

export function FactorySubroleRow({ label, kind, children }: { label: string; kind?: string; children: ReactNode }) {
    return (
        <div className="factory-subrole-row">
            <div className="factory-subrole-meta">
                <Text variant="label">{label}</Text>
                {kind && (
                    <Text variant="caption" tone="muted">
                        {kind}
                    </Text>
                )}
            </div>
            {children}
        </div>
    );
}

export function FactoryReviewerRow({
    name,
    packaged,
    editing,
    mode,
    execution,
    instructions,
    onEdit,
    onDuplicate,
    onRemove,
    children,
}: {
    name: string;
    packaged: boolean;
    editing: boolean;
    mode: ReactNode;
    execution?: ReactNode;
    instructions: string;
    onEdit: () => void;
    onDuplicate: () => void;
    onRemove: () => void;
    children: ReactNode;
}) {
    return (
        <section className="factory-reviewer-row" aria-label={`${name} reviewer`}>
            <div className="factory-reviewer-summary">
                {/* A packaged reviewer is the usual case and says nothing more; a custom one says it is yours. */}
                <div className="factory-reviewer-name">
                    <Text variant="label">{name}</Text>
                    {!packaged && (
                        <Text variant="caption" tone="muted">
                            Custom
                        </Text>
                    )}
                </div>
                <div className="factory-reviewer-controls">
                    {mode}
                    <div className="factory-settings-actions">
                        {packaged ? (
                            <Button
                                {...buttonKind('control')}
                                leftIcon={<CopyPlus />}
                                iconOnly
                                aria-label={`Duplicate ${name}`}
                                title="Duplicate to make your own"
                                onClick={onDuplicate}
                            >
                                Duplicate
                            </Button>
                        ) : (
                            <>
                                <Button
                                    {...buttonKind('other', { size: 'md' })}
                                    onClick={onEdit}
                                    aria-expanded={editing}
                                >
                                    {editing ? 'Done editing' : 'Edit'}
                                </Button>
                                <Button {...buttonKind('other', { tone: 'danger', size: 'md' })} onClick={onRemove}>
                                    Delete
                                </Button>
                            </>
                        )}
                    </div>
                </div>
            </div>
            {execution && <div className="factory-reviewer-execution">{execution}</div>}
            {packaged && (
                <Disclosure label="Show instructions" presentation="note" lazy>
                    <div className="factory-reviewer-instructions">
                        <Text variant="caption">{instructions}</Text>
                    </div>
                </Disclosure>
            )}
            {children}
        </section>
    );
}
