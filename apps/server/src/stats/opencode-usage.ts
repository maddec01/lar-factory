// Token usage from OpenCode SQLite databases and legacy JSON message files, counted
// as T3 Code's usage page counts it. Ported from pingdotgg/t3code main at
// 7b89e29a6da8ce2dcb1ee1bb975f8ab0a440bbb6: packages/provider-opencode/src/server/usage.ts
// (`parseOpenCodeMessage`, `readOpenCodeUsage`).

import { lstat, readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createReadTrace } from './read-trace.ts';
import type { ReadTrace } from './read-trace.ts';
import type { SessionTranscripts } from './transcript-usage.ts';
import { isObject, recordTokens, tokenCount } from './usage-record.ts';
import type { UsageRecord } from './usage-record.ts';

// OpenCode provider IDs whose bare model IDs LiteLLM prices under its own prefix.
const LITELLM_PREFIXES = new Map([['opencode-go', 'opencode_go']]);
const OPENCODE_GATEWAYS = new Set(['opencode', 'opencode-go']);
const OPENCODE_DB_NAME_PATTERN = /^opencode(?:-[a-zA-Z0-9_-]+)?\.db$/;
const MESSAGE_PAGE_ROWS = 512;

const object = (value: unknown): Record<string, unknown> => (isObject(value) && !Array.isArray(value) ? value : {});

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/** Parses one OpenCode message JSON payload into a `UsageRecord`, or null when uncounted. */
export function parseOpenCodeMessage(
    source: string,
    fallback: { id?: string; sessionId?: string; timestampMs?: number } = {},
): UsageRecord | null {
    let parsed: unknown;

    try {
        parsed = JSON.parse(source);
    } catch {
        return null;
    }

    const message = object(parsed);

    if (message.role !== undefined && message.role !== 'assistant') return null;

    const usage = object(message.tokens);
    const cache = object(usage.cache);
    const modelReference = object(message.model);
    const model = text(modelReference.id) || text(modelReference.modelID) || text(message.modelID);
    const providerId = text(modelReference.providerID) || text(message.providerID);
    const timestampMs = object(message.time).created ?? fallback.timestampMs;

    if (!model || typeof timestampMs !== 'number' || !Number.isFinite(timestampMs)) return null;

    const reasoningTokens = tokenCount(usage.reasoning);
    const totals = {
        uncachedInputTokens: tokenCount(usage.input),
        cachedInputTokens: tokenCount(cache.read),
        cacheCreationTokens: tokenCount(cache.write),
        outputTokens: tokenCount(usage.output) + reasoningTokens,
        reasoningTokens,
    };

    if (recordTokens(totals) === 0) return null;

    const id = fallback.id || text(message.id);
    const cost = message.cost;
    const prefix = LITELLM_PREFIXES.get(providerId);
    const free = OPENCODE_GATEWAYS.has(providerId) && model.endsWith('-free');

    return {
        provider: 'opencode',
        timestampMs,
        model,
        ...(prefix !== undefined && !model.includes('/') ? { rateModel: `${prefix}/${model}` } : {}),
        sessionId: fallback.sessionId || text(message.sessionID),
        totals,
        // OpenCode records zero for unknown rates and paid subscriptions alike, so only its own
        // gateways' free models report zero; shared pricing estimates every other zero.
        reportedCostUsd:
            typeof cost === 'number' && Number.isFinite(cost) && (cost > 0 || (free && cost === 0)) ? cost : null,
        speed: 'standard',
        dedupeKey: id ? `opencode:${id}` : null,
    };
}

const dbCache = new Map<string, { stamp: string; records: UsageRecord[] }>();
const legacyCache = new Map<string, { mtimeMs: number; size: number; record: UsageRecord | null }>();

async function fileStamp(path: string, trace: ReadTrace): Promise<string> {
    try {
        const info = await trace.wait(stat(path, { bigint: true }));

        return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
    } catch {
        return 'none';
    }
}

