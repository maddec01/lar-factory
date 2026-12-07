// Token usage from Antigravity (Gemini) conversation SQLite/protobuf stores, counted
// as T3 Code's usage page counts it. Ported from pingdotgg/t3code main at
// 7b89e29a6da8ce2dcb1ee1bb975f8ab0a440bbb6:
// - apps/server/src/provider/Drivers/antigravityUsageReader.ts (`antigravityRateModel`,
//   protobuf/SQLite parsing, model learning, union-find deduplication, database caching);
// - apps/server/src/provider/Drivers/AntigravityUsage.ts (`conversations/` directory
//   resolution and root canonicalization).
// Every read fails soft: a missing, unreadable, or corrupt store only leaves its records out.

import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createReadTrace } from './read-trace.ts';
import type { ReadTrace } from './read-trace.ts';
import type { SessionTranscripts } from './transcript-usage.ts';
import { recordTokens } from './usage-record.ts';
import type { UsageRecord } from './usage-record.ts';

type FieldValue = number | bigint | Uint8Array;
type Fields = Map<number, FieldValue[]>;

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
const STAT_CONCURRENCY = 32;
/** Batch rows while capping per-page blob bytes so multi-MB rows cannot stall the event loop. */
const GENERATION_PAGE_ROWS = 1;
const STEP_PAGE_ROWS = 256;

const ROOT_FIELDS: ReadonlySet<number> = new Set([1]);
const GEN_FIELDS: ReadonlySet<number> = new Set([3, 4, 9, 17, 19, 21]);
const STEP_FIELDS: ReadonlySet<number> = new Set([1, 8, 9, 24, 28]);
const STEP_MODEL_FIELDS: ReadonlySet<number> = new Set([1, 8, 12]);
const USAGE_FIELDS: ReadonlySet<number> = new Set([1, 2, 3, 4, 5, 7, 9, 10, 11, 12]);
const RETRY_FIELDS: ReadonlySet<number> = new Set([2]);
const TIME_WRAPPER_FIELDS: ReadonlySet<number> = new Set([4]);
const TIMESTAMP_FIELDS: ReadonlySet<number> = new Set([1, 2]);
const TRAJECTORY_FIELDS: ReadonlySet<number> = new Set([2]);

function fields(bytes: Uint8Array, wanted?: ReadonlySet<number>): Fields {
    let offset = 0;
    const result: Fields = new Map();
    const varint = () => {
        const first = bytes[offset++];

        if (first === undefined) throw new Error('Invalid Antigravity protobuf varint');

        if (first < 128) return first;

        let value = BigInt(first & 127);

        for (let shift = 7n; shift < 70n; shift += 7n) {
            const byte = bytes[offset++];

            if (byte === undefined || (shift === 63n && byte > 1)) {
                throw new Error('Invalid Antigravity protobuf varint');
            }

            value |= BigInt(byte & 127) << shift;

            if (byte < 128) {
                return value > BigInt(Number.MAX_SAFE_INTEGER) ? value : Number(value);
            }
        }

        throw new Error('Invalid Antigravity protobuf varint');
    };

    while (offset < bytes.length) {
        const tag = varint();

        if (typeof tag !== 'number') throw new Error('Invalid protobuf field');

        const number = Math.floor(tag / 8);
        const wire = tag % 8;

        if (number === 0) throw new Error('Invalid protobuf field');

        let value: FieldValue;

        if (wire === 0) {
            value = varint();
        } else if (wire === 1 || wire === 5 || wire === 2) {
            const length = wire === 2 ? varint() : wire === 1 ? 8 : 4;

            if (typeof length !== 'number') throw new Error('Invalid protobuf field length');

            if (length > bytes.length - offset) throw new Error('Truncated protobuf field');

            if (wire !== 2 || (wanted !== undefined && !wanted.has(number))) {
                offset += length;
                continue;
            }

            value = bytes.subarray(offset, offset + length);
            offset += length;
        } else {
            throw new Error('Unsupported protobuf wire type');
        }

        if (wanted !== undefined && !wanted.has(number)) continue;

        const entries = result.get(number);

        if (entries === undefined) result.set(number, [value]);
        else entries.push(value);
    }

    return result;
}

