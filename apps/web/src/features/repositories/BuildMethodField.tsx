import type { BuildMethod } from '@lar-factory/shared/run-settings';
import { Badge, FormFieldset, Inline, InsetPanel, RadioChoice, Stack, Text } from '@lar-works/design-system';
import { useId } from 'react';

import { FieldRow } from '@/shared/settings/FieldRow';

const BUILD_METHOD_OPTIONS: readonly {
    value: BuildMethod;
    label: string;
    recommended?: boolean;
    description: string;
}[] = [
    {
        value: 'prove-it',
        label: 'Prove it',
        recommended: true,
        description:
            'Builds the change, then proves it works by reproducing the bug or using the feature through the app, a command or the public interface. Best for UI, wiring and visible fixes, and the most likely to catch a broken end-to-end flow. Still writes the test first for bugs that were silent or costly to find.',
    },
    {
        value: 'tdd',
        label: 'TDD',
        description:
            'Writes a failing test before each small step. Best for projects that are mostly logic or data, such as migrations, persistence, security checks and calculations, where test-first also shapes the design. Costs more effort on UI work, because tests written along the way can end up deleted.',
    },
];

/** Shared Build method picker for Project Settings and project setup. */
export function BuildMethodField({
    value,
    onChange,
    error,
    disabled = false,
}: {
    value: BuildMethod;
    onChange: (value: BuildMethod) => void;
    error?: string | undefined;
    disabled?: boolean;
}) {
    const groupName = `build-method-${useId()}`;

    return (
        <FieldRow
            id="buildMethod"
            label="Build method"
            description="Both methods keep the same tests, so this chooses how a build works rather than how many tests it adds. New runs use it."
            error={error}
            below={
                <FormFieldset presentation="group" legend="Build method" hiddenLegend disabled={disabled}>
                    <InsetPanel presentation="settings">
                        {BUILD_METHOD_OPTIONS.map((option) => (
                            <RadioChoice
                                key={option.value}
                                name={groupName}
                                checked={value === option.value}
                                onChange={() => onChange(option.value)}
                                data-choice={option.value}
                            >
                                <Stack as="span" space="tight">
                                    <Inline as="span" space="related" align="center" wrap>
                                        <Text as="span" variant="label">
                                            {option.label}
                                        </Text>
                                        {option.recommended && <Badge tone="accent">Recommended</Badge>}
                                    </Inline>
                                    <Text as="span" variant="caption" tone="muted">
                                        {option.description}
                                    </Text>
                                </Stack>
                            </RadioChoice>
                        ))}
                    </InsetPanel>
                </FormFieldset>
            }
        />
    );
}
