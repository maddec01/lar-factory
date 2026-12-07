// The model choices Start offers, from T3 Code's settings and the provider list T3 reports, read-only. An instance T3
// hasn't reported yet falls back to T3's cached model manifest.
// Only instance ids, display names, model slugs, names and efforts
// leave this file: the settings may hold secrets. Which instances are enabled and
// what they're called follow pingdotgg/t3code main at 7b89e29a6da8ce2dcb1ee1bb975f8ab0a440bbb6:
// resolveProviderInstanceEnabled in packages/contracts/src/settings.ts,
// PROVIDER_DISPLAY_NAMES in packages/contracts/src/model.ts,
// deriveProviderInstanceConfigMap in apps/server/src/provider/ProviderInstanceRegistryHydration.ts
// and resolveProviderInstanceDisplayName in packages/client-runtime/src/state/providerInstanceDisplay.ts.
// The project's effective default follows pingdotgg/t3code main at 7b89e29a6da8ce2dcb1ee1bb975f8ab0a440bbb6:
// resolveProjectOverrides in packages/shared/src/projectSettings.ts and
// resolveProjectProviderInstanceEnabled in packages/contracts/src/settings.ts.

import { isRecord, offers } from '@lar-factory/shared';
import type {
    ModelChoice,
    ModelGroup,
    ModelNames,
    ModelOption,
    ModelSelection,
    ModelSelectionOption,
} from '@lar-factory/shared';

import { readJsonRecord } from '../json-file.ts';
import { manifestEfforts } from './model-efforts.ts';
import type { KnownModel, ReportedModels } from './reported-models.ts';
import { shortModelName } from './short-model-name.ts';
import { projectDefaultSelection, readT3Db } from './t3-db.ts';
import { statsDbPath, t3SettingsPath } from './t3-settings.ts';

/** Each driver's name in T3 (PROVIDER_DISPLAY_NAMES). */
const DRIVER_NAMES: Record<string, string> = {
    antigravity: 'Antigravity',
    codex: 'Codex',
    claudeAgent: 'Claude',
    cursor: 'Grok Build',
    grok: 'Grok Build (legacy ACP)',
    fx: 'fx',
    kiro: 'Kiro',
    muse: 'Muse Code',
    acpRegistry: 'ACP Registry',
    pi: 'Pi',
    opencode: 'OpenCode',
};

/** Drivers whose settings default to off (DEFAULT_DISABLED_PROVIDER_DRIVERS). */
const DISABLED_BY_DEFAULT = new Set(['cursor', 'fx', 'kiro', 'muse', 'pi', 'opencode', 'antigravity']);

/** Built-in instances (id = driver) that are on while the settings don't list them; the others are off. */
const BUILT_IN_ENABLED = ['codex', 'claudeAgent'];

interface Instance {
    id: string;
    driver: string;
    displayName?: unknown;
    enabled?: unknown;
    config?: unknown;
}

/** Where the model choices come from: T3's files, and the provider list the board last read from T3. */
export interface ModelSources {
    settings: string;
    manifest: string;
    clientSettings: string;
    reported: ReportedModels;
}

export interface ModelChoices {
    groups: ModelGroup[];
    names: ModelNames[];
}

/**
 * "T3 Project default" aside, the choices Start offers: each enabled provider instance with the models T3 reports for
 * it, without those T3 marks legacy or the user hid, then its custom models. None when the settings can't be read.
 * `names` also names the models that aren't offered.
 */
export function loadModelChoices(sources: ModelSources): ModelChoices {
    const settings = readJsonRecord(sources.settings);

    if (!settings) return { groups: [], names: [] };

    const manifest = readManifest(sources.manifest);
    const preferences = readJsonRecord(sources.clientSettings)?.providerModelPreferences;
    const groups: ModelGroup[] = [];
    const names: ModelNames[] = [];

    for (const instance of withReported(instances(settings), sources.reported)) {
        const catalog = catalogOf(instance, manifest, sources.reported);
        const custom = customModels(instance.config, catalog, instance.driver);
        const renamed = new Map(custom.filter(({ named }) => named).map(({ option }) => [option.slug, option.label]));
        const models = uniqueBySlug([
            ...currentModels(catalog, instance.driver, hiddenModels(preferences, instance.id)),
            ...custom.map(({ option }) => option),
        ]).map((model) => ({ ...model, label: renamed.get(model.slug) ?? model.label }));

        const known = [...catalog.known, ...catalog.retired].map((model) => ({
            ...model,
            label: renamed.get(model.slug) ?? knownLabel(model, instance.driver),
        }));

        if (enabled(instance) && models.length)
            groups.push({ instanceId: instance.id, name: displayName(instance), models });

        names.push({
            instanceId: instance.id,
            models: uniqueBySlug([
                ...models.map(({ slug, label }) => ({ slug, label })),
                ...known.map(({ slug, label }) => ({ slug, label })),
                ...known.flatMap(({ aliases, label }) => aliases.map((slug) => ({ slug, label }))),
            ]),
        });
    }

    return { groups, names };
}