const numberAt = (value: Fields, key: number) => {
    const entry = value.get(key)?.[0];

    return typeof entry === 'number' ? entry : 0;
};

const bytesAt = (value: Fields, key: number) => {
    const entry = value.get(key)?.[0];

    return entry instanceof Uint8Array ? entry : undefined;
};

const nested = (value: Fields, key: number, wanted?: ReadonlySet<number>) => {
    const bytes = bytesAt(value, key);

    return bytes === undefined ? new Map<number, FieldValue[]>() : fields(bytes, wanted);
};

const textAt = (value: Fields, key: number) => {
    const bytes = bytesAt(value, key);

    return bytes === undefined ? '' : utf8Decoder.decode(bytes).trim();
};

const timestamp = (value: Fields) => {
    const seconds = numberAt(value, 1);

    return seconds > 0 ? seconds * 1000 + Math.floor(numberAt(value, 2) / 1_000_000) : null;
};

// Offline fallback for records without names. New names are learned from the scanned metadata.
// Cross-checked against ccusage's Antigravity parser and mrexodia/agent-cost-dashboard.
const MODEL_IDS: Record<number, string> = {
    246: 'gemini-2.5-pro',
    312: 'gemini-2.5-flash',
    313: 'gemini-2.5-flash-thinking',
    329: 'gemini-2.5-flash-thinking',
    330: 'gemini-2.5-flash-lite',
    281: 'claude-sonnet-4',
    282: 'claude-sonnet-4',
    290: 'claude-opus-4',
    291: 'claude-opus-4',
    333: 'claude-sonnet-4-5',
    334: 'claude-sonnet-4-5',
    340: 'claude-haiku-4-5',
    341: 'claude-haiku-4-5',
    342: 'gpt-oss-120b-medium',
    1026: 'claude-opus-4-6',
    1035: 'claude-sonnet-4-6',
    1016: 'gemini-3.1-pro',
    1036: 'gemini-3.1-pro',
    1037: 'gemini-3.1-pro',
    1018: 'gemini-3-flash-preview',
    1084: 'gemini-3-flash-preview',
    1047: 'gemini-3-flash-preview',
    1020: 'gemini-3.5-flash-medium',
    1021: 'gemini-3.1-flash-image',
    1050: 'gemini-3.1-flash-lite',
    1071: 'gemini-3.6-flash-high',
    1072: 'gemini-3.6-flash-medium',
    1073: 'gemini-3.6-flash-low',
    1132: 'gemini-3.5-flash-high',
    1133: 'gemini-3.5-flash-high',
    1187: 'gemini-3.5-flash-extra-low',
    1196: 'gemini-3.6-flash',
    1266: 'gemini-3.6-flash',
    1298: 'gemini-3.7-flash-high',
    1299: 'gemini-3.7-flash-medium',
    1300: 'gemini-3.7-flash-low',
    1301: 'gemini-3.7-flash-tiered',
    1318: 'gemini-3.8-flash-high',
    1319: 'gemini-3.8-flash-medium',
    1320: 'gemini-3.8-flash-low',
    1322: 'gemini-3.8-flash-tiered',
    1402: 'claude-opus-5-5',
    1417: 'gemini-4-argon',
    1418: 'gemini-4-argon',
    1419: 'gemini-4-argon',
    1427: 'gemini-4-carbon',
    1437: 'gemini-4-carbon',
    1525: 'gemini-4-hydrogen',
    1526: 'gemini-4-hydrogen',
    1527: 'gemini-4-hydrogen',
    1532: 'gemini-4-neon',
    1533: 'gemini-4-neon',
    1537: 'gemini-pro-orchestrator-neon',
    1667: 'gemini-pro-orchestrator',
    1669: 'gemini-4-hydrogen-orchestrator',
    1681: 'gemini-pro-orchestrator-argon',
};

