// Where T3 Code keeps its state, and what item stats read from its settings,
// read-only. The settings parts follow pingdotgg/t3code main at
// 7b89e29a6da8ce2dcb1ee1bb975f8ab0a440bbb6: apps/server/src/usage/UsageService.ts,
// claudeUsageReader, codexUsageReader, piUsageReader, openCodeUsageReader,
// museUsageReader (with MuseUsageHome's cached homes), AntigravityUsage,
// packages/provider-cursor/src/server/credentialStore.ts and
// apps/server/src/provider/ProviderCredentialStore.ts.
// Whether T3 Code runs follows main at 1c1050eb7fddeedb80cc624dcd834e2a04377b1c:
// apps/server/src/serverRuntimeState.ts.

import { isRecord } from '@lar-factory/shared';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

import { readJsonRecord } from '../json-file.ts';
import { loopTrace } from '../startup/loop-trace.ts';
import type { PriceOverride } from '../stats/usage-pricing.ts';

/** T3's state folder under the home folder. */
const userdata = (env: NodeJS.ProcessEnv): string => `${env.HOME ?? ''}/.t3/userdata`;

/** T3's database: `T3_STATE_DB`, or its usual place under the home folder. */
export function statsDbPath(env: NodeJS.ProcessEnv = process.env): string {
    return env.T3_STATE_DB || `${userdata(env)}/statev2.sqlite`;
}

/** T3's settings: `T3_SETTINGS`, or their usual place under the home folder. */
export function t3SettingsPath(env: NodeJS.ProcessEnv = process.env): string {
    return env.T3_SETTINGS || `${userdata(env)}/settings.json`;
}

/** T3's cached model manifest: `T3_MODEL_MANIFEST`, or `model-manifest.json` beside T3's settings. */
export function modelManifestPath(env: NodeJS.ProcessEnv = process.env): string {
    return env.T3_MODEL_MANIFEST || join(dirname(t3SettingsPath(env)), 'model-manifest.json');
}

/** T3's client settings, which hold the models the user hid: `T3_CLIENT_SETTINGS`, or `client-settings.json` beside T3's settings. */
export function clientSettingsPath(env: NodeJS.ProcessEnv = process.env): string {
    return env.T3_CLIENT_SETTINGS || join(dirname(t3SettingsPath(env)), 'client-settings.json');
}

/** T3's cached price table: `T3_USAGE_RATES`, or `usage-model-rates.json` beside T3's database, in T3's state dir. */
export function usageRatesPath(env: NodeJS.ProcessEnv = process.env): string {
    return env.T3_USAGE_RATES || join(dirname(statsDbPath(env)), 'usage-model-rates.json');
}

/** T3's environment id, which its thread links name: `T3_ENVIRONMENT_ID`, or `environment-id` in its userdata folder. */
export function environmentIdPath(env: NodeJS.ProcessEnv = process.env): string {
    return env.T3_ENVIRONMENT_ID || `${userdata(env)}/environment-id`;
}

/** The environment id in the file at `path`, trimmed; undefined when it is missing, blank or can't be read. */
export function readEnvironmentId(path: string): string | undefined {
    try {
        return readFileSync(path, 'utf8').trim() || undefined;
    } catch {
        return undefined;
    }
}

/** T3's runtime file, which its server writes on start and removes on stop: `T3_SERVER_RUNTIME`, or `server-runtime.json` in its userdata folder. */
export function serverRuntimePath(env: NodeJS.ProcessEnv = process.env): string {
    return env.T3_SERVER_RUNTIME || `${userdata(env)}/server-runtime.json`;
}

/** The origin T3's runtime file names, or an empty string while it names none. */
export function serverRuntimeOrigin(env: NodeJS.ProcessEnv = process.env): string {
    const origin = readJsonRecord(serverRuntimePath(env))?.origin;

    return typeof origin === 'string' ? origin : '';
}