/** Whether the instance may offer models the board can't know yet: T3 hasn't reported its list, or the settings can't say it is off. */
export function awaitsModels({ settings: path, reported }: ModelSources, instanceId: string): boolean {
    const settings = readJsonRecord(path);

    if (!settings) return true;

    const instance = instances(settings).find(({ id }) => id === instanceId);

    return !!instance && enabled(instance) && !reported.get(instanceId)?.good;
}

/** The offered choice `input` names, or null when it names none (or anything else). */
export function findModelChoice(groups: readonly ModelGroup[], input: unknown): ModelChoice | null {
    if (!isRecord(input) || Object.keys(input).length !== 2) return null;

    const { instanceId, model } = input;

    if (typeof instanceId !== 'string' || typeof model !== 'string') return null;

    const choice = { instanceId, model };

    return offers(groups, choice) ? choice : null;
}

/** What T3 gives a new thread in a project: its default model selection, null when it has none or it can't be read, and its runtime mode. */
export interface ProjectDefaults {
    selection: ModelSelection | null;
    runtimeMode: string;
}

/** T3's own fallback, not a factory policy: providerPolicy.ts at 7ae21bf1 (ADR 0004). */
const DEFAULT_RUNTIME_MODE = 'full-access';

/** The project's defaults from T3's `settings`. `projectRow` reads the database's selection, which T3 ignores once settings are folded. */
export function effectiveDefaults(
    settings: Record<string, unknown>,
    projectId: string,
    projectRow: () => unknown,
): ProjectDefaults {
    const overrides = isRecord(settings.projectSettingsOverrides)
        ? settings.projectSettingsOverrides[projectId]
        : undefined;
    const stored = isRecord(overrides) ? overrides : {};
    const runtimeMode =
        ([stored.defaultRuntimeMode, settings.defaultRuntimeMode].find((mode) => typeof mode === 'string') as
            | string
            | undefined) ?? DEFAULT_RUNTIME_MODE;
    let row: unknown;

    if (settings.projectSettingsFolded !== true && stored.defaultModelSelection === undefined) {
        try {
            row = projectRow();
        } catch {
            return { selection: null, runtimeMode };
        }
    }

    const override = stored.defaultModelSelection === undefined ? (row ?? undefined) : stored.defaultModelSelection;

    // T3 skips an override on an instance disabled here. A null override clears the default.
    if (override === null) return { selection: null, runtimeMode };

    const selection = parseSelection(override);
    const chosen =
        selection && instanceEnabled(settings, stored, selection.instanceId)
            ? selection
            : parseSelection(settings.defaultModelSelection);

    return { selection: chosen, runtimeMode };
}

/** A project's defaults from T3's settings file and database, or null when the settings can't be read. */
export function projectDefaults(
    projectId: string,
    settingsPath = t3SettingsPath(),
    dbPath = statsDbPath(),
): ProjectDefaults | null {
    const settings = readJsonRecord(settingsPath);

    return (
        settings &&
        effectiveDefaults(settings, projectId, () => readT3Db(dbPath, (db) => projectDefaultSelection(db, projectId)))
    );
}

/** What a launch sends for `choice`: the default's options when it names the default's instance and model, else none, as options belong to one model. */
export function launchSelection(choice: ModelChoice, selection: ModelSelection | null): ModelSelection {
    const same = selection?.instanceId === choice.instanceId && selection.model === choice.model;

    return same && selection.options?.length ? { ...choice, options: selection.options } : choice;
}