/** Effort and routing variants share the base model's price. */
export function antigravityRateModel(model: string): string {
    const base = model.replace(
        /-(?:extra-low|low|medium|high|tiered|control|thinking|agent|orchestrator|trial|n|r)$/,
        '',
    );

    return /^gemini-3-flash-(?:agent(?:-[ab])?|[ab])$/.test(model)
        ? 'gemini-3.5-flash'
        : model === 'gemini-3.7-flash-safety-le'
          ? 'gemini-3.7-flash'
          : model === 'gemini-pro-orchestrator-neon'
            ? 'gemini-4-neon'
            : model === 'gemini-pro-orchestrator-argon' || model === 'gemini-pro-orchestrator-g1-pro'
              ? 'gemini-4-argon'
              : model === 'gemini-pro-orchestrator'
                ? 'gemini-4-carbon'
                : base === 'gemini-3-flash'
                  ? 'gemini-3-flash-preview'
                  : base;
}

function withRateModel(record: UsageRecord): UsageRecord {
    const rateModel = antigravityRateModel(record.model);

    return rateModel === record.model ? record : { ...record, rateModel };
}

function modelName(name: string): string {
    if (!name) return '';

    const normalized = name
        .toLowerCase()
        .replace(/\s*\(([^)]*)\)\s*$/, '-$1')
        .replace(/\s+/g, '-');

    if (normalized.startsWith('claude-')) {
        return normalized.replace(/^claude-(\d+(?:\.\d+)?)-(sonnet|opus|haiku)/, 'claude-$2-$1').replaceAll('.', '-');
    }

    return normalized;
}

function isConcreteModel(model: string): boolean {
    return (
        /^(?:gemini-\d|claude-(?:sonnet|opus|haiku)-\d|gpt-)/.test(model) &&
        !/^gemini-3-flash-(?:agent(?:-[ab])?|[ab])$/.test(model)
    );
}

function rememberModel(models: Map<number, string | null>, id: number, model: string | null) {
    const previous = models.get(id);

    if (previous === undefined) {
        models.set(id, model);
    } else if (
        previous !== model &&
        (previous === null || model === null || antigravityRateModel(previous) !== antigravityRateModel(model))
    ) {
        models.set(id, null);
    }
}

interface Metadata {
    model: string;
    modelId: number;
    timestampMs: number | null;
    usages: Fields[];
}

function metadata(bytes: Uint8Array, step: boolean): Metadata {
    const root = fields(bytes, step ? STEP_FIELDS : ROOT_FIELDS);

    if (!step && bytesAt(root, 1) === undefined) {
        throw new Error('Missing Antigravity generation metadata');
    }

    const data = step ? root : nested(root, 1, GEN_FIELDS);
    const model = step ? nested(data, 24, STEP_MODEL_FIELDS) : data;
    const usage = bytesAt(data, step ? 9 : 4);
    // Copy the usage bytes: subarrays kept in usages would hold each row's whole blob alive.
    const primaryUsage = usage === undefined ? undefined : fields(usage.slice(), USAGE_FIELDS);
    const usages = primaryUsage === undefined ? [] : [primaryUsage];

    for (const retry of data.get(step ? 28 : 17) ?? []) {
        if (!(retry instanceof Uint8Array)) throw new Error('Invalid retry metadata');

        const retryUsage = bytesAt(fields(retry, RETRY_FIELDS), 2);

        if (retryUsage !== undefined) usages.push(fields(retryUsage.slice(), USAGE_FIELDS));
    }

    const names = [textAt(model, step ? 12 : 19), textAt(model, step ? 8 : 21)].map(modelName);

    return {
        model: names.find(isConcreteModel) ?? names.find((name) => name && !/^model[_-]/.test(name)) ?? '',
        modelId: numberAt(model, step ? 1 : 3) || (primaryUsage === undefined ? 0 : numberAt(primaryUsage, 1)),
        timestampMs: step
            ? (timestamp(nested(data, 8, TIMESTAMP_FIELDS)) ?? timestamp(nested(data, 1, TIMESTAMP_FIELDS)))
            : timestamp(nested(nested(data, 9, TIME_WRAPPER_FIELDS), 4, TIMESTAMP_FIELDS)),
        usages,
    };
}

function blob(value: unknown): Uint8Array {
    if (!(value instanceof Uint8Array)) throw new Error('Invalid Antigravity metadata blob');

    return value;
}

