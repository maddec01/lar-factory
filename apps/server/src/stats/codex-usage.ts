// Token usage from Codex sessions, counted as T3 Code's usage page counts it. Ported
// from pingdotgg/t3code main at 7b89e29a6da8ce2dcb1ee1bb975f8ab0a440bbb6:
// apps/server/src/provider/Drivers/codexUsage.ts: the Codex record rules
// (`parseCodexRecord`), request-ledger entries (`token_usage_record`), its line
// markers and its scan state.

import { isObject, parseTimestampMs } from './usage-record.ts';
import type { LineParser, UsageRecord, UsageSpeed, UsageTokenTotals } from './usage-record.ts';

/** A Codex `token_count` or `token_usage_record` usage, valid as T3's `CodexTokenUsage` schema checks it. */
interface CodexTokenUsage {
    input_tokens: number;
    cached_input_tokens: number;
    cache_write_input_tokens: number;
    output_tokens: number;
    reasoning_output_tokens: number;
    total_tokens: number;
}

const CODEX_USAGE_FIELDS: (keyof CodexTokenUsage)[] = [
    'input_tokens',
    'cached_input_tokens',
    'cache_write_input_tokens',
    'output_tokens',
    'reasoning_output_tokens',
    'total_tokens',
];

const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

function readCodexTokenUsage(value: unknown): CodexTokenUsage | null {
    if (!isObject(value) || Array.isArray(value)) return null;

    const input = value.input_tokens;
    const output = value.output_tokens;

    if (typeof input !== 'number' || typeof output !== 'number') return null;

    const usage: Record<keyof CodexTokenUsage, unknown> = {
        input_tokens: input,
        cached_input_tokens: value.cached_input_tokens === undefined ? 0 : value.cached_input_tokens,
        cache_write_input_tokens: value.cache_write_input_tokens === undefined ? 0 : value.cache_write_input_tokens,
        output_tokens: output,
        reasoning_output_tokens: value.reasoning_output_tokens === undefined ? 0 : value.reasoning_output_tokens,
        total_tokens: value.total_tokens === undefined ? input + output : value.total_tokens,
    };

    if (!CODEX_USAGE_FIELDS.every((key) => isCount(usage[key]))) return null;

    const valid = usage as CodexTokenUsage;

    return valid.cached_input_tokens + valid.cache_write_input_tokens <= valid.input_tokens &&
        valid.reasoning_output_tokens <= valid.output_tokens &&
        valid.total_tokens >= valid.input_tokens + valid.output_tokens
        ? valid
        : null;
}

// Every move of the baseline dates it, so an older snapshot re-emitted later is never a rewind.
function dateCodexBaseline(state: CodexScanState, timestampMs: number) {
    state.latestCumulativeAtMs = Math.max(state.latestCumulativeAtMs ?? timestampMs, timestampMs);
}

// A zeroed baseline rebases the counters, so the sequence start measured against it is forgotten.
function rebaseCodexUsage(state: CodexScanState, cumulative: CodexTokenUsage, timestampMs: number) {
    state.lastCumulativeUsage = cumulative;
    dateCodexBaseline(state, timestampMs);
    delete state.unreportedRequests;

    if (cumulative.input_tokens + cumulative.output_tokens === 0) delete state.sequenceStartSignature;
}

function advanceCodexUsage(previous: CodexTokenUsage | null, last: CodexTokenUsage): CodexTokenUsage | null {
    return readCodexTokenUsage(
        Object.fromEntries(CODEX_USAGE_FIELDS.map((key) => [key, (previous?.[key] ?? 0) + last[key]])),
    );
}

const sameUsage = (a: CodexTokenUsage, b: CodexTokenUsage): boolean =>
    CODEX_USAGE_FIELDS.every((key) => a[key] === b[key]);

interface CodexRequestAttribution {
    timestampMs: number;
    model: string;
    turnId: string;
    speed: UsageSpeed;
    sawThreadSettings: boolean;
}

interface CodexUnreportedRequest extends CodexRequestAttribution {
    usage: CodexTokenUsage;
}

// An interrupted turn can end before a snapshot reports its last request. Bill those requests only
// when the `token_usage_record`s since the previous snapshot explain the whole gap; `last` is the
// final one.
function unreportedRequests(
    previous: CodexTokenUsage | null,
    cumulative: CodexTokenUsage,
    last: CodexTokenUsage,
    pending: readonly CodexUnreportedRequest[] | undefined,
): CodexUnreportedRequest[] | null {
    if (
        previous === null ||
        pending === undefined ||
        CODEX_USAGE_FIELDS.some(
            (key) => cumulative[key] - previous[key] !== pending.reduce((sum, request) => sum + request.usage[key], 0),
        )
    ) {
        return null;
    }

    const final = pending.at(-1)!;
    const remainder = readCodexTokenUsage(
        Object.fromEntries(CODEX_USAGE_FIELDS.map((key) => [key, final.usage[key] - last[key]])),
    );

    if (remainder === null) return null;

    return [...pending.slice(0, -1), { ...final, usage: remainder }].filter(
        (request) => request.usage.input_tokens + request.usage.output_tokens > 0,
    );
}