async function readOpenCodeDatabase(dbPath: string, trace: ReadTrace): Promise<UsageRecord[]> {
    const db = new DatabaseSync(dbPath, { readOnly: true });

    try {
        db.exec('PRAGMA busy_timeout = 100');

        const tables = new Set(
            (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: unknown }[]).map(
                (row) => row.name,
            ),
        );
        const columnsOf = (table: string) =>
            new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: unknown }[]).map((row) => row.name));

        // A fork copies its parent's messages through the boundary under new ids, keeping
        // seq, creation time and data. Resolve each fork to its last copied seq so a copy
        // names its original as (session, seq).
        const forks = new Map<string, { parent: string; lastCopiedSeq: number; created: number }>();

        if (
            tables.has('session_v2') &&
            tables.has('session_message') &&
            columnsOf('session_message').has('seq') &&
            columnsOf('session_v2').has('fork_boundary')
        ) {
            const resolved = db
                .prepare(
                    `SELECT fork.id, fork.fork_session_id AS parent, fork.time_created AS created,
                       (SELECT MAX(copied.seq) FROM session_message AS copied
                        WHERE copied.session_id = fork.fork_session_id
                          AND CASE json_extract(fork.fork_boundary, '$.type')
                            WHEN 'through' THEN copied.seq <= boundary.seq
                            WHEN 'before' THEN copied.seq < boundary.seq
                          END) AS last_copied_seq
                     FROM session_v2 AS fork
                     JOIN session_message AS boundary
                       ON boundary.session_id = fork.fork_session_id
                      AND boundary.id = json_extract(fork.fork_boundary, '$.messageID')
                     WHERE fork.fork_session_id IS NOT NULL AND json_valid(fork.fork_boundary)`,
                )
                .all() as { id: unknown; parent: unknown; created: unknown; last_copied_seq: unknown }[];

            for (const row of resolved) {
                if (typeof row.last_copied_seq !== 'number' || typeof row.created !== 'number') continue;

                forks.set(text(row.id), {
                    parent: text(row.parent),
                    lastCopiedSeq: row.last_copied_seq,
                    created: row.created,
                });
            }
        }

        const original = (sessionId: string, seq: number, created: number) => {
            const visited = new Set<string>();
            let session = sessionId;

            for (
                let fork = forks.get(session);
                fork !== undefined && seq <= fork.lastCopiedSeq && created < fork.created && !visited.has(session);
                fork = forks.get(session)
            ) {
                visited.add(session);
                session = fork.parent;
            }

            return `${session}:${seq}`;
        };

        const originals = new Set<string>();
        const records: UsageRecord[] = [];
        const validAssistant = `CASE WHEN typeof(data) = 'text' AND json_valid(data)
            THEN json_type(data, '$.role') IS NULL OR data ->> '$.role' = 'assistant' END`;

        for (const table of ['message', 'session_message'] as const) {
            if (!tables.has(table)) continue;

            const columns = columnsOf(table);
            const timestamp = columns.has('time_created') ? 'time_created' : 'NULL';
            const lineage = table === 'session_message' && forks.size > 0 && columns.has('seq') ? 'seq' : 'NULL';
            const predicates = [validAssistant];

            if (table === 'session_message') predicates.push("type IN ('assistant', 'compaction')");

            const statement = db.prepare(
                `SELECT rowid AS row_id, id, session_id, ${timestamp} AS created, ${lineage} AS seq, json_object(
                   'tokens', data -> '$.tokens', 'cost', data -> '$.cost',
                   'model', data -> '$.model', 'modelID', data -> '$.modelID',
                   'providerID', data -> '$.providerID',
                   'time', data -> '$.time', 'id', data -> '$.id', 'sessionID', data -> '$.sessionID'
                 ) AS data
                 FROM ${table}
                 WHERE rowid > ? AND ${predicates.join(' AND ')}
                 ORDER BY rowid
                 LIMIT ?`,
            );

            let after = 0;

            for (;;) {
                const rows = statement.all(after, MESSAGE_PAGE_ROWS) as {
                    row_id: unknown;
                    id: unknown;
                    session_id: unknown;
                    created: unknown;
                    seq: unknown;
                    data: unknown;
                }[];
                let lastRowId = after;

                for (const row of rows) {
                    if (typeof row.row_id === 'number') lastRowId = row.row_id;

                    const record = parseOpenCodeMessage(text(row.data), {
                        id: text(row.id),
                        sessionId: text(row.session_id),
                        ...(typeof row.created === 'number' ? { timestampMs: row.created } : {}),
                    });

                    if (record === null) continue;

                    if (typeof row.seq === 'number') {
                        const copyOf = original(record.sessionId, row.seq, record.timestampMs);

                        if (originals.has(copyOf)) continue;

                        originals.add(copyOf);
                    }

                    records.push(record);
                }

                if (rows.length < MESSAGE_PAGE_ROWS) break;

                after = lastRowId;
                await trace.pause();
            }
        }

        return records;
    } finally {
        db.close();
    }
}