/** Only the instance, model and option ids and values: the settings may hold secrets. */
export function parseSelection(value: unknown): ModelSelection | null {
    if (!isRecord(value) || typeof value.instanceId !== 'string' || typeof value.model !== 'string') return null;

    const options = (Array.isArray(value.options) ? value.options : []).flatMap((option): ModelSelectionOption[] =>
        isRecord(option) &&
        typeof option.id === 'string' &&
        (typeof option.value === 'string' || typeof option.value === 'boolean')
            ? [{ id: option.id, value: option.value }]
            : [],
    );

    return { instanceId: value.instanceId, model: value.model, ...(options.length ? { options } : {}) };
}

/** The project's own switch for an instance, then the settings', then whether it is a built-in one. */
function instanceEnabled(
    settings: Record<string, unknown>,
    stored: Record<string, unknown>,
    instanceId: string,
): boolean {
    const listed = instances(settings).find((instance) => instance.id === instanceId);

    if (listed?.driver === 'grok') return false;

    const here = isRecord(stored.providerInstances) ? stored.providerInstances[instanceId] : undefined;

    if (isRecord(here) && typeof here.enabled === 'boolean') return here.enabled;

    return listed ? enabled(listed) : false;
}

/** The manifest inside T3's cached model list, or null when it can't be read. */
function readManifest(path: string): Record<string, unknown> | null {
    const manifest = readJsonRecord(path)?.manifest;

    return isRecord(manifest) ? manifest : null;
}

/** The settings' instances, then each built-in instance they don't list. */
function instances(settings: Record<string, unknown>): Instance[] {
    const listed = isRecord(settings.providerInstances) ? settings.providerInstances : {};
    const configured = Object.entries(listed).flatMap(([id, value]): Instance[] =>
        isRecord(value) && typeof value.driver === 'string' ? [{ ...value, id, driver: value.driver }] : [],
    );
    const builtIn = BUILT_IN_ENABLED.filter((id) => !Object.hasOwn(listed, id)).map((id) => ({
        id,
        driver: id,
        enabled: true,
    }));

    return [...configured, ...builtIn];
}

