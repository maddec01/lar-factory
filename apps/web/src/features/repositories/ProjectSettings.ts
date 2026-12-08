// The Project page's setting links, named with the repository's tracker vocabulary.

import { onAzure, trackerCapabilities } from '@lar-factory/shared';

export type IssueSetting = 'createIssuesFromAddItem' | 'createIssuesFromRetro' | 'writeRefinedSpec';

export function issueSettingLabels(repo: string): Record<IssueSetting, string> {
    const tracker = trackerCapabilities(repo);

    return {
        createIssuesFromAddItem: `Create ${tracker.tickets} from Add item`,
        createIssuesFromRetro: `Create ${tracker.tickets} from retro captures`,
        writeRefinedSpec: `Write the refined spec to the ${tracker.ticket}`,
    };
}

const PROJECT_SETTINGS = [
    { id: 'role', label: 'What this project does' },
    { id: 'itemSource', label: 'Work to read' },
    { id: 'createIssuesFromAddItem', label: '' },
    { id: 'createIssuesFromRetro', label: '' },
    { id: 'writeRefinedSpec', label: '' },
    { id: 'vocabulary', label: 'Kinds and labels' },
    { id: 'labels', label: 'Labels' },
    { id: 'domainDocs', label: 'Glossary and decisions' },
    { id: 'glossary', label: 'Glossary path' },
    { id: 'adrs', label: 'ADR folder' },
    { id: 'skills', label: 'Project skills' },
    { id: 'buildMethod', label: 'Build method' },
    { id: 'access', label: 'Access' },
];

export function projectSettings(repo: string) {
    const tracker = trackerCapabilities(repo);
    const issueLabels = issueSettingLabels(repo);

    return PROJECT_SETTINGS.map((setting) => ({
        ...setting,
        label:
            setting.id === 'itemSource' && onAzure(repo)
                ? 'Team'
                : setting.id in issueLabels
                  ? issueLabels[setting.id as IssueSetting]
                  : setting.id === 'labels'
                    ? tracker.heading
                    : setting.id === 'vocabulary'
                      ? `Kinds and ${tracker.heading.toLowerCase()}`
                      : setting.label,
    }));
}
