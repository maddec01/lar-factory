// Remote token usage and cost from Cursor's dashboard API, counted as T3 Code's usage page
// counts it. Ported from pingdotgg/t3code main at 7b89e29a6da8ce2dcb1ee1bb975f8ab0a440bbb6:
// - packages/provider-cursor/src/server/apiKey.ts (`DEFAULT_CURSOR_API_ENDPOINT`, `exchangeCursorApiKey`);
// - packages/provider-cursor/src/server/accountUsage.ts (`cursorRateModel`, JWT session exchange,
//   5-minute session cache, GetTeams/GetMe membership lookup, paginated GetFilteredUsageEvents,
//   KMP boundary overlap reconciliation, occurrence-indexed dedupeKey).
// Every read fails soft: auth, HTTP, timeout, network, or payload errors return an error result
// without throwing or logging credentials.

import { createHash } from 'node:crypto';

import { createReadTrace } from './read-trace.ts';
import type { ReadTrace } from './read-trace.ts';
import type { SessionTranscripts } from './transcript-usage.ts';
import { tokenCount } from './usage-record.ts';
import type { UsageRecord } from './usage-record.ts';

const DEFAULT_CURSOR_API_ENDPOINT = 'https://api2.cursor.sh';

const DEFAULT_PAGE_SIZE = 1000;
const DEFAULT_PAGE_TIMEOUT_MS = 10_000;
const DEFAULT_OVERALL_TIMEOUT_MS = 60_000;
const MAX_SESSION_TTL_MS = 5 * 60_000;
const SESSION_EXPIRY_BUFFER_MS = 30_000;
const MAX_CACHED_SESSIONS = 16;
const SCOPE_CONCURRENCY = 2;
const PAGE_AHEAD_LIMIT = 6;
const BASE64URL_SEGMENT = /^[A-Za-z0-9_-]+$/;

/** Grok's xAI first-party rate entry has no bare alias. */
export function cursorRateModel(model: string): string {
    const base = model
        .replace(/^cursor-/, '')
        .replace(/(?:-thinking)?(?:-(?:none|minimal|low|medium|high|xhigh|max))?(?:-fast)?$/, '');

    return base.startsWith('grok-') ? `xai/${base}` : base;
}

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

/** Creates a Cursor dashboard usage reader with its own 5-minute JWT session cache. */
export function createCursorUsageReader(options: CursorUsageReaderOptions = {}): CursorUsageReader {
    const fetchFn = options.fetch ?? globalThis.fetch;
    const now = options.now ?? Date.now;
    const pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE;
    const pageTimeoutMs = options.pageTimeoutMs ?? DEFAULT_PAGE_TIMEOUT_MS;
    const overallTimeoutMs = options.overallTimeoutMs ?? DEFAULT_OVERALL_TIMEOUT_MS;
    const sessions = new Map<string, CachedSession>();

    async function exchangeApiKey(apiKey: string, overall: AbortSignal, trace: ReadTrace): Promise<string> {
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

        let parsed: unknown;

        try {
            parsed = await trace.wait(response.json());
        } catch {
            throw new CursorUsageError('Invalid API key exchange response');
        }

        if (!isPlainObject(parsed) || typeof parsed.accessToken !== 'string' || !parsed.accessToken) {
            throw new CursorUsageError('Invalid API key exchange response');
        }

        return parsed.accessToken;
    }

    async function membershipRequest(
        accessToken: string,
        method: string,
        overall: AbortSignal,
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

        let parsed: unknown;

        try {
            parsed = await trace.wait(response.json());
        } catch {
            throw new CursorUsageError('Invalid account membership response');
        }

        if (!isPlainObject(parsed)) throw new CursorUsageError('Invalid account membership response');

        if ('error' in parsed || 'message' in parsed || 'code' in parsed) {
            throw new CursorUsageError('Account membership error response');
        }

        return parsed;
    }

    async function getSession(apiKey: string, overall: AbortSignal, trace: ReadTrace): Promise<CachedSession> {
        const cached = sessions.get(apiKey);

        if (cached && cached.expiresAtMs > now()) return cached;

        if (cached) sessions.delete(apiKey);

        const accessToken = await exchangeApiKey(apiKey, overall, trace);
        const authentication = decodeJwtPayload(accessToken);
        const subject = authentication.sub;

        if (typeof subject !== 'string' || !subject) throw new CursorUsageError('Invalid authentication');

        const accountKey = sha256Hex(subject);
        const [teamsBody, meBody] = await Promise.all([
            membershipRequest(accessToken, 'GetTeams', overall, trace),
            membershipRequest(accessToken, 'GetMe', overall, trace),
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

            const session = await getSession(apiKey, overall.signal, trace);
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

                    let parsed: unknown;

                    try {
                        parsed = await trace.wait(response.json());
                    } catch {
                        throw new CursorUsageError('Invalid account usage page');
                    }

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
                            const event = asObject(raw);

                            if (event.tokenUsage === undefined || event.tokenUsage === null) {
                                normalized.push(null);
                                continue;
                            }

                            const usage = asObject(event.tokenUsage);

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

const CURSOR_CACHE_TTL_MS = 60_000;
const defaultReader = createCursorUsageReader();
const accountCache = new Map<string, { fetchedAtMs: number; bySession: Map<string, UsageRecord[]> }>();

function sessionTranscripts(bySession: Map<string, UsageRecord[]>): SessionTranscripts {
    return {
        files: () => [],
        records: (session) => {
            const list = bySession.get(session);

            return list ? [list] : [];
        },
    };
}

/**
 * Fetches Cursor usage records for `apiKey` up to `nowMs` and indexes them by `conversationId` (`sessionId`).
 * Production reads (no custom `fetch`) share a 60-second in-memory cache; failed reads fail soft.
 */
export async function cursorSessions(
    apiKey: string,
    nowMs: number,
    trace: ReadTrace = createReadTrace(),
    customFetch?: typeof fetch,
): Promise<SessionTranscripts> {
    if (!customFetch) {
        const cached = accountCache.get(apiKey);

        if (cached && nowMs >= cached.fetchedAtMs && nowMs - cached.fetchedAtMs < CURSOR_CACHE_TTL_MS) {
            return sessionTranscripts(cached.bySession);
        }
    }

    const reader = customFetch ? createCursorUsageReader({ fetch: customFetch, now: () => nowMs }) : defaultReader;
    const result = await reader.readAccountUsage(apiKey, 0, Math.max(0, nowMs), trace);
    const bySession = new Map<string, UsageRecord[]>();

    if (result.error === null) {
        for (const record of result.records) {
            if (record.sessionId.length === 0) continue;

            let list = bySession.get(record.sessionId);

            if (!list) bySession.set(record.sessionId, (list = []));

            list.push(record);
        }

        if (!customFetch) {
            if (accountCache.size >= MAX_CACHED_SESSIONS) {
                const oldest = accountCache.keys().next().value;

                if (oldest !== undefined) accountCache.delete(oldest);
            }

            accountCache.set(apiKey, { fetchedAtMs: nowMs, bySession });
        }
    }

    return sessionTranscripts(bySession);
}