async function readLegacyMessages(
    root: string,
    seen: Set<string>,
    add: (record: UsageRecord) => void,
    trace: ReadTrace,
): Promise<void> {
    const directories = [join(root, 'storage', 'message')];
    const visited = new Set<string>();

    while (directories.length > 0) {
        const dir = directories.pop()!;
        let names: string[];

        try {
            names = (await trace.wait(readdir(dir))).sort();
        } catch {
            continue;
        }

        for (const name of names) {
            const entry = join(dir, name);
            let info;

            try {
                info = await trace.wait(lstat(entry));
            } catch {
                continue;
            }

            if (info.isSymbolicLink()) continue;

            if (info.isDirectory()) {
                directories.push(entry);
            } else if (info.isFile() && name.endsWith('.json')) {
                const id = name.slice(0, -5);

                if (seen.has(`opencode:${id}`)) continue;

                visited.add(entry);

                const cached = legacyCache.get(entry);
                let record: UsageRecord | null;

                if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
                    record = cached.record;
                } else {
                    try {
                        const source = await trace.wait(readFile(entry, 'utf8'));

                        record = parseOpenCodeMessage(source, { id });
                        legacyCache.set(entry, { mtimeMs: info.mtimeMs, size: info.size, record });
                    } catch {
                        legacyCache.delete(entry);
                        continue;
                    }
                }

                if (record !== null) add(record);
            }
        }
    }

    for (const key of legacyCache.keys()) {
        if (!visited.has(key)) legacyCache.delete(key);
    }
}

/**
 * Reads OpenCode sessions under `root` (`opencode*.db` SQLite databases and legacy
 * `storage/message/*.json` files). Missing or unreadable sources fail soft.
 */
export async function openCodeSessions(
    root: string,
    trace: ReadTrace = createReadTrace(),
): Promise<SessionTranscripts> {
    const bySession = new Map<string, UsageRecord[]>();
    const seen = new Set<string>();
    const add = (record: UsageRecord) => {
        if (record.dedupeKey !== null) {
            if (seen.has(record.dedupeKey)) return;

            seen.add(record.dedupeKey);
        }

        if (record.sessionId.length === 0) return;

        let list = bySession.get(record.sessionId);

        if (!list) bySession.set(record.sessionId, (list = []));

        list.push(record);
    };

    let names: string[] = [];

    try {
        names = await trace.wait(readdir(root));
    } catch {
        return { files: () => [], records: () => [] };
    }

    const databases = names
        .filter((name) => OPENCODE_DB_NAME_PATTERN.test(name))
        .sort((a, b) => (a === 'opencode.db' ? -1 : b === 'opencode.db' ? 1 : a.localeCompare(b)));

    for (const name of databases) {
        const dbPath = join(root, name);

        try {
            const info = await trace.wait(lstat(dbPath));

            if (info.isSymbolicLink() || !info.isFile()) continue;
        } catch {
            continue;
        }

        const stamp = `${await fileStamp(dbPath, trace)}/${await fileStamp(`${dbPath}-wal`, trace)}`;
        const hit = dbCache.get(dbPath);
        let records: UsageRecord[];

        if (hit && hit.stamp === stamp) {
            records = hit.records;
        } else {
            try {
                records = await readOpenCodeDatabase(dbPath, trace);
                dbCache.set(dbPath, { stamp, records });
            } catch {
                continue;
            }

            await trace.pause();
        }

        for (const record of records) add(record);
    }

    await readLegacyMessages(root, seen, add, trace);

    return {
        files: () => [],
        records: (session) => {
            const list = bySession.get(session);

            return list ? [list] : [];
        },
    };
}