interface UsageCandidate {
    record: UsageRecord;
    modelId: number;
    modelQuality: number;
    keys: readonly string[];
    timestampQuality: number;
}

type AntigravityDatabaseData = {
    candidates: UsageCandidate[];
    models: Map<number, string | null>;
} | null;

function usageCandidates(
    sessionId: string,
    generations: readonly { idx: number; entry: Metadata }[],
    steps: readonly { idx: number; entry: Metadata }[],
    trajectoryTimestamp: number | null,
    fallbackTimestamp: number,
): UsageCandidate[] {
    const records: UsageCandidate[] = [];
    const generationModels = new Map(generations.map(({ idx, entry }) => [idx, entry]));

    for (const [source, entries] of [
        ['step', steps],
        ['generation', generations],
    ] as const) {
        for (const [index, { idx, entry }] of entries.entries()) {
            for (const [usageIndex, usage] of entry.usages.entries()) {
                const modelId = numberAt(usage, 1) || entry.modelId;
                const generation = source === 'step' ? generationModels.get(idx) : undefined;
                // A retry can use a different model than its enclosing generation or step.
                const matches = (meta: Metadata) => modelId === 0 || meta.modelId === modelId;
                const model =
                    matches(entry) && entry.model
                        ? entry.model
                        : generation && matches(generation)
                          ? generation.model
                          : '';
                const outputTokens = Math.max(numberAt(usage, 3), numberAt(usage, 9) + numberAt(usage, 10));
                const totals = {
                    uncachedInputTokens: numberAt(usage, 2),
                    cachedInputTokens: numberAt(usage, 5),
                    cacheCreationTokens: numberAt(usage, 4),
                    outputTokens,
                    reasoningTokens: Math.min(outputTokens, numberAt(usage, 9)),
                };

                if (recordTokens(totals) === 0) continue;

                const keys = ([11, 12, 7] as const).flatMap((key) => {
                    const id = textAt(usage, key);

                    return id ? [`antigravity:${key}:${id}`] : [];
                });
                const record: UsageRecord = {
                    provider: 'antigravity',
                    sessionId,
                    timestampMs: entry.timestampMs ?? trajectoryTimestamp ?? fallbackTimestamp,
                    model,
                    totals,
                    reportedCostUsd: null,
                    speed: 'standard',
                    dedupeKey: keys[0] ?? `antigravity:${sessionId}:${source}:${index}:${usageIndex}`,
                };

                records.push({
                    record,
                    modelId,
                    modelQuality: isConcreteModel(model) ? 4 : model ? 1 : 0,
                    keys,
                    timestampQuality: entry.timestampMs !== null ? 2 : trajectoryTimestamp !== null ? 1 : 0,
                });
            }
        }
    }

    return records;
}