/**
 * Whether T3 Code runs: the runtime file at `path` names a pid whose process is alive, as T3's
 * isProcessAlive checks it. `t3 thread start` needs that file; a crash can leave it behind, naming a dead pid.
 * On macOS this blocks the thread while T3 is busy, measured up to 134 ms with 0.1 ms of CPU, so a caller holding an open
 * subscription to this T3 asks the subscription instead: its socket closes when the process ends.
 */
export function t3Running(path: string): boolean {
    const pid = readJsonRecord(path)?.pid;

    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;

    try {
        loopTrace.span('t3 liveness', () => process.kill(pid, 0));

        return true;
    } catch (err) {
        // Signal 0 only asks whether the process exists; EPERM means it does, under another user.
        return (err as NodeJS.ErrnoException).code === 'EPERM';
    }
}

/** `~` and `~/…` under `home`, as T3's expandHomePath reads a configured path. */
export function expandHome(path: string, home: string): string {
    if (path === '~') return home;

    if (path.startsWith('~/')) return join(home, path.slice(2));

    return isAbsolute(path) ? path : resolve(home, path);
}

// Each built-in provider driver with local usage history.
const TRANSCRIPT_DRIVERS = new Set(['claudeAgent', 'codex', 'pi', 'opencode', 'muse', 'grok', 'antigravity'] as const);

export type TranscriptDriver = 'claudeAgent' | 'codex' | 'pi' | 'opencode' | 'muse' | 'grok' | 'antigravity';

/** A provider instance's local usage storage: its driver, primary home and any extra roots. */
interface InstanceHome {
    driver: TranscriptDriver;
    home: string;
    extraHomes?: readonly string[];
}

/** A Cursor provider instance's configured API key override, if any. */
interface CursorInstance {
    apiKey?: string;
}

/** What item stats read from T3's settings. */
export interface T3Settings {
    /** T3's state directory (`dirname(settingsPath)`). */
    stateDir: string;
    /** Each local usage provider instance's home(s), by instance id. */
    instanceHomes: Map<string, InstanceHome>;
    /** Each Cursor provider instance's configured `CURSOR_API_KEY` override, by instance id. */
    cursorInstances: Map<string, CursorInstance>;
    /** The user's prices by model. */
    priceOverrides: Record<string, PriceOverride>;
    /** The user's model aliases. */
    modelAliases: Record<string, string>;
}

/** T3's settings at `path`, with `~` standing for `home`; as if empty when they can't be read. */
export function readT3Settings(path: string, home: string): T3Settings {
    const settings = readJsonRecord(path);
    const stateDir = dirname(path);
    const museCachedHomes = readMuseCachedHomes(stateDir);

    return {
        stateDir,
        instanceHomes: instanceHomes(settings?.providerInstances, home, stateDir, museCachedHomes),
        cursorInstances: cursorInstances(settings?.providerInstances),
        priceOverrides: priceOverrides(settings?.usagePriceOverrides),
        modelAliases: modelAliases(settings?.usageModelAliases),
    };
}

/**
 * The unexpired Cursor API key from T3's stored sign-in credential file for `instanceId`, read-only.
 * Missing, malformed, or expired files return undefined without throwing.
 */
export function readStoredCursorApiKey(stateDir: string, instanceId: string, nowMs = Date.now()): string | undefined {
    const bindingHash = createHash('sha256').update(`6:cursor${instanceId}`).digest('hex');
    const stored = readJsonRecord(join(stateDir, 'secrets', `provider-auth-${bindingHash}.bin`));

    if (!stored || stored.version !== 1) return undefined;

    const { backendUrl, apiKey, createdAtMs, apiKeyExpiresAtMs, email } = stored;

    if (
        typeof backendUrl !== 'string' ||
        typeof apiKey !== 'string' ||
        typeof createdAtMs !== 'number' ||
        !Number.isFinite(createdAtMs) ||
        (apiKeyExpiresAtMs !== undefined &&
            (typeof apiKeyExpiresAtMs !== 'number' || !Number.isFinite(apiKeyExpiresAtMs))) ||
        (email !== undefined && typeof email !== 'string')
    ) {
        return undefined;
    }

    const key = apiKey.trim();

    if (!key) return undefined;

    return apiKeyExpiresAtMs === undefined || apiKeyExpiresAtMs > nowMs ? key : undefined;
}

