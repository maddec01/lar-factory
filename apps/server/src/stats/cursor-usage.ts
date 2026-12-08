// Remote token usage and cost from Cursor's dashboard API, counted as T3 Code's usage page
// counts it. Ported from pingdotgg/t3code main at 7b89e29a6da8ce2dcb1ee1bb975f8ab0a440bbb6:
// - packages/provider-cursor/src/server/apiKey.ts (`DEFAULT_CURSOR_API_ENDPOINT`, `exchangeCursorApiKey`);
// - packages/provider-cursor/src/server/accountUsage.ts (`cursorRateModel`, JWT session exchange,
//   5-minute session cache, GetTeams/GetMe membership lookup, paginated GetFilteredUsageEvents,
//   KMP boundary overlap reconciliation, occurrence-indexed dedupeKey);
// - packages/provider-cursor/src/server/CursorUsageAccounts.ts (read-only T3 cache reuse, local
//   cache persistence, adaptive fetch span narrowing, failure cooldown, account deduplication).
// Every read fails soft: auth, HTTP, timeout, network, or payload errors return an error result
// without throwing or logging credentials.

import { createHash, randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

import {
    CURSOR_ACCOUNT_CACHE_FILE_NAME,
    CURSOR_ACCOUNT_TTL_MS,
    CURSOR_MIN_FETCH_SPAN_MS,
    cursorCredentialKey,
    cursorFetchRange,
    cursorRateModel,
    decodeCursorAccountCaches,
    encodeCursorAccountCaches,
    isCursorCacheFresh,
    mergeCursorFetch,
} from './cursor-cache.ts';
import type { CursorAccountCache } from './cursor-cache.ts';
import { createReadTrace } from './read-trace.ts';
import type { ReadTrace } from './read-trace.ts';
import type { SessionTranscripts } from './transcript-usage.ts';
import { tokenCount } from './usage-record.ts';
import type { UsageRecord } from './usage-record.ts';

export { cursorRateModel };

const DEFAULT_CURSOR_API_ENDPOINT = 'https://api2.cursor.sh';

const DEFAULT_PAGE_SIZE = 1000;
const DEFAULT_PAGE_TIMEOUT_MS = 10_000;
const DEFAULT_OVERALL_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_REFRESH_BYTES = 32 * 1024 * 1024;
const MAX_SESSION_TTL_MS = 5 * 60_000;
const SESSION_EXPIRY_BUFFER_MS = 30_000;
const MAX_CACHED_SESSIONS = 16;
const SCOPE_CONCURRENCY = 2;
const PAGE_AHEAD_LIMIT = 6;
const BASE64URL_SEGMENT = /^[A-Za-z0-9_-]+$/;
const CURSOR_ACCOUNT_READ_ERROR = 'Cursor account usage could not be read.';

interface CursorAccountUsageReadResult {
    readonly accountKey: string | null;
    readonly records: readonly UsageRecord[];
    readonly missing: boolean;
    readonly error: string | null;
}

export interface CursorUsageReaderOptions {
    fetch?: typeof fetch;
    now?: () => number;
    pageSize?: number;
    pageTimeoutMs?: number;
    overallTimeoutMs?: number;
    maxResponseBytes?: number;
    maxRefreshBytes?: number;
}

export interface CursorUsageReader {
    readAccountUsage(
        apiKey: string,
        sinceMs: number,
        endDate: number,
        trace?: ReadTrace,
    ): Promise<CursorAccountUsageReadResult>;
}

interface CachedSession {
    readonly accessToken: string;
    readonly accountKey: string;
    readonly teamIds: readonly number[];
    readonly userId: number;
    readonly expiresAtMs: number;
}

class CursorUsageError extends Error {
    constructor(reason: string) {
        super(reason);
        this.name = 'CursorUsageError';
    }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asObject(value: unknown): Record<string, unknown> {
    return isPlainObject(value) ? value : {};
}

function sha256Hex(value: string): string {
    return createHash('sha256').update(value).digest('hex');
}

function canonicalJson(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;

    if (value !== null && typeof value === 'object') {
        return `{${Object.entries(value)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
            .join(',')}}`;
    }

    return JSON.stringify(value) ?? 'null';
}

function boundaryOverlap(previous: readonly string[], current: readonly string[]): number {
    const sequence = [...current, '', ...previous];
    const lengths = Array.from({ length: sequence.length }, () => 0);

    for (let index = 1; index < sequence.length; index++) {
        let length = lengths[index - 1]!;

        while (length > 0 && sequence[index] !== sequence[length]) length = lengths[length - 1]!;

        if (sequence[index] === sequence[length]) length++;

        lengths[index] = length;
    }

    return lengths.at(-1) ?? 0;
}

function pageRequestBody(
    page: number,
    pageSize: number,
    sinceMs: number,
    endDate: number,
    teamId?: number,
    userId?: number,
): string {
    return JSON.stringify({
        page,
        pageSize,
        // Cursor decodes both dates as BigInt and rejects fractional milliseconds.
        startDate: String(Math.floor(sinceMs)),
        endDate: String(Math.ceil(endDate)),
        ...(teamId === undefined ? {} : { teamId, userId }),
    });
}

function decodeJwtPayload(accessToken: string): Record<string, unknown> {
    const segment = accessToken.split('.')[1] ?? '';

    if (!segment || !BASE64URL_SEGMENT.test(segment)) throw new CursorUsageError('Invalid authentication');

    let parsed: unknown;

    try {
        parsed = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
    } catch {
        throw new CursorUsageError('Invalid authentication');
    }

    if (!isPlainObject(parsed)) throw new CursorUsageError('Invalid authentication');

    return parsed;
}

function requestSignal(overall: AbortSignal, timeoutMs: number): AbortSignal {
    return AbortSignal.any([overall, AbortSignal.timeout(timeoutMs)]);
}

interface ByteBudget {
    remaining: number;
}

async function readJsonResponse(
    response: Response,
    maxBytes: number,
    budget: ByteBudget,
    trace: ReadTrace,
    errorMessage: string,
): Promise<unknown> {
    const contentLengthHeader = response.headers.get('content-length');

    if (contentLengthHeader !== null) {
        const declared = Number(contentLengthHeader);

        if (Number.isFinite(declared) && (declared > maxBytes || declared > budget.remaining)) {
            await response.body?.cancel().catch(() => {});
            throw new CursorUsageError('Account usage response too large');
        }
    }

    const body = response.body;

    if (!body) {
        try {
            const text = await trace.wait(response.text());
            const bytes = Buffer.byteLength(text, 'utf8');

            if (bytes > maxBytes || bytes > budget.remaining) {
                throw new CursorUsageError('Account usage response too large');
            }

            budget.remaining -= bytes;

            return JSON.parse(text);
        } catch (err) {
            if (err instanceof CursorUsageError) throw err;

            throw new CursorUsageError(errorMessage);
        }
    }

    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    try {
        for (;;) {
            const { done, value } = await trace.wait(reader.read());

            if (done) break;

            if (!value) continue;

            totalBytes += value.byteLength;
            budget.remaining -= value.byteLength;

            if (totalBytes > maxBytes || budget.remaining < 0) {
                await reader.cancel().catch(() => {});
                throw new CursorUsageError('Account usage response too large');
            }

            chunks.push(value);
        }
    } finally {
        reader.releaseLock();
    }

    try {
        return JSON.parse(Buffer.concat(chunks, totalBytes).toString('utf8'));
    } catch {
        throw new CursorUsageError(errorMessage);
    }
}

/** Creates a Cursor dashboard usage reader with its own 5-minute JWT session cache. */
export function createCursorUsageReader(options: CursorUsageReaderOptions = {}): CursorUsageReader {
    const fetchFn = options.fetch ?? globalThis.fetch;
    const now = options.now ?? Date.now;
    const pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE;
    const pageTimeoutMs = options.pageTimeoutMs ?? DEFAULT_PAGE_TIMEOUT_MS;
    const overallTimeoutMs = options.overallTimeoutMs ?? DEFAULT_OVERALL_TIMEOUT_MS;
    const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    const maxRefreshBytes = options.maxRefreshBytes ?? DEFAULT_MAX_REFRESH_BYTES;
    const sessions = new Map<string, CachedSession>();

    async function exchangeApiKey(
        apiKey: string,
        overall: AbortSignal,
        budget: ByteBudget,
        trace: ReadTrace,
    ): Promise<string> {
        const response = await trace.wait(
            fetchFn(`${DEFAULT_CURSOR_API_ENDPOINT}/auth/exchange_user_api_key`, {
                method: 'POST',
                headers: {
                    authorization: `Bearer ${apiKey}`,
                    'content-type': 'application/json',
                },
                body: '{}',
                redirect: 'error',
                signal: requestSignal(overall, pageTimeoutMs),
            }),
        );

        if (response.status < 200 || response.status >= 300) throw new CursorUsageError('API key exchange failed');

        const parsed = await readJsonResponse(
            response,
            maxResponseBytes,
            budget,
            trace,
            'Invalid API key exchange response',
        );

        if (!isPlainObject(parsed) || typeof parsed.accessToken !== 'string' || !parsed.accessToken) {
            throw new CursorUsageError('Invalid API key exchange response');
        }

        return parsed.accessToken;
    }

    async function membershipRequest(
        accessToken: string,
        method: string,
        overall: AbortSignal,
        budget: ByteBudget,
        trace: ReadTrace,
    ): Promise<Record<string, unknown>> {
        const response = await trace.wait(
            fetchFn(`${DEFAULT_CURSOR_API_ENDPOINT}/aiserver.v1.DashboardService/${method}`, {
                method: 'POST',
                headers: {
                    authorization: `Bearer ${accessToken}`,
                    'connect-protocol-version': '1',
                    'content-type': 'application/json',
                },
                body: '{}',
                redirect: 'error',
                signal: requestSignal(overall, pageTimeoutMs),
            }),
        );

        if (response.status < 200 || response.status >= 300) {
            throw new CursorUsageError('Account membership request failed');
        }

        const parsed = await readJsonResponse(
            response,
            maxResponseBytes,
            budget,
            trace,
            'Invalid account membership response',
        );

        if (!isPlainObject(parsed)) throw new CursorUsageError('Invalid account membership response');

        if ('error' in parsed || 'message' in parsed || 'code' in parsed) {
            throw new CursorUsageError('Account membership error response');
        }

        return parsed;
    }

    async function getSession(
        apiKey: string,
        overall: AbortSignal,
        budget: ByteBudget,
        trace: ReadTrace,
    ): Promise<CachedSession> {
        const cached = sessions.get(apiKey);

        if (cached && cached.expiresAtMs > now()) return cached;

        if (cached) sessions.delete(apiKey);

        const accessToken = await exchangeApiKey(apiKey, overall, budget, trace);
        const authentication = decodeJwtPayload(accessToken);
        const subject = authentication.sub;

        if (typeof subject !== 'string' || !subject) throw new CursorUsageError('Invalid authentication');

        const accountKey = sha256Hex(subject);
        const [teamsBody, meBody] = await Promise.all([
            membershipRequest(accessToken, 'GetTeams', overall, budget, trace),
            membershipRequest(accessToken, 'GetMe', overall, budget, trace),
        ]);

        const rawTeams = teamsBody.teams;

        if (rawTeams !== undefined && !Array.isArray(rawTeams)) throw new CursorUsageError('Invalid account teams');

        const teamIdList: number[] = [];

        for (const team of rawTeams ?? []) {
            if (!isPlainObject(team) || typeof team.id !== 'number') {
                throw new CursorUsageError('Invalid account teams');
            }

            teamIdList.push(team.id);
        }

        const teamIds = [...new Set(teamIdList)];

        if (teamIds.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
            throw new CursorUsageError('Invalid account teams');
        }

        const userId = meBody.userId;

        if (typeof userId !== 'number' || !Number.isSafeInteger(userId) || userId <= 0) {
            throw new CursorUsageError('Invalid account user');
        }

        const nowMs = now();
        const ttlMs =
            typeof authentication.exp === 'number' && Number.isFinite(authentication.exp)
                ? Math.max(
                      0,
                      Math.min(MAX_SESSION_TTL_MS, authentication.exp * 1000 - nowMs - SESSION_EXPIRY_BUFFER_MS),
                  )
                : MAX_SESSION_TTL_MS;
        const session: CachedSession = {
            accessToken,
            accountKey,
            teamIds,
            userId,
            expiresAtMs: nowMs + ttlMs,
        };

        if (ttlMs > 0) {
            if (sessions.size >= MAX_CACHED_SESSIONS) {
                const oldest = sessions.keys().next().value;

                if (oldest !== undefined) sessions.delete(oldest);
            }

            sessions.set(apiKey, session);
        }

        return session;
    }

    async function readAccountUsage(
        apiKey: string,
        sinceMs: number,
        endDate: number,
        trace: ReadTrace = createReadTrace(),
    ): Promise<CursorAccountUsageReadResult> {
        let accountKey: string | null = null;
        const overall = new AbortController();
        const overallTimer = setTimeout(() => overall.abort(), overallTimeoutMs);

        try {
            if (!Number.isFinite(sinceMs) || !Number.isFinite(endDate) || sinceMs < 0 || sinceMs > endDate) {
                throw new CursorUsageError('Invalid date window');
            }

            const budget: ByteBudget = { remaining: maxRefreshBytes };
            const session = await getSession(apiKey, overall.signal, budget, trace);
            const { accessToken, teamIds, userId } = session;

            accountKey = session.accountKey;

            const readScope = async (teamId?: number): Promise<CursorAccountUsageReadResult> => {
                const records: UsageRecord[] = [];
                const occurrences = new Map<string, number>();
                const normalized: ((Omit<UsageRecord, 'dedupeKey'> & { dedupeKey: string }) | null)[] = [];
                const pages: { start: number; end: number; overlap: number }[] = [];
                let previousEvents: unknown[] = [];
                let total: number | undefined;

                const readPage = async (page: number): Promise<unknown[] | CursorAccountUsageReadResult> => {
                    if (page > (total === undefined ? 1000 : Math.ceil(total / pageSize) * 2 + 1)) {
                        throw new CursorUsageError('Account usage page limit exceeded');
                    }

                    const response = await trace.wait(
                        fetchFn(`${DEFAULT_CURSOR_API_ENDPOINT}/aiserver.v1.DashboardService/GetFilteredUsageEvents`, {
                            method: 'POST',
                            headers: {
                                authorization: `Bearer ${accessToken}`,
                                'connect-protocol-version': '1',
                                'content-type': 'application/json',
                            },
                            body: pageRequestBody(page, pageSize, sinceMs, endDate, teamId, userId),
                            redirect: 'error',
                            signal: requestSignal(overall.signal, pageTimeoutMs),
                        }),
                    );

                    if (response.status === 401 || response.status === 403) {
                        sessions.delete(apiKey);

                        return {
                            accountKey,
                            records: [],
                            missing: false,
                            error: 'Sign in to Cursor again to read account usage.',
                        };
                    }

                    if (response.status < 200 || response.status >= 300) {
                        throw new CursorUsageError('Account usage request failed');
                    }

                    const parsed = await readJsonResponse(
                        response,
                        maxResponseBytes,
                        budget,
                        trace,
                        'Invalid account usage page',
                    );

                    if (!isPlainObject(parsed)) throw new CursorUsageError('Invalid account usage page');

                    if ('error' in parsed || 'message' in parsed || 'code' in parsed) {
                        throw new CursorUsageError('Account usage error response');
                    }

                    const keys = Object.keys(parsed);
                    const count = keys.length === 0 ? 0 : parsed.totalUsageEventsCount;
                    const events =
                        keys.length === 0 || (keys.length === 1 && keys[0] === 'totalUsageEventsCount')
                            ? []
                            : parsed.usageEventsDisplay;

                    if (
                        (count !== undefined &&
                            (typeof count !== 'number' ||
                                !Number.isSafeInteger(count) ||
                                count < 0 ||
                                (total !== undefined && count !== total))) ||
                        !Array.isArray(events) ||
                        events.length > pageSize ||
                        (count === undefined && !Array.isArray(parsed.usageEventsDisplay))
                    ) {
                        throw new CursorUsageError('Inconsistent account usage page');
                    }

                    if (typeof count === 'number') total = count;

                    return events;
                };

                const ahead: Promise<unknown[] | CursorAccountUsageReadResult>[] = [];

                try {
                    for (let page = 1; ; page++) {
                        while (
                            ahead.length < Math.min(PAGE_AHEAD_LIMIT, Math.ceil((total ?? 0) / pageSize) - page + 1)
                        ) {
                            const promise = readPage(page + ahead.length);

                            // Prevent unhandled rejections if an earlier page fails or stops early.
                            promise.catch(() => {});
                            ahead.push(promise);
                        }

                        const next = ahead.shift();
                        const events = await (next ?? readPage(page));

                        if (!Array.isArray(events)) return events;

                        const start = normalized.length;
                        const firstTimestamp = asObject(events[0]).timestamp;
                        // Equal raw events must have equal timestamps; avoid canonicalizing disjoint pages.
                        const mayOverlap =
                            previousEvents.length > 0 &&
                            events.length > 0 &&
                            ((typeof firstTimestamp !== 'string' && typeof firstTimestamp !== 'number') ||
                                previousEvents.some((event) => asObject(event).timestamp === firstTimestamp));
                        const overlap = mayOverlap
                            ? boundaryOverlap(previousEvents.map(canonicalJson), events.map(canonicalJson))
                            : 0;

                        previousEvents = events;

                        for (const raw of events) {
                            if (!isPlainObject(raw)) {
                                throw new CursorUsageError('Invalid account usage event');
                            }

                            const event = raw;

                            if (event.tokenUsage === undefined || event.tokenUsage === null) {
                                normalized.push(null);
                                continue;
                            }

                            if (!isPlainObject(event.tokenUsage)) {
                                throw new CursorUsageError('Invalid account usage totals');
                            }

                            const usage = event.tokenUsage;

                            for (const field of [
                                'inputTokens',
                                'outputTokens',
                                'cacheReadTokens',
                                'cacheWriteTokens',
                                'totalCents',
                            ]) {
                                const value = usage[field];

                                if (
                                    value !== undefined &&
                                    (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
                                ) {
                                    throw new CursorUsageError('Invalid account usage totals');
                                }
                            }

                            const timestampMs =
                                typeof event.timestamp === 'string' && event.timestamp.trim() !== ''
                                    ? Number(event.timestamp)
                                    : event.timestamp;

                            if (
                                typeof timestampMs !== 'number' ||
                                !Number.isFinite(timestampMs) ||
                                typeof event.model !== 'string' ||
                                !event.model
                            ) {
                                throw new CursorUsageError('Invalid account usage event');
                            }

                            if (timestampMs < sinceMs || timestampMs > endDate) {
                                normalized.push(null);
                                continue;
                            }

                            const totals = {
                                uncachedInputTokens: tokenCount(usage.inputTokens),
                                cachedInputTokens: tokenCount(usage.cacheReadTokens),
                                cacheCreationTokens: tokenCount(usage.cacheWriteTokens),
                                outputTokens: tokenCount(usage.outputTokens),
                                reasoningTokens: 0,
                            };
                            const reportedCostUsd =
                                typeof usage.totalCents === 'number' ? usage.totalCents / 100 : null;
                            const sessionId = typeof event.conversationId === 'string' ? event.conversationId : '';
                            // No event ID is provided. Preserve identical billed rows with an occurrence index.
                            const key = sha256Hex(
                                JSON.stringify([
                                    ...(teamId === undefined ? [] : [teamId]),
                                    timestampMs,
                                    event.model,
                                    sessionId,
                                    totals,
                                    reportedCostUsd,
                                ]),
                            );

                            normalized.push({
                                provider: 'cursor',
                                timestampMs,
                                model: event.model,
                                rateModel: cursorRateModel(event.model),
                                sessionId,
                                totals,
                                reportedCostUsd,
                                speed: 'standard',
                                dedupeKey: key,
                            });
                        }

                        pages.push({ start, end: normalized.length, overlap });

                        if (events.length < pageSize) break;

                        await trace.pause();
                    }
                } finally {
                    for (const pending of ahead) pending.catch(() => {});
                }

                const rawCount = normalized.length;

                if (total !== undefined && rawCount < total) {
                    throw new CursorUsageError('Incomplete account usage pages');
                }

                let removalsRemaining = total === undefined ? 0 : rawCount - total;

                // The final count proves which boundary copies to remove, including non-token events.
                for (const page of pages) {
                    const removalCount = Math.min(removalsRemaining, page.overlap);

                    removalsRemaining -= removalCount;

                    for (let index = page.start; index < page.end; index++) {
                        const record = normalized[index];

                        normalized[index] = null;

                        if (index < page.start + removalCount || record == null) continue;

                        const key = record.dedupeKey;
                        const occurrence = occurrences.get(key) ?? 0;

                        occurrences.set(key, occurrence + 1);
                        record.dedupeKey = `cursor-account:${accountKey}:${key}:${occurrence}`;
                        records.push(record);
                    }

                    await trace.pause();
                }

                if (removalsRemaining !== 0) throw new CursorUsageError('Inconsistent account usage boundaries');

                return { accountKey, records, missing: false, error: null };
            };

            const scopes: (number | undefined)[] = [undefined, ...teamIds];
            const scopeResults: (CursorAccountUsageReadResult | undefined)[] = Array.from({ length: scopes.length });
            const queue = scopes.entries();
            const worker = async (): Promise<void> => {
                for (const [index, teamId] of queue) {
                    scopeResults[index] = await readScope(teamId);
                }
            };

            await Promise.all(Array.from({ length: Math.min(SCOPE_CONCURRENCY, scopes.length) }, worker));

            const completed = scopeResults as CursorAccountUsageReadResult[];
            const failure = completed.find((result) => result.error !== null);

            if (failure !== undefined) return failure;

            return {
                accountKey,
                records: completed.flatMap((result) => result.records),
                missing: false,
                error: null,
            };
        } catch {
            return {
                accountKey,
                records: [],
                missing: false,
                error: 'Cursor account usage could not be read.',
            };
        } finally {
            overall.abort();
            clearTimeout(overallTimer);
        }
    }

    return { readAccountUsage };
}

const ACCOUNT_CONCURRENCY = 2;

export interface CursorUsageStoreOptions extends CursorUsageReaderOptions {
    reader?: CursorUsageReader;
}

export interface CursorAccountsReadOptions {
    nowMs: number;
    retentionStartMs?: number;
    stateDir?: string;
    cacheDir?: string;
    sessionIds?: ReadonlySet<string>;
    trace?: ReadTrace;
    background?: boolean;
    onRefresh?: () => void;
}

export interface CursorAccountResolution {
    readonly accountKey: string;
    readonly transcripts: SessionTranscripts;
}

export interface CursorUsageStore {
    readAccounts(
        apiKeys: readonly string[],
        options: CursorAccountsReadOptions,
    ): Promise<Map<string, CursorAccountResolution>>;
}

interface DiskCacheSnapshot {
    readonly path: string;
    readonly mtimeMs: number;
    readonly size: number;
    readonly caches: Map<string, CursorAccountCache>;
}

async function readDiskCache(
    filePath: string,
    previous: DiskCacheSnapshot | undefined,
    trace: ReadTrace,
): Promise<DiskCacheSnapshot | undefined> {
    try {
        const info = await trace.wait(stat(filePath));

        if (previous?.path === filePath && previous.mtimeMs === info.mtimeMs && previous.size === info.size) {
            return previous;
        }

        const document: unknown = JSON.parse(await trace.wait(readFile(filePath, 'utf8')));

        return {
            path: filePath,
            mtimeMs: info.mtimeMs,
            size: info.size,
            caches: decodeCursorAccountCaches(document),
        };
    } catch {
        return undefined;
    }
}

async function writeFileAtomically(filePath: string, contents: string, trace: ReadTrace): Promise<void> {
    const dir = dirname(filePath);
    const tempPath = join(dir, `.${basename(filePath)}.${process.pid}.${randomUUID()}.tmp`);

    await trace.wait(mkdir(dir, { recursive: true }));

    try {
        await trace.wait(writeFile(tempPath, contents, { encoding: 'utf8', mode: 0o600 }));
        await trace.wait(rename(tempPath, filePath));
    } catch (err) {
        await rm(tempPath, { force: true }).catch(() => {});
        throw err;
    }
}

/**
 * Chooses or combines the fresher/more complete cached entry between Lar Factory's cache and T3's
 * read-only cache for the same credential key.
 */
function selectPreferredCache(
    local: CursorAccountCache | undefined,
    external: CursorAccountCache | undefined,
    retentionStartMs: number,
): CursorAccountCache | undefined {
    if (!local) return external;

    if (!external) return local;

    if (local.accountKey !== external.accountKey) {
        return external.fetchedAtMs > local.fetchedAtMs ? external : local;
    }

    const [fresher, older] = external.fetchedAtMs > local.fetchedAtMs ? [external, local] : [local, external];

    if (fresher.sinceMs <= older.sinceMs && fresher.untilMs >= older.untilMs) return fresher;

    if (fresher.sinceMs <= older.untilMs && fresher.untilMs >= older.sinceMs) {
        return mergeCursorFetch(
            older,
            fresher.accountKey,
            { sinceMs: fresher.sinceMs, untilMs: fresher.untilMs },
            fresher.records,
            fresher.fetchedAtMs,
            retentionStartMs,
        ).cache;
    }

    const fresherComplete = fresher.sinceMs <= retentionStartMs;
    const olderComplete = older.sinceMs <= retentionStartMs;

    if (olderComplete && !fresherComplete) return older;

    return fresher;
}

interface PathAnchor {
    readonly dev: bigint;
    readonly ino: bigint;
    readonly trailing: readonly string[];
}

function resolvePathAnchor(targetPath: string): PathAnchor | undefined {
    const resolved = resolve(targetPath);
    const trailing: string[] = [];
    let current = resolved;

    for (;;) {
        try {
            const info = statSync(current, { bigint: true });

            return {
                dev: info.dev,
                ino: info.ino,
                trailing: trailing.reverse(),
            };
        } catch {
            const parent = dirname(current);

            if (parent === current) return undefined;

            trailing.push(basename(current));
            current = parent;
        }
    }
}

function isSameDirectory(firstPath: string, secondPath: string): boolean {
    const first = resolvePathAnchor(firstPath);
    const second = resolvePathAnchor(secondPath);

    if (first && second) {
        if (first.dev !== second.dev || first.ino !== second.ino) return false;

        if (first.trailing.length !== second.trailing.length) return false;

        return first.trailing.every(
            (segment, index) => segment.toLowerCase() === second.trailing[index]!.toLowerCase(),
        );
    }

    return resolve(firstPath) === resolve(secondPath);
}

function hasUncoveredSession(
    covered: ReadonlySet<string> | undefined,
    requested: ReadonlySet<string> | undefined,
): boolean {
    if (covered === undefined) return false;

    if (requested === undefined) return true;

    for (const sessionId of requested) {
        if (sessionId.length > 0 && !covered.has(sessionId)) return true;
    }

    return false;
}

function intersectSessionSets(
    covered: ReadonlySet<string> | undefined,
    retained: ReadonlySet<string> | undefined,
): Set<string> | undefined {
    if (retained === undefined) return covered === undefined ? undefined : new Set(covered);

    if (covered === undefined) return new Set(retained);

    const next = new Set<string>();

    for (const sessionId of covered) {
        if (retained.has(sessionId)) next.add(sessionId);
    }

    return next;
}

const transcriptsByRecords = new WeakMap<readonly UsageRecord[], SessionTranscripts>();

function sessionTranscripts(records: readonly UsageRecord[]): SessionTranscripts {
    const cached = transcriptsByRecords.get(records);

    if (cached) return cached;

    const bySession = new Map<string, UsageRecord[]>();

    for (const record of records) {
        if (record.sessionId.length === 0) continue;

        let list = bySession.get(record.sessionId);

        if (!list) bySession.set(record.sessionId, (list = []));

        list.push(record);
    }

    const result: SessionTranscripts = {
        files: () => [],
        records: (session) => {
            const list = bySession.get(session);

            return list ? [list] : [];
        },
    };

    transcriptsByRecords.set(records, result);

    return result;
}

function pruneCacheRecords(
    cache: CursorAccountCache,
    sessionIds: ReadonlySet<string> | undefined,
    retentionStartMs: number,
): { cache: CursorAccountCache; changed: boolean } {
    const kept = cache.records.filter(
        (record) =>
            record.timestampMs >= retentionStartMs &&
            (sessionIds === undefined || (record.sessionId.length > 0 && sessionIds.has(record.sessionId))),
    );

    if (kept.length === cache.records.length) return { cache, changed: false };

    return { cache: { ...cache, records: kept }, changed: true };
}

/**
 * Creates a Cursor usage store that reuses T3 Code's read-only cache, persists Lar Factory's own
 * cache in the local app data folder, deduplicates accounts across API keys, and paces retries
 * with a 60-second failure cooldown and adaptive fetch span narrowing.
 */
export function createCursorUsageStore(options: CursorUsageStoreOptions = {}): CursorUsageStore {
    let activeNowMs = (options.now ?? Date.now)();
    const reader =
        options.reader ??
        createCursorUsageReader({
            ...options,
            now: options.now ?? (() => activeNowMs),
        });
    const localCaches = new Map<string, CursorAccountCache>();
    const coveredSessions = new Map<string, Set<string>>();
    const persistedKeys = new Set<string>();
    const failures = new Map<string, { readonly atMs: number; readonly error: string }>();
    const fetchSpans = new Map<string, number>();
    const inFlight = new Map<string, Promise<boolean>>();
    const refreshListeners = new Set<() => void>();
    let latestActiveKeys: ReadonlySet<string> = new Set();
    let latestSessionIds: ReadonlySet<string> | undefined;
    let latestRetentionStartMs = 0;
    let localSnapshot: DiskCacheSnapshot | undefined;
    let t3Snapshot: DiskCacheSnapshot | undefined;
    let persistQueue: Promise<void> = Promise.resolve();

    async function loadLocalCache(cachePath: string, trace: ReadTrace): Promise<void> {
        const next = await readDiskCache(cachePath, localSnapshot, trace);

        if (!next || next === localSnapshot) return;

        localSnapshot = next;

        for (const [key, cache] of next.caches) {
            persistedKeys.add(key);

            const existing = localCaches.get(key);
            const preferred = selectPreferredCache(existing, cache, 0);

            if (preferred) {
                localCaches.set(key, preferred);

                if (preferred === cache && latestSessionIds !== undefined && !coveredSessions.has(key)) {
                    const diskSessions = new Set<string>();

                    for (const record of cache.records) {
                        if (record.sessionId.length > 0) diskSessions.add(record.sessionId);
                    }

                    coveredSessions.set(key, diskSessions);
                }
            }
        }
    }

    function evictAndPrune(): boolean {
        let changed = false;

        for (const [key, cache] of localCaches) {
            if (!latestActiveKeys.has(key)) {
                localCaches.delete(key);
                coveredSessions.delete(key);
                failures.delete(key);
                fetchSpans.delete(key);
                changed = true;
                continue;
            }

            const pruned = pruneCacheRecords(cache, latestSessionIds, latestRetentionStartMs);

            if (pruned.changed) {
                localCaches.set(key, pruned.cache);
                changed = true;
            }

            if (latestSessionIds !== undefined) {
                const narrowed = intersectSessionSets(coveredSessions.get(key), latestSessionIds);

                if (narrowed !== undefined) coveredSessions.set(key, narrowed);
            }
        }

        for (const key of persistedKeys) {
            if (!latestActiveKeys.has(key)) changed = true;
        }

        return changed;
    }

    async function persistLocalCache(cachePath: string, trace: ReadTrace): Promise<void> {
        const write = persistQueue.then(async () => {
            try {
                evictAndPrune();

                const contents = encodeCursorAccountCaches(localCaches);

                await writeFileAtomically(cachePath, contents, trace);

                const info = await trace.wait(stat(cachePath)).catch(() => undefined);

                if (info) {
                    localSnapshot = {
                        path: cachePath,
                        mtimeMs: info.mtimeMs,
                        size: info.size,
                        caches: new Map(localCaches),
                    };
                }

                persistedKeys.clear();

                for (const key of localCaches.keys()) persistedKeys.add(key);
            } catch {
                // Fail soft: keep in-memory cache and retry persistence on the next change.
            }
        });

        persistQueue = write;
        await write;
    }

    async function readAccounts(
        apiKeys: readonly string[],
        {
            nowMs,
            retentionStartMs = 0,
            stateDir,
            cacheDir,
            sessionIds,
            trace = createReadTrace(),
            background = false,
            onRefresh,
        }: CursorAccountsReadOptions,
    ): Promise<Map<string, CursorAccountResolution>> {
        const uniqueApiKeys = [...new Set(apiKeys)];
        const activeCredentialKeys = new Set(uniqueApiKeys.map(cursorCredentialKey));

        activeNowMs = nowMs;
        latestActiveKeys = activeCredentialKeys;
        latestSessionIds = sessionIds === undefined ? undefined : new Set(sessionIds);
        latestRetentionStartMs = retentionStartMs;

        const writableCachePath =
            cacheDir && (!stateDir || !isSameDirectory(cacheDir, stateDir))
                ? join(cacheDir, CURSOR_ACCOUNT_CACHE_FILE_NAME)
                : undefined;

        if (writableCachePath) await loadLocalCache(writableCachePath, trace);

        let cacheDirty = evictAndPrune();

        if (uniqueApiKeys.length === 0) {
            if (cacheDirty && writableCachePath) await persistLocalCache(writableCachePath, trace);

            return new Map();
        }

        const t3CachePath = stateDir ? join(stateDir, CURSOR_ACCOUNT_CACHE_FILE_NAME) : undefined;
        const t3Disk = t3CachePath ? await readDiskCache(t3CachePath, t3Snapshot, trace) : undefined;

        if (t3Disk) t3Snapshot = t3Disk;

        const t3Caches = t3Disk?.caches;

        interface KeyReadOutcome {
            readonly apiKey: string;
            readonly accountKey: string;
            readonly status: 'ok' | 'partial';
            readonly fetchedAtMs: number;
            readonly records: readonly UsageRecord[];
        }

        const cachedOutcome = (
            apiKey: string,
            cache: CursorAccountCache | undefined,
            status: 'ok' | 'partial',
        ): KeyReadOutcome | null =>
            cache === undefined
                ? null
                : {
                      apiKey,
                      accountKey: cache.accountKey,
                      status,
                      fetchedAtMs: cache.fetchedAtMs,
                      records: cache.records,
                  };

        const fetchKey = async (
            apiKey: string,
            credentialKey: string,
            initialBase: CursorAccountCache | undefined,
            needsBackfill: boolean,
            fetchTrace: ReadTrace,
        ): Promise<{ outcome: KeyReadOutcome | null; dirty: boolean; updated: boolean }> => {
            const startedWallMs = Date.now();
            const currentMs = () => (options.now ? options.now() : nowMs + Math.max(0, Date.now() - startedWallMs));
            let base = initialBase;
            let coverageBase = needsBackfill ? undefined : initialBase;
            let checkedAccount = false;
            let span = fetchSpans.get(credentialKey) ?? Number.POSITIVE_INFINITY;
            let widening = true;
            let widened = false;
            let dirty = false;
            let updated = false;

            for (;;) {
                if (!latestActiveKeys.has(credentialKey)) {
                    return { outcome: null, dirty: false, updated: false };
                }

                const range = cursorFetchRange(coverageBase, retentionStartMs, Math.max(retentionStartMs, nowMs), span);
                const result = await reader.readAccountUsage(apiKey, range.sinceMs, range.untilMs, fetchTrace);

                if (!latestActiveKeys.has(credentialKey)) {
                    return { outcome: null, dirty: false, updated: false };
                }

                if (
                    !checkedAccount &&
                    base !== undefined &&
                    result.accountKey !== null &&
                    result.accountKey !== base.accountKey
                ) {
                    base = undefined;
                    coverageBase = undefined;
                    localCaches.delete(credentialKey);
                    coveredSessions.delete(credentialKey);
                    dirty = true;
                    checkedAccount = true;
                    continue;
                }

                checkedAccount = true;

                if (result.missing || result.error !== null || result.accountKey === null) {
                    span = Math.max(CURSOR_MIN_FETCH_SPAN_MS, Math.floor((range.untilMs - range.sinceMs) / 2));
                    fetchSpans.set(credentialKey, span);

                    if (widened) {
                        widened = false;
                        widening = false;
                        continue;
                    }

                    failures.set(credentialKey, {
                        atMs: currentMs(),
                        error: result.error ?? CURSOR_ACCOUNT_READ_ERROR,
                    });

                    return { outcome: cachedOutcome(apiKey, base, 'partial'), dirty, updated };
                }

                const fetchedAtMs = currentMs();
                const merged = mergeCursorFetch(
                    base,
                    result.accountKey,
                    range,
                    result.records,
                    fetchedAtMs,
                    retentionStartMs,
                );
                const coverageMerged = needsBackfill
                    ? mergeCursorFetch(coverageBase, result.accountKey, range, [], fetchedAtMs, retentionStartMs)
                    : merged;
                const pruned = pruneCacheRecords(merged.cache, latestSessionIds, retentionStartMs);

                base = pruned.cache;
                coverageBase = coverageMerged.cache;
                localCaches.set(credentialKey, pruned.cache);
                failures.delete(credentialKey);

                if (merged.changed) updated = true;

                if (merged.changed || pruned.changed || !persistedKeys.has(credentialKey)) dirty = true;

                if (coverageBase.sinceMs <= retentionStartMs && coverageBase.untilMs >= nowMs) break;

                widened = widening && Number.isFinite(span);

                if (widened) {
                    span *= 2;
                    fetchSpans.set(credentialKey, span);
                }
            }

            if (!latestActiveKeys.has(credentialKey)) {
                return { outcome: null, dirty: false, updated: false };
            }

            if (needsBackfill || !coveredSessions.has(credentialKey)) {
                if (latestSessionIds === undefined) coveredSessions.delete(credentialKey);
                else coveredSessions.set(credentialKey, new Set(latestSessionIds));
            } else if (latestSessionIds !== undefined) {
                const narrowed = intersectSessionSets(coveredSessions.get(credentialKey), latestSessionIds);

                if (narrowed !== undefined) coveredSessions.set(credentialKey, narrowed);
            }

            fetchSpans.delete(credentialKey);

            return { outcome: cachedOutcome(apiKey, base, 'ok'), dirty, updated };
        };

        const outcomes: (KeyReadOutcome | null)[] = Array.from({ length: uniqueApiKeys.length }, () => null);
        const toRefresh: {
            readonly index: number;
            readonly apiKey: string;
            readonly credentialKey: string;
            readonly base: CursorAccountCache | undefined;
            readonly needsBackfill: boolean;
        }[] = [];
        const joinInFlight: {
            readonly index: number;
            readonly apiKey: string;
            readonly credentialKey: string;
            readonly promise: Promise<boolean>;
        }[] = [];

        for (const [index, apiKey] of uniqueApiKeys.entries()) {
            const credentialKey = cursorCredentialKey(apiKey);
            const localCache = localCaches.get(credentialKey);
            const t3Cache = t3Caches?.get(credentialKey);
            const localIncomplete =
                localCache !== undefined && hasUncoveredSession(coveredSessions.get(credentialKey), sessionIds);
            const t3CoversRange = t3Cache !== undefined && t3Cache.sinceMs <= retentionStartMs;
            const base =
                localIncomplete && t3CoversRange
                    ? t3Cache
                    : selectPreferredCache(localCache, t3Cache, retentionStartMs);
            const needsBackfill =
                base !== undefined &&
                base !== t3Cache &&
                hasUncoveredSession(coveredSessions.get(credentialKey), sessionIds);

            if (base !== undefined && !needsBackfill && isCursorCacheFresh(base, nowMs, retentionStartMs)) {
                outcomes[index] = cachedOutcome(apiKey, base, 'ok');
                continue;
            }

            const recentFailure = failures.get(credentialKey);

            if (recentFailure !== undefined && nowMs - recentFailure.atMs < CURSOR_ACCOUNT_TTL_MS) {
                outcomes[index] = cachedOutcome(apiKey, base, 'partial');
                continue;
            }

            const existing = inFlight.get(credentialKey);

            if (existing) {
                if (background) {
                    outcomes[index] = cachedOutcome(apiKey, base, 'partial');

                    if (onRefresh) refreshListeners.add(onRefresh);
                } else {
                    joinInFlight.push({ index, apiKey, credentialKey, promise: existing });
                }

                continue;
            }

            if (background) {
                outcomes[index] = cachedOutcome(apiKey, base, 'partial');

                if (onRefresh) refreshListeners.add(onRefresh);
            }

            toRefresh.push({ index, apiKey, credentialKey, base, needsBackfill });
        }

        if (background) {
            if (cacheDirty && writableCachePath) {
                await persistLocalCache(writableCachePath, trace);
            }

            if (toRefresh.length > 0) {
                const pendingBg = toRefresh.map((item) => {
                    let resolveItem!: (updated: boolean) => void;
                    const promise = new Promise<boolean>((resolvePromise) => {
                        resolveItem = resolvePromise;
                    });

                    inFlight.set(item.credentialKey, promise);

                    return { ...item, resolve: resolveItem };
                });
                const bgQueue = pendingBg.values();
                const bgTrace = createReadTrace();
                let bgDirty = false;
                let anyUpdated = false;
                const bgWorker = async (): Promise<void> => {
                    for (const item of bgQueue) {
                        let updated = false;

                        try {
                            const result = await fetchKey(
                                item.apiKey,
                                item.credentialKey,
                                item.base,
                                item.needsBackfill,
                                bgTrace,
                            );

                            if (result.dirty) bgDirty = true;

                            updated = result.updated;

                            if (updated) anyUpdated = true;
                        } finally {
                            inFlight.delete(item.credentialKey);
                            item.resolve(updated);
                        }
                    }
                };

                void Promise.all(
                    Array.from({ length: Math.min(ACCOUNT_CONCURRENCY, pendingBg.length) }, bgWorker),
                ).then(async () => {
                    if (bgDirty && writableCachePath) {
                        await persistLocalCache(writableCachePath, bgTrace);
                    }

                    const listeners = [...refreshListeners];

                    if (inFlight.size === 0) refreshListeners.clear();

                    if (anyUpdated) {
                        for (const listener of listeners) listener();
                    }
                });
            }
        } else {
            const pendingBlocking = toRefresh.map((item) => {
                let resolveItem!: (updated: boolean) => void;
                const promise = new Promise<boolean>((resolvePromise) => {
                    resolveItem = resolvePromise;
                });

                inFlight.set(item.credentialKey, promise);

                return { ...item, resolve: resolveItem };
            });
            const queue = pendingBlocking.values();
            const worker = async (): Promise<void> => {
                for (const item of queue) {
                    let updated = false;

                    try {
                        const result = await fetchKey(
                            item.apiKey,
                            item.credentialKey,
                            item.base,
                            item.needsBackfill,
                            trace,
                        );

                        outcomes[item.index] = result.outcome;

                        if (result.dirty) cacheDirty = true;

                        updated = result.updated;
                    } finally {
                        inFlight.delete(item.credentialKey);
                        item.resolve(updated);
                    }
                }
            };

            await Promise.all([
                ...Array.from({ length: Math.min(ACCOUNT_CONCURRENCY, pendingBlocking.length) }, worker),
                ...joinInFlight.map(async ({ index, apiKey, credentialKey, promise }) => {
                    const updated = await promise;
                    const current = selectPreferredCache(
                        localCaches.get(credentialKey),
                        t3Caches?.get(credentialKey),
                        retentionStartMs,
                    );

                    outcomes[index] = cachedOutcome(apiKey, current, updated ? 'ok' : 'partial');
                }),
            ]);

            if (cacheDirty && writableCachePath) {
                await persistLocalCache(writableCachePath, trace);
            }
        }

        // Deduplicate accounts across multiple API keys: prefer a fresh/ok read over a stale/cached one.
        const bestByAccount = new Map<string, KeyReadOutcome>();

        for (const outcome of outcomes) {
            if (outcome === null) continue;

            const kept = bestByAccount.get(outcome.accountKey);
            const rank = (entry: KeyReadOutcome) => (entry.status === 'ok' ? 1 : 0);

            if (
                kept === undefined ||
                rank(outcome) > rank(kept) ||
                (rank(outcome) === rank(kept) && outcome.fetchedAtMs > kept.fetchedAtMs)
            ) {
                bestByAccount.set(outcome.accountKey, outcome);
            }
        }

        const transcriptsByAccount = new Map<string, SessionTranscripts>();

        for (const [accountKey, winner] of bestByAccount) {
            transcriptsByAccount.set(accountKey, sessionTranscripts(winner.records));
        }

        const resolved = new Map<string, CursorAccountResolution>();

        for (const outcome of outcomes) {
            if (outcome === null) continue;

            const transcripts = transcriptsByAccount.get(outcome.accountKey);

            if (transcripts) resolved.set(outcome.apiKey, { accountKey: outcome.accountKey, transcripts });
        }

        return resolved;
    }

    return { readAccounts };
}

const defaultStore = createCursorUsageStore();
const customStores = new WeakMap<typeof fetch, CursorUsageStore>();

function storeFor(customFetch?: typeof fetch): CursorUsageStore {
    if (!customFetch) return defaultStore;

    let store = customStores.get(customFetch);

    if (!store) {
        store = createCursorUsageStore({ fetch: customFetch });
        customStores.set(customFetch, store);
    }

    return store;
}

/**
 * Resolves Cursor usage transcripts for `apiKeys`, reusing T3's read-only cache, persisting Lar
 * Factory's local cache under `cacheDir`, deduplicating accounts across keys, and pacing retries.
 */
export async function cursorAccountSessions(
    apiKeys: readonly string[],
    options: CursorAccountsReadOptions & { customFetch?: typeof fetch },
): Promise<Map<string, CursorAccountResolution>> {
    return storeFor(options.customFetch).readAccounts(apiKeys, options);
}