function enabled(instance: Instance): boolean {
    if (instance.driver === 'grok') return false;

    const configEnabled =
        isRecord(instance.config) && typeof instance.config.enabled === 'boolean' ? instance.config.enabled : undefined;

    if (instance.enabled === false || configEnabled === false) return false;

    return typeof instance.enabled === 'boolean'
        ? instance.enabled
        : (configEnabled ?? !DISABLED_BY_DEFAULT.has(instance.driver));
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const humanize = (slug: string) =>
    slug
        .replace(/([a-z])([A-Z])/g, '$1 $2')
        .replace(/[_-]+/g, ' ')
        .trim()
        .replace(/\b\w/g, (char) => char.toUpperCase());

/** Name the provider and its account together; instance ids remain stable launch targets. */
function displayName(instance: Instance): string {
    const named = typeof instance.displayName === 'string' ? instance.displayName.trim() : '';
    const provider = DRIVER_NAMES[instance.driver] ?? humanize(instance.driver);
    const suffix =
        instance.id === instance.driver
            ? ''
            : humanize(instance.id.replace(new RegExp(`^${escapeRegExp(instance.driver)}[_-]?`), ''));
    const account =
        named && named !== provider
            ? named.replace(new RegExp(`^${escapeRegExp(provider)}[ ·:-]+`, 'i'), '')
            : suffix || 'Default';

    return `${provider} · ${account}`;
}

/** The instances and, for their models' names, any T3 reports that the settings don't list. */
function withReported(listed: Instance[], reported: ReportedModels): Instance[] {
    const ids = new Set(listed.map(({ id }) => id));

    return [
        ...listed,
        ...[...reported].flatMap(([id, { driver }]) => (ids.has(id) ? [] : [{ id, driver, enabled: false }])),
    ];
}

/** What an instance's models are called and which are current. */
interface Catalog {
    /** Its known models, by which custom entries resolve. */
    known: KnownModel[];
    /** The current models, hidden ones included. */
    current: string[];
    /** The custom models T3 reports. */
    custom: KnownModel[];
    /** Models only the manifest still names. */
    retired: KnownModel[];
}

/** From T3's list once it has a good one, else from the manifest. */
function catalogOf(instance: Instance, manifest: Record<string, unknown> | null, reported: ReportedModels): Catalog {
    const list = reported.get(instance.id);
    const cached = manifestModels(manifest, instance.driver);

    if (list && (list.good || !enabled(instance))) {
        const known = list.models.filter((model) => !model.custom);

        return {
            known,
            current: known.filter((model) => !model.legacy).map((model) => model.slug),
            custom: list.models.filter((model) => model.custom),
            retired: cached,
        };
    }

    const current = isRecord(manifest?.currentModels) ? manifest.currentModels[instance.driver] : undefined;

    return {
        known: cached,
        current: (Array.isArray(current) ? current : []).filter(
            (slug): slug is string => typeof slug === 'string' && slug.trim() !== '',
        ),
        custom: [],
        retired: list?.models.filter((model) => !model.custom) ?? [],
    };
}

function manifestModels(manifest: Record<string, unknown> | null, driver: string): KnownModel[] {
    const provider = isRecord(manifest?.providers) ? manifest.providers[driver] : undefined;
    const models = isRecord(provider) && Array.isArray(provider.models) ? provider.models.filter(isRecord) : [];

    return models.flatMap((model): KnownModel[] =>
        typeof model.slug === 'string' && model.slug.trim()
            ? [
                  {
                      slug: model.slug,
                      name: typeof model.name === 'string' && model.name.trim() ? model.name : slugName(model.slug),
                      ...(typeof model.shortName === 'string' && model.shortName.trim()
                          ? { shortName: model.shortName }
                          : {}),
                      aliases: Array.isArray(model.aliases)
                          ? model.aliases.filter((alias) => typeof alias === 'string')
                          : [],
                      legacy: model.status === 'legacy',
                      custom: false,
                      efforts: manifestEfforts(provider, model),
                  },
              ]
            : [],
    );
}

const slugName = (slug: string) =>
    humanize(slug)
        .replace(/^Gpt\b/, 'GPT')
        .replace(/(\d)[ -](\d)/g, '$1.$2');

const knownLabel = (model: KnownModel, driver: string) => model.shortName ?? shortModelName(model.name, driver);

/** Resolve aliases before deduplication and retain context variants as distinct choices. */
function modelOption(slug: string, catalog: Catalog, driver: string, customName?: string): ModelOption {
    const exact = catalog.known.find((model) => model.slug === slug);
    const context = exact ? undefined : slug.match(/\[(\d+[mk])\]$/i)?.[1];
    const base = exact ? slug : slug.replace(/\[\d+[mk]\]$/i, '');
    const match =
        exact ??
        catalog.known.find((model) => model.slug === base || model.aliases.includes(base)) ??
        catalog.retired.find((model) => model.slug === base);
    const name = customName ?? (match ? knownLabel(match, driver) : shortModelName(slugName(base), driver));
    const resolved = (match?.slug ?? base) + (context ? `[${context.toLowerCase()}]` : '');
    const efforts = (catalog.custom.find((model) => model.slug === slug) ?? match)?.efforts ?? [];

    return {
        ...(efforts.length ? { efforts } : {}),
        slug: resolved,
        label: name + (context && !customName && !/context/i.test(name) ? ` · ${context.toUpperCase()} context` : ''),
    };
}

/** `hiddenModels` per instance in T3's `client-settings.json`. */
function hiddenModels(preferences: unknown, instanceId: string): ReadonlySet<unknown> {
    const instance = isRecord(preferences) ? preferences[instanceId] : undefined;

    return new Set(isRecord(instance) && Array.isArray(instance.hiddenModels) ? instance.hiddenModels : []);
}

function currentModels(catalog: Catalog, driver: string, hidden: ReadonlySet<unknown>): ModelOption[] {
    return catalog.current.filter((slug) => !hidden.has(slug)).map((slug) => modelOption(slug, catalog, driver));
}

/** The instance's custom models, by slug: T3 takes a slug or `{ slug, name }`. `named` when the user named it. */
function customModels(config: unknown, catalog: Catalog, driver: string): { option: ModelOption; named: boolean }[] {
    const entries = isRecord(config) && Array.isArray(config.customModels) ? config.customModels : [];

    return entries.flatMap((entry) => {
        const slug = isRecord(entry) ? entry.slug : entry;

        if (typeof slug !== 'string' || !slug.trim()) return [];

        const given = isRecord(entry) && typeof entry.name === 'string' ? entry.name.trim() : '';
        const name = given && given !== slug.trim() ? given : undefined;

        return [{ option: modelOption(slug.trim(), catalog, driver, name), named: name !== undefined }];
    });
}

function uniqueBySlug<T extends { slug: string }>(models: T[]): T[] {
    return models.filter((model, i) => models.findIndex((m) => m.slug === model.slug) === i);
}