// A rewound snapshot vouches only for the request it reports, so the anonymous requests read before
// it can be neither billed nor ruled out as that request's prefix.
function discardedRequests(pending: readonly CodexUnreportedRequest[] | undefined, last: CodexTokenUsage): number {
    const final = pending?.at(-1);

    if (pending === undefined || final === undefined) return 0;

    const reported = CODEX_USAGE_FIELDS.every((key) => final.usage[key] === last[key]);

    return pending.length - (reported ? 1 : 0);
}

/**
 * What a Codex rollout's earlier lines tell its later ones: `token_count` events
 * carry no model or speed tier, so the model is carried forward from the latest
 * `turn_context` and the tier from the latest `thread_settings_applied`.
 */
export interface CodexScanState {
    model: string;
    speed: UsageSpeed;
    sessionId: string;
    lastUsageSignature: string | null;
    lastCumulativeUsage: CodexTokenUsage | null;
    sequenceStartSignature?: string;
    latestCumulativeAtMs?: number;
    unreportedRequests?: CodexUnreportedRequest[];
    requestLedgerActive?: boolean;
    malformedRecords: number;
    malformedRecordTimestamps?: number[];
    sawSessionMeta: boolean;
    modelProvider: string;
    turnId: string;
    sawThreadSettings: boolean;
    suppressingForkCopies: boolean;
    forkCopyAnchorMs: number;
}

export function initialCodexScanState(): CodexScanState {
    return {
        model: '',
        speed: 'standard',
        sessionId: '',
        lastUsageSignature: null,
        lastCumulativeUsage: null,
        malformedRecords: 0,
        sawSessionMeta: false,
        modelProvider: '',
        turnId: '',
        sawThreadSettings: false,
        suppressingForkCopies: false,
        forkCopyAnchorMs: 0,
    };
}

// A forked or subagent rollout opens with its parent's history copied in, every
// line re-stamped to the fork instant and written in one burst; the child's own
// first usage only lands after a real model turn.
const FORK_COPY_MAX_GAP_MS = 1000;

function isForkedSessionMeta(payload: Record<string, unknown>): boolean {
    if (typeof payload.forked_from_id === 'string') return true;

    const subagent = isObject(payload.source) ? payload.source.subagent : undefined;
    const spawn = isObject(subagent) ? subagent.thread_spawn : undefined;

    return isObject(spawn) && typeof spawn.parent_thread_id === 'string';
}

// The first usage line past the copied burst ends suppression for the rest of the rollout.
function isForkCopy(state: CodexScanState, timestampMs: number): boolean {
    if (!state.suppressingForkCopies) return false;

    if (timestampMs - state.forkCopyAnchorMs < FORK_COPY_MAX_GAP_MS) {
        state.forkCopyAnchorMs = timestampMs;

        return true;
    }

    state.suppressingForkCopies = false;
    state.lastUsageSignature = null;

    return false;
}

/**
 * A Codex service tier's speed: `fast` is an alias of `priority`, and no tier,
 * `default` or `standard` bills as standard. Undefined for any other tier.
 */
export function codexServiceTier(serviceTier: unknown): UsageSpeed | undefined {
    if (serviceTier === 'priority' || serviceTier === 'fast') return 'fast';

    if (serviceTier === 'ultrafast') return 'ultrafast';

    if (serviceTier === undefined || serviceTier === 'default' || serviceTier === 'standard') return 'standard';

    return undefined;
}

function noteMalformedRecord(state: CodexScanState, timestampMs: number, count = 1) {
    state.malformedRecords += count;

    const timestamps = (state.malformedRecordTimestamps ??= []);

    for (let index = 0; index < count; index++) timestamps.push(timestampMs);
}

function codexAttribution(state: CodexScanState, timestampMs: number): CodexRequestAttribution {
    return {
        timestampMs,
        model: state.model,
        turnId: state.turnId,
        speed: state.speed,
        sawThreadSettings: state.sawThreadSettings,
    };
}