const isTranscriptDriver = (driver: unknown): driver is TranscriptDriver =>
    typeof driver === 'string' && TRANSCRIPT_DRIVERS.has(driver as TranscriptDriver);

/** Reads T3's `usage-muse-home-cache-v1.json` in `stateDir`; returns empty when missing or unreadable. */
function readMuseCachedHomes(stateDir: string): string[] {
    const cache = readJsonRecord(join(stateDir, 'usage-muse-home-cache-v1.json'));

    if (!cache || cache.version !== 1 || !isRecord(cache.entries)) return [];

    return [
        ...new Set(
            Object.values(cache.entries).flatMap((value) =>
                typeof value === 'string' && value.trim() ? [value.trim()] : [],
            ),
        ),
    ];
}

function instanceEnvironment(raw: unknown): Record<string, string> {
    if (!Array.isArray(raw)) return {};

    const env: Record<string, string> = {};

    for (const entry of raw) {
        if (!isRecord(entry) || typeof entry.name !== 'string' || typeof entry.value !== 'string') continue;

        const name = entry.name.trim();

        if (name) env[name] = entry.value;
    }

    return env;
}

/** Tokenizes shell-like CLI arguments, handling single/double quotes and backslash escapes. */
function tokenizeCliArgs(input: string): string[] {
    const tokens: string[] = [];
    let current = '';
    let inToken = false;
    let quote: "'" | '"' | null = null;

    for (let i = 0; i < input.length; i++) {
        const ch = input[i]!;

        if (quote === "'") {
            if (ch === "'") quote = null;
            else current += ch;

            continue;
        }

        if (quote === '"') {
            if (ch === '"') quote = null;
            else if (ch === '\\' && i + 1 < input.length) current += input[++i]!;
            else current += ch;

            continue;
        }

        if (ch === '\\' && i + 1 < input.length) {
            current += input[++i]!;
            inToken = true;
        } else if (ch === "'" || ch === '"') {
            quote = ch;
            inToken = true;
        } else if (/\s/.test(ch)) {
            if (inToken) {
                tokens.push(current);
                current = '';
                inToken = false;
            }
        } else {
            current += ch;
            inToken = true;
        }
    }

    if (inToken) tokens.push(current);

    return tokens;
}

const PI_ARGS_WITH_VALUES = new Set([
    '--api-key',
    '--append-system-prompt',
    '--exclude-tools',
    '-xt',
    '--extension',
    '-e',
    '--model',
    '--models',
    '--name',
    '-n',
    '--prompt-template',
    '--provider',
    '--session-dir',
    '--skill',
    '--system-prompt',
    '--theme',
    '--thinking',
    '--tools',
    '-t',
    '--tui-mode',
    '--use-theme',
]);

/** Extracts Pi's `--session-dir` argument from `launchArgs`, matching T3's `piLaunchSessionDir`. */
function piLaunchSessionDir(launchArgs: string): string | undefined {
    const raw = tokenizeCliArgs(launchArgs);
    const args = raw.flatMap((arg) => {
        const eq = arg.indexOf('=');

        if (eq <= 0) return [arg];

        const option = arg.slice(0, eq);

        return PI_ARGS_WITH_VALUES.has(option) ? [option, arg.slice(eq + 1)] : [arg];
    });
    let sessionDir: string | undefined;

    for (let i = 0; i < args.length; i++) {
        const arg = args[i];

        if (arg === undefined || !PI_ARGS_WITH_VALUES.has(arg)) continue;

        i += 1;

        if (arg === '--session-dir') sessionDir = args[i] || undefined;
    }

    return sessionDir;
}

