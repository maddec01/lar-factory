// The screens that name a ticket's tracker take its name, icon, wording and link from the tracker's entry in the shared
// package, so a new tracker adds one entry instead of changing each screen.

import type { SetupDetection } from '@lar-factory/shared';
import { readFileSync } from 'node:fs';
import { expect, test } from 'vite-plus/test';

import { sourceOptions } from './onboarding/WizardChoices';
import { projectSettings } from './repositories/ProjectSettings';
import { operationNames } from './repositories/RepositoryAccess';

interface GuardOptions {
    /** Whether the file may call onAzure for tracker-specific setup rather than naming a tracker. */
    asksAzure?: boolean;
    /** Tracker-specific setup checks or notices explicitly excluded from tracker-entry migration. */
    excluded?: RegExp[];
}

const SCREENS: [string, GuardOptions?][] = [
    ['item-dialog/ItemSummary.tsx'],
    ['item-dialog/ItemDescription.tsx'],
    ['item-dialog/ConceptParts.tsx'],
    ['item-dialog/CreateTicket.tsx'],
    ['items/ItemParts.tsx'],
    // Slice parts hide the GitHub mark unless an Azure DevOps project exists.
    ['items/SourceIcon.tsx', { asksAzure: true }],
    ['line/RowIdentity.tsx'],
    [
        'add-item/IssueFields.tsx',
        {
            // GitHub Milestone and Azure Iteration are tracker-specific fields.
            excluded: [
                /read\.provider === 'github' && \(\s*<OptionField[\s\S]*?name="milestone"/g,
                /read\.provider === 'azure' && \(\s*<OptionField[\s\S]*?name="iteration"/g,
            ],
        },
    ],
    ['settings/ProjectRows.tsx'],
    ['repositories/RepositoryAccess.ts'],
    ['repositories/VocabularyEditor.tsx'],
    ['repositories/IssueDefaults.tsx'],
    // Azure DevOps uses a Team field instead of "Work to read".
    [
        'repositories/ProjectSettings.ts',
        {
            excluded: [
                /import \{ onAzure, trackerCapabilities \}/g,
                /setting\.id === 'itemSource' && onAzure\(repo\)/g,
            ],
        },
    ],
    [
        'repositories/ProjectPage.tsx',
        {
            excluded: [
                /import \{ onAzure, trackerCapabilities,/g,
                /label=\{onAzure\(repo\) \? 'Team' : 'Work to read'\}/g,
                /\{onAzure\(repo\) \? \(\s*<>\s*\{text\('team', 'Team'\)\}/g,
            ],
        },
    ],
    ['onboarding/WizardChoices.ts'],
    ['onboarding/Steps.tsx'],
    [
        'onboarding/AccessStep.tsx',
        {
            // GitHub write-access notice is tracker-specific setup.
            excluded: [
                /\{detection\.provider === 'GitHub' && unverified && \(\s*<>[\s\S]*?Sign in to GitHub with repository\s+write access[\s\S]*?<\/>\s*\)\}/g,
            ],
        },
    ],
    [
        'onboarding/WorkStep.tsx',
        {
            // Azure team picker and empty-teams notice are tracker-specific setup.
            excluded: [
                /import \{ onAzure, trackerCapabilities,/g,
                /onAzure\(detection\.repo\)\s*\?\s*'No teams found\. Add a team in Azure DevOps, then recheck access\.'/g,
                /\{onAzure\(detection\.repo\) \? \(\s*<OptionSelect/g,
            ],
        },
    ],
];

/** A tracker named in code, its icon chosen there, or a provider-based branch. */
const NAMES = /GitHub|Azure DevOps|ICON\.(github|azure)|\.provider\s*[!=]=/;

test.each(SCREENS)('%s names no tracker itself', (file, options = {}) => {
    let code = readFileSync(new URL(file, import.meta.url), 'utf8').replaceAll(/\/\*[\s\S]*?\*\/|(^|\s)\/\/.*$/gm, '');

    for (const pattern of options.excluded ?? []) code = code.replaceAll(pattern, '');

    expect(code).not.toMatch(options.asksAzure ? NAMES : new RegExp(`${NAMES.source}|onAzure`));
});

const GITHUB = 'maddec01/lar-factory';
const AZURE = 'fabrikam/fiber/one';

test('operation names, project settings and onboarding source options use each tracker’s ticket wording', () => {
    const githubOps = operationNames(GITHUB);
    const azureOps = operationNames(AZURE);

    expect([githubOps['edit-ticket'], githubOps['publish-ticket'], githubOps['type-ticket']]).toEqual([
        'Edit issues',
        'Create issues',
        'Set issue types',
    ]);
    expect([azureOps['edit-ticket'], azureOps['publish-ticket'], azureOps['type-ticket']]).toEqual([
        'Edit work items',
        'Create work items',
        'Set work item types',
    ]);

    const settingLabels = (repo: string) =>
        Object.fromEntries(projectSettings(repo).map((setting) => [setting.id, setting.label]));

    expect(settingLabels(GITHUB)).toMatchObject({
        itemSource: 'Work to read',
        createIssuesFromAddItem: 'Create issues from Add item',
        createIssuesFromRetro: 'Create issues from retro captures',
        writeRefinedSpec: 'Write the refined spec to the issue',
    });
    expect(settingLabels(AZURE)).toMatchObject({
        itemSource: 'Team',
        createIssuesFromAddItem: 'Create work items from Add item',
        createIssuesFromRetro: 'Create work items from retro captures',
        writeRefinedSpec: 'Write the refined spec to the work item',
    });

    expect(
        sourceOptions({ repo: GITHUB, itemSources: { found: [{ kind: 'issues' }] } } as SetupDetection),
    ).toMatchObject([{ title: 'GitHub issues', cost: 'Open issues appear on the List.' }]);
    expect(
        sourceOptions({
            repo: AZURE,
            itemSources: { found: [{ kind: 'azure-board', team: 'Platform' }] },
        } as SetupDetection),
    ).toMatchObject([{ title: 'Platform', cost: 'Backlog and current sprint, with each item once.' }]);
    // Synthetic issues source confirms non-GitHub trackers read their name and plural ticket word from trackerCapabilities.
    expect(
        sourceOptions({ repo: AZURE, itemSources: { found: [{ kind: 'issues' }] } } as SetupDetection),
    ).toMatchObject([{ title: 'Azure DevOps work items', cost: 'Open work items appear on the List.' }]);
});
