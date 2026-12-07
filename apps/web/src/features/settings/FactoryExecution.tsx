import type { ExecutionOverride, FactoryModelGroup } from '@lar-factory/shared/factory-settings';

import { availableEfforts, nextOverrideForModel } from './FactoryDraft';
import { FactoryExecutionFields } from '@/ui/board';

type ModelChoice = NonNullable<ExecutionOverride['model']>;

/** Provider, model, and effort pickers with exact T3 labels/values. Invalid effort resets to inherit on model switch. */
export function FactoryExecution({
    label,
    value,
    groups,
    inherited,
    inheritedModel,
    compact,
    onChange,
}: {
    label: string;
    value: ExecutionOverride;
    groups: FactoryModelGroup[];
    inherited: string;
    inheritedModel?: ModelChoice;
    compact?: boolean;
    onChange: (value: ExecutionOverride) => void;
}) {
    const selectedProvider = value.model?.instanceId ?? 'inherit';
    const selectedGroup = groups.find((group) => group.instanceId === value.model?.instanceId);
    const providerOptions = [
        { value: 'inherit', label: inherited },
        ...groups.map((group) => ({
            value: group.instanceId,
            label: group.name,
            disabled: group.models.length === 0,
        })),
        ...(value.model && !selectedGroup
            ? [{ value: value.model.instanceId, label: `${value.model.instanceId} (not offered)`, disabled: true }]
            : []),
    ];

    const modelOptions = value.model
        ? [
              { value: 'inherit', label: inherited },
              ...(selectedGroup?.models ?? []).map((model) => ({ value: model.slug, label: model.label })),
              ...(!selectedGroup?.models.some((model) => model.slug === value.model!.model)
                  ? [{ value: value.model.model, label: `${value.model.model} (not offered)`, disabled: true }]
                  : []),
          ]
        : [
              { value: 'inherit', label: inherited },
              ...groups.flatMap((group) =>
                  group.models.map((model) => ({
                      value: JSON.stringify({ instanceId: group.instanceId, model: model.slug }),
                      label: `${group.name} · ${model.label}`,
                  })),
              ),
          ];

    const efforts = availableEfforts(groups, value.model ?? inheritedModel);
    const effortOptions = [
        { value: 'inherit', label: inherited },
        ...efforts,
        ...(value.effort && !efforts.some((entry) => entry.value === value.effort)
            ? [{ value: value.effort, label: `${value.effort} (not offered)`, disabled: true }]
            : []),
    ];

    return (
        <FactoryExecutionFields
            context={label}
            compact={compact}
            provider={{
                value: selectedProvider,
                options: providerOptions,
                onChange: (next) => {
                    if (next === 'inherit') {
                        onChange(nextOverrideForModel(value, undefined, groups, inheritedModel));

                        return;
                    }

                    const firstModel = groups.find((entry) => entry.instanceId === next)?.models[0];

                    if (!firstModel) return;

                    onChange(
                        nextOverrideForModel(
                            value,
                            { instanceId: next, model: firstModel.slug },
                            groups,
                            inheritedModel,
                        ),
                    );
                },
            }}
            model={{
                value: value.model ? value.model.model : 'inherit',
                options: modelOptions,
                onChange: (next) => {
                    if (next === 'inherit') {
                        onChange(nextOverrideForModel(value, undefined, groups, inheritedModel));

                        return;
                    }

                    const nextModel = value.model
                        ? { instanceId: value.model.instanceId, model: next }
                        : (JSON.parse(next) as ModelChoice);

                    onChange(nextOverrideForModel(value, nextModel, groups, inheritedModel));
                },
            }}
            effort={{
                value: value.effort ?? 'inherit',
                options: effortOptions,
                disabled: efforts.length === 0 && !value.effort,
                onChange: (next) => {
                    const { effort: _effort, ...rest } = value;

                    onChange(next !== 'inherit' ? { ...rest, effort: next } : rest);
                },
            }}
        />
    );
}