async function readDatabase(
    dbPath: string,
    sessionId: string,
    fallbackTimestamp: number,
    trace: ReadTrace,
): Promise<AntigravityDatabaseData> {
    const db = new DatabaseSync(dbPath, { readOnly: true, allowExtension: false });

    try {
        db.exec('PRAGMA busy_timeout = 100');
        db.exec('BEGIN');

        const tables = new Set(
            (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: unknown }[]).map(
                (row) => row.name,
            ),
        );

        // Not a conversation store, e.g. agy's conversation_summaries.db index.
        if (!tables.has('gen_metadata') && !tables.has('steps')) return null;

        // Seek by rowid regardless of indexes; idx normally aliases rowid, but sort for layouts where it does not.
        const readMetadata = async (query: string, pageRows: number, step: boolean) => {
            const statement = db.prepare(query);
            const entries: { idx: number; entry: Metadata }[] = [];
            let after = -Infinity;

            for (;;) {
                const rows = statement.all(after, pageRows) as Record<string, unknown>[];
                let lastRowId = after;

                for (const row of rows) {
                    const rowId = row.row_id;

                    if (typeof rowId === 'number') lastRowId = rowId;

                    // Filter outside SQL to bound scans to one page, including rows without metadata.
                    const data = row.data;

                    if (step && data === null) continue;

                    const idx = row.idx;

                    if (typeof idx !== 'number') throw new Error('Invalid Antigravity metadata idx');

                    entries.push({ idx, entry: metadata(blob(data), step) });
                }

                if (rows.length < pageRows) break;

                after = lastRowId;
                await trace.pause();
            }

            return entries.sort((a, b) => a.idx - b.idx);
        };

        const generations = tables.has('gen_metadata')
            ? await readMetadata(
                  'SELECT rowid AS row_id, idx, data FROM gen_metadata WHERE rowid > ? ORDER BY rowid LIMIT ?',
                  GENERATION_PAGE_ROWS,
                  false,
              )
            : [];

        let trajectoryTimestamp: number | null = null;

        if (tables.has('trajectory_metadata_blob')) {
            const rows = db.prepare('SELECT data FROM trajectory_metadata_blob').all() as Record<string, unknown>[];

            for (const row of rows) {
                trajectoryTimestamp ??= timestamp(
                    nested(fields(blob(row.data), TRAJECTORY_FIELDS), 2, TIMESTAMP_FIELDS),
                );
            }
        }

        const steps = tables.has('steps')
            ? await readMetadata(
                  'SELECT rowid AS row_id, idx, metadata AS data FROM steps WHERE rowid > ? ORDER BY rowid LIMIT ?',
                  STEP_PAGE_ROWS,
                  true,
              )
            : [];

        const models = new Map<number, string | null>();

        for (const { entry } of [...generations, ...steps]) {
            if (entry.modelId > 0 && isConcreteModel(entry.model)) {
                rememberModel(models, entry.modelId, entry.model);
            }
        }

        return {
            candidates: usageCandidates(sessionId, generations, steps, trajectoryTimestamp, fallbackTimestamp),
            models,
        };
    } finally {
        try {
            db.exec('ROLLBACK');
        } catch {}

        try {
            db.close();
        } catch {}
    }
}

async function resolveCandidates(
    pending: readonly { data: NonNullable<AntigravityDatabaseData> }[],
    trace: ReadTrace,
): Promise<UsageRecord[]> {
    const models = new Map<number, string | null>();

    for (const { data } of pending) {
        for (const [id, model] of data.models) rememberModel(models, id, model);
    }

    const identities = new Map<string, number>();
    const groups: (UsageCandidate & { parent: number; size: number; owner: number })[] = [];
    const find = (index: number): number => {
        let root = index;

        while (groups[root]!.parent !== root) root = groups[root]!.parent;

        while (index !== root) {
            const parent = groups[index]!.parent;

            groups[index]!.parent = root;
            index = parent;
        }

        return root;
    };
    const merge = (left: number, right: number): number => {
        let a = find(left);
        let b = find(right);

        if (a === b) return a;

        if (groups[a]!.size < groups[b]!.size) [a, b] = [b, a];

        const target = groups[a]!;
        const source = groups[b]!;
        const first = target.owner < source.owner ? target : source;
        const bestModel =
            source.modelQuality === target.modelQuality
                ? first
                : source.modelQuality > target.modelQuality
                  ? source
                  : target;
        const bestTime =
            source.timestampQuality > target.timestampQuality ||
            (source.timestampQuality === target.timestampQuality &&
                source.record.timestampMs < target.record.timestampMs)
                ? source
                : target;
        const x = target.record.totals;
        const y = source.record.totals;

        target.record = {
            ...first.record,
            model: bestModel.record.model,
            timestampMs: bestTime.record.timestampMs,
            totals: {
                uncachedInputTokens: Math.max(x.uncachedInputTokens, y.uncachedInputTokens),
                cachedInputTokens: Math.max(x.cachedInputTokens, y.cachedInputTokens),
                cacheCreationTokens: Math.max(x.cacheCreationTokens, y.cacheCreationTokens),
                outputTokens: Math.max(x.outputTokens, y.outputTokens),
                reasoningTokens: Math.max(x.reasoningTokens, y.reasoningTokens),
            },
        };
        target.timestampQuality = bestTime.timestampQuality;
        target.modelQuality = bestModel.modelQuality;
        target.owner = first.owner;
        target.size += source.size;
        source.parent = a;

        return a;
    };
    const append = (candidate: UsageCandidate) => {
        const index = groups.length;

        groups.push({ ...candidate, parent: index, size: 1, owner: index });

        for (const key of candidate.keys) {
            const existing = identities.get(key);

            if (existing !== undefined) merge(index, existing);

            identities.set(key, index);
        }
    };

    for (const { data } of pending) {
        for (const [index, candidate] of data.candidates.entries()) {
            const learned = models.get(candidate.modelId);
            const fallback = learned === null ? undefined : MODEL_IDS[candidate.modelId];
            const model =
                (candidate.modelQuality === 4 ? candidate.record.model : '') ||
                learned ||
                fallback ||
                candidate.record.model ||
                (candidate.modelId > 0 ? `antigravity-model-${candidate.modelId}` : 'antigravity-unknown');

            append({
                ...candidate,
                record: { ...candidate.record, model },
                modelQuality: candidate.modelQuality === 4 ? 4 : learned ? 3 : fallback ? 2 : candidate.modelQuality,
            });

            if (index % 256 === 255) await trace.pause();
        }
    }

    const resolved: UsageRecord[] = [];

    for (const [index, group] of groups.entries()) {
        if (group.parent === index) resolved.push(withRateModel(group.record));
    }

    return resolved;
}