function makeInstanceHome(driver: TranscriptDriver, roots: readonly string[]): InstanceHome {
    const unique = [...new Set(roots)];
    const [primary, ...extra] = unique;

    return extra.length > 0 ? { driver, home: primary!, extraHomes: extra } : { driver, home: primary! };
}

function antigravityProfileRoot(stateDir: string, instanceId: string): string {
    const key = createHash('sha256').update(instanceId).digest('hex');

    return join(stateDir, 'providers', 'antigravity', key, 'antigravity-acp');
}

function resolveDriverHome(
    driver: TranscriptDriver,
    instanceId: string,
    home: string,
    stateDir: string,
    config: Record<string, unknown> | undefined,
    env: Record<string, string>,
    museCachedHomes: readonly string[],
): InstanceHome {
    const configuredHome = typeof config?.homePath === 'string' ? config.homePath.trim() : '';

    switch (driver) {
        case 'claudeAgent': {
            const envDir = env.CLAUDE_CONFIG_DIR?.trim();

            return {
                driver,
                home: configuredHome
                    ? expandHome(configuredHome, home)
                    : envDir
                      ? expandHome(envDir, home)
                      : join(home, '.claude'),
            };
        }
        case 'codex': {
            const envHome = config?.setupMode !== 'managed' ? env.CODEX_HOME?.trim() : undefined;

            return {
                driver,
                home: configuredHome
                    ? expandHome(configuredHome, home)
                    : envHome
                      ? expandHome(envHome, home)
                      : join(home, '.codex'),
            };
        }
        case 'pi': {
            const launchHome = (process.platform === 'win32' ? env.USERPROFILE : env.HOME) || home;
            const sessionDirEnv = env.PI_CODING_AGENT_SESSION_DIR?.trim();
            const agentDirEnv = env.PI_CODING_AGENT_DIR?.trim();
            const defaultDir = sessionDirEnv
                ? expandHome(sessionDirEnv, launchHome)
                : join(
                      agentDirEnv ? expandHome(agentDirEnv, launchHome) : join(launchHome, '.pi', 'agent'),
                      'sessions',
                  );
            const launchArg =
                typeof config?.launchArgs === 'string' ? piLaunchSessionDir(config.launchArgs) : undefined;
            const launchDir = launchArg ? expandHome(launchArg, launchHome) : undefined;

            return makeInstanceHome(
                driver,
                launchDir && isAbsolute(launchDir) ? [launchDir, defaultDir] : [defaultDir],
            );
        }
        case 'opencode': {
            const envDirs = env.OPENCODE_DATA_DIR?.split(',')
                .map((v) => v.trim())
                .filter(Boolean)
                .map((v) => expandHome(v, home));

            if (envDirs && envDirs.length > 0) return makeInstanceHome(driver, envDirs);

            const dataHome = env.XDG_DATA_HOME?.trim();
            const base = dataHome && isAbsolute(dataHome) ? dataHome : join(home, '.local', 'share');

            return { driver, home: join(base, 'opencode') };
        }
        case 'muse': {
            if (configuredHome) return { driver, home: expandHome(configuredHome, home) };

            const envHome = env.MUSE_HOME?.trim();

            if (envHome) return { driver, home: expandHome(envHome, home) };

            const roots =
                museCachedHomes.length > 0 ? [...museCachedHomes, join(home, '.muse')] : [join(home, '.muse')];

            return makeInstanceHome(driver, roots);
        }
        case 'grok': {
            const envHome = env.GROK_HOME?.trim();

            return { driver, home: envHome ? expandHome(envHome, home) : join(home, '.grok') };
        }
        case 'antigravity': {
            const configured = env.ANTIGRAVITY_DATA_DIR?.split(',')
                .map((v) => v.trim())
                .filter(Boolean)
                .map((v) => expandHome(v, home));
            const dataRoots =
                configured && configured.length > 0
                    ? configured
                    : [
                          ...['antigravity', 'antigravity-cli', 'antigravity-ide', 'antigravity-backup'].map((name) =>
                              join(home, '.gemini', name),
                          ),
                          join(home, '.config', 'antigravity'),
                      ];

            return makeInstanceHome(driver, [...dataRoots, antigravityProfileRoot(stateDir, instanceId)]);
        }
    }
}