function codexRequestRecord(
    state: CodexScanState,
    usage: CodexTokenUsage,
    { timestampMs, model, turnId, speed, sawThreadSettings }: CodexRequestAttribution,
): UsageRecord {
    const totals: UsageTokenTotals = {
        // Codex counts the cached portion inside input_tokens.
        uncachedInputTokens: usage.input_tokens - usage.cached_input_tokens - usage.cache_write_input_tokens,
        cachedInputTokens: usage.cached_input_tokens,
        cacheCreationTokens: usage.cache_write_input_tokens,
        outputTokens: usage.output_tokens,
        // Inside output_tokens, kept apart for the token mix.
        reasoningTokens: usage.reasoning_output_tokens,
    };

    return {
        provider: 'codex',
        timestampMs,
        model,
        sessionId: state.sessionId,
        totals,
        reportedCostUsd: null,
        speed,
        ...(!sawThreadSettings && state.modelProvider === 'openai' && state.sessionId.length > 0 && turnId.length > 0
            ? { unresolvedServiceTierTurnId: turnId }
            : {}),
        dedupeKey: null,
    };
}

/**
 * A Codex rollout line's usage records, or empty for any line T3 doesn't count,
 * updating `state` with what the line tells later ones. Identified request-ledger
 * entries report spending independently of context snapshots; legacy snapshots
 * validate request deltas against cumulative counters.
 */
