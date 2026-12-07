// The models T3's provider list reports, kept in memory: the board reads them in the background, and everything that
// offers or checks a model uses the last good list without waiting for T3.

import { isRecord } from '@lar-factory/shared';

import { log } from '../log.ts';
import { modelEfforts } from './model-efforts.ts';

/** What the board keeps of a ServerProviderModel; nothing else of T3's config stays. */
export interface KnownModel {
    slug: string;
    name: string;
    shortName?: string;
    aliases: string[];
    legacy: boolean;
    /** From the user's settings, which the board reads itself, so it only lends its efforts. */
    custom: boolean;
    efforts: { value: string; label: string }[];
}

interface ReportedInstance {
    driver: string;
    models: KnownModel[];
    /** T3 reported it enabled; a disabled provider may list only a placeholder. */
    good: boolean;
}

/** Each provider instance's last list, by instance ID. An instance without one, or with one that isn't `good`, still waits for T3. */
export type ReportedModels = ReadonlyMap<string, ReportedInstance>;

const REFRESH_MS = 60_000;

const text = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

/** Merges what `config` reports over `previous`, keeping an instance's last list where this one says nothing better. Null when `config` is no provider list. */
export function mergeReportedModels(previous: ReportedModels, config: unknown): ReportedModels | null {
    if (!isRecord(config) || !Array.isArray(config.providers)) return null;

    const merged = new Map(previous);
    const profiles = isRecord(config.modelCapabilityProfiles) ? config.modelCapabilityProfiles : undefined;

    for (const provider of config.providers) {
        if (!isRecord(provider) || !text(provider.instanceId) || !text(provider.driver)) continue;

        const models = (Array.isArray(provider.models) ? provider.models : []).flatMap((model): KnownModel[] =>
            isRecord(model) && text(model.slug)
                ? [
                      {
                          slug: model.slug,
                          name: text(model.name) ? model.name : model.slug,
                          ...(text(model.shortName) && { shortName: model.shortName }),
                          aliases: Array.isArray(model.aliases) ? model.aliases.filter(text) : [],
                          legacy: model.isLegacy === true,
                          custom: model.isCustom === true,
                          efforts: modelEfforts(model.capabilities, profiles),
                      },
                  ]
                : [],
        );
        const good = provider.enabled !== false;

        // Before checking a provider T3 reports only the models the user's settings add. Alone, they are a list only when
        // the provider is ready: an unchecked, a failed and an empty one can all be a warning.
        const checked = models.some((model) => !model.custom) || (models.length > 0 && provider.status === 'ready');

        if (!checked || (!good && merged.get(provider.instanceId)?.good)) continue;

        merged.set(provider.instanceId, { driver: provider.driver, models, good });
    }

    return merged;
}

export interface ReportedModelsDeps {
    /** Reads T3's server config. */
    read: () => Promise<unknown>;
    /** Whether T3 can be asked now. */
    available: () => boolean;
    /** Hears when the list differs from the one before. */
    changed: () => void;
    now?: () => number;
}

export function createReportedModels({ read, available, changed, now = Date.now }: ReportedModelsDeps) {
    let models: ReportedModels = new Map();
    let pending: Promise<void> | undefined;
    let startedAt = -Infinity;
    let failed = false;

    const refresh = async () => {
        let next: ReportedModels | null = null;

        try {
            next = mergeReportedModels(models, await read());
        } catch {
            // The last good lists stay.
        }

        if (!next !== failed) {
            failed = !next;
            log(failed ? "can't read T3's model list; keeping the last one" : "read T3's model list");
        }

        if (!next || JSON.stringify([...next]) === JSON.stringify([...models])) return;

        models = next;
        changed();
    };

    return {
        list: () => models,
        /** Starts a read unless one runs, T3 can't be asked, or the last one started under a minute ago. */
        refresh(): Promise<void> | undefined {
            if (pending || !available() || now() - startedAt < REFRESH_MS) return pending;

            startedAt = now();
            pending = refresh().finally(() => {
                pending = undefined;
            });

            return pending;
        },
    };
}
