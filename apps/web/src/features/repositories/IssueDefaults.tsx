import { effectiveIssueSettings } from '@lar-factory/shared';
import { InsetPanel } from '@lar-works/design-system';

import { AccessReason } from './AccessList';
import { issueSettingLabels, type IssueSetting } from './ProjectSettings';
import { accessExplanation } from './RepositoryAccess';
import { FieldRow } from '@/shared/settings/FieldRow';
import { Switch } from '@/shared/settings/SettingControls';

/** Both setup screens show effective values while keeping saved preferences intact. */
export function IssueDefaults({
    setup,
    disabled = false,
    onChange,
    onRecheck,
    checking = false,
    errors = {},
}: {
    setup: Parameters<typeof effectiveIssueSettings>[0];
    disabled?: boolean;
    onRecheck?: (() => void) | undefined;
    checking?: boolean;
    errors?: Partial<Record<IssueSetting, string>>;
    onChange: (key: IssueSetting, value: boolean) => void;
}) {
    const effective = effectiveIssueSettings(setup);
    const labels = issueSettingLabels(setup.repo);

    return (
        <InsetPanel presentation="settings">
            {(Object.keys(labels) as IssueSetting[]).map((key) => {
                const reason = key === 'writeRefinedSpec' ? effective.specReason : effective.createReason;

                return (
                    <FieldRow
                        key={key}
                        id={key}
                        label={labels[key]}
                        error={errors[key]}
                        description={
                            reason && (
                                <AccessReason
                                    repo={setup.repo}
                                    reason={reason}
                                    onRecheck={onRecheck}
                                    checking={checking}
                                />
                            )
                        }
                    >
                        <Switch
                            label={labels[key]}
                            description={reason ? accessExplanation(setup.repo, reason) : undefined}
                            on={effective[key]}
                            disabled={disabled || reason !== null}
                            onChange={(on) => onChange(key, on)}
                        />
                    </FieldRow>
                );
            })}
        </InsetPanel>
    );
}
