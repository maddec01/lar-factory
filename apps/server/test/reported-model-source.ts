// What a board offers as T3's provider list arrives, through the real reader: T3's settings enable codex and claudeAgent,
// and the manifest has codex's gpt-manifest, which T3 doesn't report.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { awaitsModels, loadModelChoices } from '../src/t3/model-choices.ts';
import { mergeReportedModels, type ReportedModels } from '../src/t3/reported-models.ts';

export const LISTED = { instanceId: 'codex', model: 'gpt-listed' };
export const MANIFEST_ONLY = { instanceId: 'codex', model: 'gpt-manifest' };

const provider = (instanceId: string, slug: string) => ({
    instanceId,
    driver: instanceId,
    models: [{ slug, name: slug }],
});

export function reportedModelSource(dir: string) {
    const files = { settings: join(dir, 'settings.json'), manifest: join(dir, 'model-manifest.json') };
    let reported: ReportedModels = new Map();
    const sources = () => ({ ...files, clientSettings: join(dir, 'client-settings.json'), reported });
    const read = (...providers: object[]) => {
        reported = mergeReportedModels(reported, { providers })!;
    };

    writeFileSync(files.settings, '{}');
    writeFileSync(files.manifest, JSON.stringify({ manifest: { currentModels: { codex: [MANIFEST_ONLY.model] } } }));

    return {
        offerModelChoices: () => loadModelChoices(sources()).groups,
        modelsPending: (instanceId: string) => awaitsModels(sources(), instanceId),
        /** A good read without codex. */
        readWithoutCodex: () => read(provider('claudeAgent', 'claude-opus-5-5')),
        readCodex: () => read(provider('codex', LISTED.model)),
    };
}