interface DiscoveredDb {
    readonly path: string;
    readonly canonical: string;
}

interface StattedDb extends DiscoveredDb {
    readonly fingerprint: string | null;
    readonly mtimeMs: number;
}

async function statDatabases(discovered: readonly DiscoveredDb[], trace: ReadTrace): Promise<readonly StattedDb[]> {
    const results: (StattedDb | undefined)[] = Array.from({ length: discovered.length });
    const queue = discovered.entries();
    const worker = async (): Promise<void> => {
        for (const [index, item] of queue) {
            try {
                const info = await trace.wait(stat(item.path));
                const mainPart = `${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
                let walPart = '-';

                try {
                    const wal = await trace.wait(stat(`${item.path}-wal`));

                    walPart = `${wal.size}:${wal.mtimeMs}:${wal.ctimeMs}`;
                } catch {}

                results[index] = {
                    ...item,
                    fingerprint: `${mainPart}/${walPart}`,
                    mtimeMs: info.mtimeMs,
                };
            } catch {
                results[index] = { ...item, fingerprint: null, mtimeMs: 0 };
            }
        }
    };

    await Promise.all(Array.from({ length: Math.min(STAT_CONCURRENCY, discovered.length) }, worker));

    return results as readonly StattedDb[];
}

const dbCache = new Map<string, { fingerprint: string; data: AntigravityDatabaseData }>();
let resolvedCache: { key: string; bySession: Map<string, UsageRecord[]> } | null = null;

interface ListedEntry {
    readonly name: string;
    readonly isSymlink: boolean;
    readonly isDir: boolean;
    readonly isFile: boolean;
    readonly typeKnown: boolean;
}

async function listEntries(directory: string, trace: ReadTrace): Promise<ListedEntry[] | null> {
    try {
        const dirents = await trace.wait(readdir(directory, { withFileTypes: true }));

        return dirents.map((entry) => {
            const isDir = entry.isDirectory();
            const isFile = entry.isFile();
            const typeKnown =
                isDir ||
                isFile ||
                entry.isFIFO() ||
                entry.isSocket() ||
                entry.isBlockDevice() ||
                entry.isCharacterDevice();

            return {
                name: entry.name,
                isSymlink: entry.isSymbolicLink(),
                isDir,
                isFile,
                typeKnown,
            };
        });
    } catch (cause: unknown) {
        const code = (cause as NodeJS.ErrnoException | null)?.code;

        // If readdir({ withFileTypes: true }) raced with a vanishing child, fall back to a
        // names-only listing so per-entry lstat handles the race without dropping siblings.
        if (code === 'ENOENT') {
            try {
                const names = await trace.wait(readdir(directory));

                return names.map((name) => ({
                    name,
                    isSymlink: false,
                    isDir: false,
                    isFile: false,
                    typeKnown: false,
                }));
            } catch {
                return null;
            }
        }

        return null;
    }
}

async function resolveConversationDirs(roots: readonly string[], trace: ReadTrace): Promise<string[]> {
    const dirs = new Set<string>();

    for (const root of roots) {
        const resolvedRoot = await trace.wait(realpath(root)).catch(() => root);
        const nested = join(resolvedRoot, 'conversations');
        const hasNested = await trace
            .wait(stat(nested))
            .then(() => true)
            .catch(() => false);
        const dir = hasNested ? nested : resolvedRoot;

        dirs.add(await trace.wait(realpath(dir)).catch(() => dir));
    }

    return [...dirs];
}

/**
 * Reads Antigravity conversation stores under `roots` (each root's `conversations/`
 * folder when present, else the root itself). Missing or unreadable sources fail soft.
 */
export async function antigravitySessions(
    roots: string | readonly string[],
    trace: ReadTrace = createReadTrace(),
): Promise<SessionTranscripts> {
    const rootList = typeof roots === 'string' ? [roots] : roots;
    const dirs = await resolveConversationDirs(rootList, trace);
    const visited = new Set<string>();
    const discovered: DiscoveredDb[] = [];

    const walk = async (directory: string, canonicalDirectory: string): Promise<void> => {
        const entries = await listEntries(directory, trace);

        if (entries === null) return;

        entries.sort((a, b) => a.name.localeCompare(b.name));

        for (const entry of entries) {
            if (entry.isSymlink) continue;

            const entryPath = join(directory, entry.name);
            let { isDir, isFile, typeKnown } = entry;

            if (!typeKnown) {
                const info = await trace.wait(lstat(entryPath)).catch(() => null);

                if (info !== null) {
                    if (info.isSymbolicLink()) continue;

                    isDir = info.isDirectory();
                    isFile = info.isFile();
                    typeKnown = true;
                }
            }

            if (isDir) {
                await walk(entryPath, join(canonicalDirectory, entry.name));
            } else if ((isFile || !typeKnown) && entry.name.endsWith('.db')) {
                const canonical = join(canonicalDirectory, entry.name);

                if (visited.has(canonical)) continue;

                visited.add(canonical);
                discovered.push({ path: entryPath, canonical });
            }
        }
    };

    for (const dir of dirs) {
        await walk(dir, dir);
    }

    for (const key of dbCache.keys()) {
        if (!visited.has(key)) dbCache.delete(key);
    }

    if (discovered.length === 0) {
        resolvedCache = null;

        return { files: () => [], records: () => [] };
    }

    const statted = await statDatabases(discovered, trace);
    const pending: { data: NonNullable<AntigravityDatabaseData> }[] = [];
    const activeEntries: string[] = [];

    for (const item of statted) {
        if (item.fingerprint === null) {
            dbCache.delete(item.canonical);
            continue;
        }

        const cached = dbCache.get(item.canonical);
        let data: AntigravityDatabaseData;

        if (cached?.fingerprint === item.fingerprint) {
            data = cached.data;
        } else {
            try {
                data = await readDatabase(item.path, basename(item.path, '.db'), item.mtimeMs, trace);
                dbCache.set(item.canonical, { fingerprint: item.fingerprint, data });
            } catch {
                dbCache.delete(item.canonical);
                continue;
            }
        }

        activeEntries.push(`${item.canonical}\0${item.fingerprint}`);

        if (data !== null) pending.push({ data });
    }

    const signature = activeEntries.sort().join('\n');
    let bySession: Map<string, UsageRecord[]>;

    if (resolvedCache !== null && resolvedCache.key === signature) {
        bySession = resolvedCache.bySession;
    } else {
        bySession = new Map<string, UsageRecord[]>();

        for (const record of await resolveCandidates(pending, trace)) {
            if (record.sessionId.length === 0) continue;

            let list = bySession.get(record.sessionId);

            if (!list) bySession.set(record.sessionId, (list = []));

            list.push(record);
        }

        resolvedCache = { key: signature, bySession };
    }

    return {
        files: () => [],
        records: (session) => {
            const list = bySession.get(session);

            return list ? [list] : [];
        },
    };
}