/**
 * Each local usage provider instance's home(s), matching T3's usage readers. Built-in
 * instances are populated with their defaults even when settings don't list them or can't be read.
 */
function instanceHomes(
    instances: unknown,
    home: string,
    stateDir: string,
    museCachedHomes: readonly string[],
): Map<string, InstanceHome> {
    const homes = new Map<string, InstanceHome>();

    for (const driver of TRANSCRIPT_DRIVERS) {
        homes.set(driver, resolveDriverHome(driver, driver, home, stateDir, undefined, {}, museCachedHomes));
    }

    if (!isRecord(instances)) return homes;

    for (const [id, instance] of Object.entries(
        instances as Record<string, { driver?: unknown; config?: unknown; environment?: unknown } | null>,
    )) {
        const driver = instance?.driver;

        if (!isTranscriptDriver(driver)) continue;

        const config = isRecord(instance?.config) ? instance.config : undefined;
        const env = instanceEnvironment(instance?.environment);

        homes.set(id, resolveDriverHome(driver, id, home, stateDir, config, env, museCachedHomes));
    }

    return homes;
}

/**
 * Each Cursor provider instance with any configured `CURSOR_API_KEY` environment override.
 * The built-in `cursor` instance is always present even when settings omit it or can't be read.
 */
function cursorInstances(instances: unknown): Map<string, CursorInstance> {
    const result = new Map<string, CursorInstance>([['cursor', {}]]);

    if (!isRecord(instances)) return result;

    for (const [id, instance] of Object.entries(
        instances as Record<string, { driver?: unknown; environment?: unknown } | null>,
    )) {
        if (instance?.driver !== 'cursor') continue;

        const apiKey = instanceEnvironment(instance.environment).CURSOR_API_KEY?.trim();

        result.set(id, apiKey ? { apiKey } : {});
    }

    return result;
}

const isPrice = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;

/** The settings' `usagePriceOverrides`, keeping each entry T3's settings schema accepts. */
function priceOverrides(value: unknown): Record<string, PriceOverride> {
    if (!isRecord(value)) return {};

    return Object.fromEntries(
        Object.entries(value).flatMap(([model, price]): [string, PriceOverride][] => {
            if (
                !model.trim() ||
                !isRecord(price) ||
                !isPrice(price.inputCostPerMillionTokens) ||
                !isPrice(price.outputCostPerMillionTokens)
            )
                return [];

            const { cacheReadCostPerMillionTokens: read, cacheWriteCostPerMillionTokens: write } = price;

            if ((read !== undefined && !isPrice(read)) || (write !== undefined && !isPrice(write))) return [];

            return [
                [
                    model.trim(),
                    {
                        inputCostPerMillionTokens: price.inputCostPerMillionTokens,
                        outputCostPerMillionTokens: price.outputCostPerMillionTokens,
                        ...(read === undefined ? {} : { cacheReadCostPerMillionTokens: read }),
                        ...(write === undefined ? {} : { cacheWriteCostPerMillionTokens: write }),
                    },
                ],
            ];
        }),
    );
}

/** The settings' `usageModelAliases`, trimmed, keeping the non-empty ones. */
function modelAliases(value: unknown): Record<string, string> {
    if (!isRecord(value)) return {};

    return Object.fromEntries(
        Object.entries(value).flatMap(([model, target]): [string, string][] =>
            typeof target === 'string' && model.trim() && target.trim() ? [[model.trim(), target.trim()]] : [],
        ),
    );
}