export function parseCodexLine(line: string, state: CodexScanState): readonly UsageRecord[] {
    let record: unknown;

    try {
        record = JSON.parse(line);
    } catch {
        return [];
    }

    if (!isObject(record)) return [];

    const payload = record.payload;

    if (!isObject(payload)) return [];

    if (record.type === 'session_meta') {
        // Only the first meta is this file's own session; a fork repeats its ancestors' after it.
        if (state.sawSessionMeta) return [];

        state.sawSessionMeta = true;

        const id = payload.id ?? payload.session_id;

        if (typeof id === 'string') state.sessionId = id;

        if (typeof payload.model_provider === 'string') state.modelProvider = payload.model_provider;

        const metaTimestampMs = parseTimestampMs(record.timestamp);

        if (metaTimestampMs !== null && isForkedSessionMeta(payload)) {
            state.suppressingForkCopies = true;
            state.forkCopyAnchorMs = metaTimestampMs;
        }

        return [];
    }

    if (record.type === 'turn_context') {
        state.requestLedgerActive = false;

        if (typeof payload.model === 'string') state.model = payload.model;

        state.turnId =
            typeof payload.turn_id === 'string' && typeof payload.model === 'string' && payload.model.length > 0
                ? payload.turn_id
                : '';

        return [];
    }

    // Request ledgers include spending that context snapshots can omit.
    if (record.type === 'token_usage_record') {
        const timestampMs = parseTimestampMs(record.timestamp);
        const usage = readCodexTokenUsage(payload.usage);

        if (timestampMs === null || usage === null || state.model.length === 0) return [];

        if (isForkCopy(state, timestampMs)) return [];

        const responseId = payload.response_id;

        if (typeof responseId === 'string' && responseId.length > 0) {
            const pending = state.unreportedRequests ?? [];

            state.requestLedgerActive = true;
            for (const request of pending) {
                state.lastCumulativeUsage = advanceCodexUsage(state.lastCumulativeUsage, request.usage);
            }
            state.lastCumulativeUsage = advanceCodexUsage(state.lastCumulativeUsage, usage);
            dateCodexBaseline(state, timestampMs);
            delete state.unreportedRequests;

            return [
                ...pending.map((request) => codexRequestRecord(state, request.usage, request)),
                {
                    ...codexRequestRecord(state, usage, codexAttribution(state, timestampMs)),
                    dedupeKey: JSON.stringify(['codex', state.sessionId, responseId]),
                },
            ];
        }

        state.requestLedgerActive = false;
        (state.unreportedRequests ??= []).push({ ...codexAttribution(state, timestampMs), usage });

        return [];
    }

    if (payload.type === 'thread_settings_applied') {
        state.sawThreadSettings = true;

        // Codex omits the tier when none was requested; any tier it doesn't name bills as standard.
        if (isObject(payload.thread_settings))
            state.speed = codexServiceTier(payload.thread_settings.service_tier) ?? 'standard';

        return [];
    }

    if (payload.type !== 'token_count' || !isObject(payload.info)) return [];

    const info = payload.info;

    // Codex may re-emit these counters once the model or timestamp is known.
    const timestampMs = parseTimestampMs(record.timestamp);

    if (timestampMs === null || state.model.length === 0) return [];

    const last = readCodexTokenUsage(info.last_token_usage);
    const hasCumulative = info.total_token_usage !== undefined && info.total_token_usage !== null;
    const cumulative = hasCumulative ? readCodexTokenUsage(info.total_token_usage) : null;

    if (isForkCopy(state, timestampMs)) {
        // Copied history is billed in the parent, but sets the child's baseline.
        const signature = last === null ? null : JSON.stringify(last);

        if (cumulative !== null) rebaseCodexUsage(state, cumulative, timestampMs);
        else if (!hasCumulative && last !== null && signature !== state.lastUsageSignature) {
            state.lastCumulativeUsage = advanceCodexUsage(state.lastCumulativeUsage, last);
            dateCodexBaseline(state, timestampMs);
        }

        state.lastUsageSignature = signature;

        return [];
    }

    // Context snapshots can rewind on resume and omit compaction spending; identified requests are authoritative.
    if (state.requestLedgerActive) {
        if (cumulative !== null) rebaseCodexUsage(state, cumulative, timestampMs);

        return [];
    }

    const previous = state.lastCumulativeUsage;
    const latestCumulativeAtMs = state.latestCumulativeAtMs;
    const pending = state.unreportedRequests;

    // A valid snapshot is the next baseline even when its request is malformed.
    if (cumulative !== null) rebaseCodexUsage(state, cumulative, timestampMs);

    if (last === null || (hasCumulative && cumulative === null)) {
        noteMalformedRecord(state, timestampMs);

        return [];
    }

    // Zero-component counters report context size, not a request.
    if (last.input_tokens + last.output_tokens === 0) {
        state.lastUsageSignature = null;

        return [];
    }

    if (cumulative !== null && previous !== null && sameUsage(cumulative, previous)) return [];

    if (last.total_tokens !== last.input_tokens + last.output_tokens) {
        noteMalformedRecord(state, timestampMs);

        return [];
    }

    const signature = JSON.stringify(last);
    let unreported: readonly CodexUnreportedRequest[] = [];

    if (cumulative !== null) {
        // A session resumed in a new Codex process restarts its cumulative counters at this request.
        const restarted = sameUsage(cumulative, last);
        const sequenceStart = JSON.stringify([timestampMs, last]);

        // Only the same event is a replay; a later request can restart with identical counters.
        if (restarted && sequenceStart === state.sequenceStartSignature) {
            state.lastCumulativeUsage = previous;

            if (latestCumulativeAtMs === undefined) delete state.latestCumulativeAtMs;

            return [];
        }

        const lowered = previous !== null && CODEX_USAGE_FIELDS.some((key) => cumulative[key] < previous[key]);
        const rewound = lowered && latestCumulativeAtMs !== undefined && timestampMs > latestCumulativeAtMs;
        const reconciled =
            previous === null || rewound
                ? readCodexTokenUsage(
                      Object.fromEntries(CODEX_USAGE_FIELDS.map((key) => [key, cumulative[key] - last[key]])),
                  ) !== null
                : CODEX_USAGE_FIELDS.every((key) => cumulative[key] - previous[key] === last[key]);

        if (!restarted && !reconciled) {
            const bridged = unreportedRequests(previous, cumulative, last, pending);

            if (bridged === null) {
                const replayed =
                    latestCumulativeAtMs !== undefined &&
                    (timestampMs < latestCumulativeAtMs ||
                        (timestampMs === latestCumulativeAtMs &&
                            lowered &&
                            cumulative.input_tokens + cumulative.output_tokens > 0));

                if (replayed) {
                    state.lastCumulativeUsage = previous;

                    if (pending !== undefined) state.unreportedRequests = pending;
                }

                noteMalformedRecord(state, timestampMs);

                return [];
            }

            unreported = bridged;
        } else if (!restarted && rewound) {
            noteMalformedRecord(state, timestampMs, discardedRequests(pending, last));
        }

        if (restarted) state.sequenceStartSignature = sequenceStart;
    } else {
        if (signature === state.lastUsageSignature) return [];

        // Advance the expected totals so a later cumulative re-emission is stale.
        const advanced = advanceCodexUsage(previous, last);

        if (advanced === null) {
            noteMalformedRecord(state, timestampMs);

            return [];
        }

        state.lastCumulativeUsage = advanced;
        dateCodexBaseline(state, timestampMs);
    }

    state.lastUsageSignature = signature;

    return [
        ...unreported.map((request) => codexRequestRecord(state, request.usage, request)),
        codexRequestRecord(state, last, codexAttribution(state, timestampMs)),
    ];
}

// T3 only parses Codex lines holding one of these: the rest carry no usage or state.
const CODEX_MARKERS = /"token_count"|"token_usage_record"|"turn_context"|"thread_settings_applied"|"session_meta"/;

/** Reads a Codex rollout's lines top to bottom, with one scan state. */
export function codexLineParser(): LineParser {
    const state = initialCodexScanState();

    return (line) => (CODEX_MARKERS.test(line) ? parseCodexLine(line, state) : []);
}
