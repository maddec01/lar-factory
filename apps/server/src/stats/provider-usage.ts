// Token usage from Pi, Muse and Grok transcripts, counted as T3 Code's usage page
// counts it. Ported from pingdotgg/t3code main at 7b89e29a6da8ce2dcb1ee1bb975f8ab0a440bbb6:
// - packages/provider-pi/src/server/usage.ts (`piUsageFormat`, `piUsageReader`);
// - packages/provider-muse/src/server/usage.ts (`museUsageFormat`, `museUsageReader`);
// - apps/server/src/usage/grokTranscriptUsage.ts (`grokUsageFormat`).

import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

import { createReadTrace } from './read-trace.ts';
import type { ReadTrace } from './read-trace.ts';
import { pinnedLists, walk } from './transcript-usage.ts';
import type { SessionTranscripts } from './transcript-usage.ts';
import { isObject, parseTimestampMs, recordTokens, tokenCount } from './usage-record.ts';
import type { LineParser, UsageRecord, UsageTokenTotals } from './usage-record.ts';

const nonEmpty = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 ? value : null);

// ---------------------------------------------------------------------------
// Pi
// ---------------------------------------------------------------------------

/** Pi model IDs are `<provider>/<rate model>`. */
export const piRateModel = (model: string): string => model.slice(model.indexOf('/') + 1);

export interface PiScanState {
    sessionId: string;
}

export const initialPiScanState = (): PiScanState => ({ sessionId: '' });

/** A Pi session JSONL line's usage records, or empty for lines T3 doesn't count. */
export function parsePiLine(line: string, state: PiScanState): readonly UsageRecord[] {
    let parsed: unknown;

    try {
        parsed = JSON.parse(line);
    } catch {
        return [];
    }

    if (!isObject(parsed)) return [];

    if (parsed.type === 'session') {
        const id = nonEmpty(parsed.id);

        if (id !== null) state.sessionId = id;

        return [];
    }

    const id = nonEmpty(parsed.id);
    const timestamp = typeof parsed.timestamp === 'string' ? parsed.timestamp : null;

    if (id === null || timestamp === null) return [];

    const timestampMs = parseTimestampMs(timestamp);

    if (timestampMs === null) return [];

    let usage: Record<string, unknown>;
    let provider: string | null = null;
    let rateModel: string | undefined;

    if (parsed.type === 'message') {
        if (!isObject(parsed.message)) return [];

        const msg = parsed.message;

        if (!isObject(msg.usage)) return [];

        if (msg.role === 'assistant') {
            provider = nonEmpty(msg.provider);

            const baseModel = nonEmpty(msg.model);

            if (provider === null || baseModel === null) return [];

            rateModel = nonEmpty(msg.responseModel) ?? baseModel;
            usage = msg.usage;
        } else if (msg.role === 'toolResult') {
            usage = msg.usage;
        } else {
            return [];
        }
    } else if (parsed.type === 'usage') {
        if (!isObject(parsed.usage)) return [];

        provider = nonEmpty(parsed.provider);

        const baseModel = nonEmpty(parsed.model);

        if (provider === null || baseModel === null) return [];

        rateModel = baseModel;
        usage = parsed.usage;
    } else if (parsed.type === 'compaction' || parsed.type === 'branch_summary') {
        if (!isObject(parsed.usage)) return [];

        usage = parsed.usage;
    } else {
        return [];
    }

    const model = provider !== null ? `${provider}/${rateModel}` : 'Tools/summaries';
    const outputTokens = tokenCount(usage.output);
    const totals: UsageTokenTotals = {
        // Pi's input/cache counters are already disjoint.
        uncachedInputTokens: tokenCount(usage.input),
        cachedInputTokens: tokenCount(usage.cacheRead),
        cacheCreationTokens: tokenCount(usage.cacheWrite),
        outputTokens,
        reasoningTokens: Math.min(outputTokens, tokenCount(usage.reasoning)),
    };
    const cost = isObject(usage.cost) ? usage.cost.total : undefined;
    // Omitted Pi rates default to zero; use shared estimates without positive transcript cost.
    const reportedCostUsd = typeof cost === 'number' && Number.isFinite(cost) && cost > 0 ? cost : null;

    if (recordTokens(totals) === 0 && reportedCostUsd === null) return [];

    return [
        {
            provider: 'pi',
            timestampMs,
            model,
            ...(rateModel === undefined ? {} : { rateModel }),
            sessionId: state.sessionId,
            totals,
            reportedCostUsd,
            speed: 'standard',
            // Forks preserve IDs/timestamps; short random IDs need timestamp/model to avoid cross-session collisions.
            dedupeKey: JSON.stringify(['pi', id, timestamp, model]),
        },
    ];
}

const PI_MARKERS = /"usage"|"session"/;

function piLineParser(): LineParser {
    const state = initialPiScanState();

    return (line) => (PI_MARKERS.test(line) ? parsePiLine(line, state) : []);
}

/**
 * Lists Pi session transcripts under `sessionsDir` (a Pi sessions directory, such as `~/.pi/agent/sessions`).
 * T3's Pi adapter stores the session file path as `nativeThreadRef.nativeId`, so sessions match by exact
 * resolved path first, with a fallback to session-ID filename suffix matching.
 */
export async function piSessions(
    sessionsDir: string,
    trace: ReadTrace = createReadTrace(),
): Promise<SessionTranscripts> {
    const byPath = new Map<string, string>();
    const byId = new Map<string, string[]>();

    for (const filePath of await walk(sessionsDir, trace)) {
        if (!filePath.endsWith('.jsonl')) continue;

        const resolved = resolve(filePath);

        byPath.set(resolved, filePath);

        const name = basename(filePath, '.jsonl');
        const underscore = name.lastIndexOf('_');
        const id = underscore === -1 ? name : name.slice(underscore + 1);

        if (id.length > 0) byId.set(id.toLowerCase(), [...(byId.get(id.toLowerCase()) ?? []), filePath]);
    }

    const files = (session: string) => {
        const matched = byPath.get(resolve(session));

        if (matched !== undefined) return [{ path: matched, parser: piLineParser }];

        if (isAbsolute(session) && session.endsWith('.jsonl')) return [{ path: session, parser: piLineParser }];

        return (byId.get(session.toLowerCase()) ?? []).map((path) => ({ path, parser: piLineParser }));
    };

    return { files, records: (session, pinned) => pinnedLists(files(session), pinned) };
}

// ---------------------------------------------------------------------------
// Muse
// ---------------------------------------------------------------------------

/** A Muse `session.jsonl` line's usage records, or empty for lines T3 doesn't count. */
export function parseMuseLine(line: string): readonly UsageRecord[] {
    let parsed: unknown;

    try {
        parsed = JSON.parse(line);
    } catch {
        return [];
    }

    if (!isObject(parsed)) return [];

    if (
        parsed.schema_version !== 1 ||
        parsed.record_type !== 'event' ||
        parsed.payload_type !== 'runtime.session' ||
        (parsed.payload_schema_version !== 1 && parsed.payload_schema_version !== 3)
    ) {
        return [];
    }

    const id = nonEmpty(parsed.id);
    const recordedAt = parsed.recorded_at;

    if (id === null || typeof recordedAt !== 'number' || !Number.isSafeInteger(recordedAt) || recordedAt < 0) {
        return [];
    }

    if (!isObject(parsed.stream) || parsed.stream.kind !== 'session') return [];

    const sessionId = nonEmpty(parsed.stream.id);

    if (sessionId === null || !isObject(parsed.payload) || !isObject(parsed.payload.event)) return [];

    const event = parsed.payload.event;

    if (event.kind !== 'model_completed' && event.kind !== 'automated_review_completed') return [];

    const model = nonEmpty(event.model) ?? (isObject(event.model) ? nonEmpty(event.model.model_id) : null);

    if (model === null || !isObject(event.usage)) return [];

    const usage = event.usage;
    const input = tokenCount(usage.input_tokens);
    const cachedInputTokens = Math.min(
        input,
        tokenCount(usage.cache_read_tokens ?? usage.cached_input_tokens ?? usage.cached_tokens),
    );
    const cacheCreationTokens = Math.min(input - cachedInputTokens, tokenCount(usage.cache_write_tokens));
    const outputTokens = tokenCount(usage.output_tokens);
    const totals: UsageTokenTotals = {
        // Muse's cache counters are subsets of input; reasoning is a subset of output.
        uncachedInputTokens: input - cachedInputTokens - cacheCreationTokens,
        cachedInputTokens,
        cacheCreationTokens,
        outputTokens,
        reasoningTokens: Math.min(outputTokens, tokenCount(usage.reasoning_tokens)),
    };

    if (recordTokens(totals) === 0) return [];

    const sourceRunRecordId = nonEmpty(parsed.payload.source_run_record_id);

    return [
        {
            provider: 'muse',
            timestampMs: Math.trunc(recordedAt / 1_000),
            model,
            sessionId,
            totals,
            reportedCostUsd: null,
            speed: 'standard',
            // Runtime envelopes can be copied into another session; source_run_record_id identifies the inference.
            dedupeKey: JSON.stringify(['muse', sourceRunRecordId ?? id]),
        },
    ];
}

const MUSE_MARKERS = /"model_completed"|"automated_review_completed"/;

const museLineParser = (): LineParser => (line) => (MUSE_MARKERS.test(line) ? parseMuseLine(line) : []);

/** Lists Muse session transcripts (`<home>/sessions/<session>/session.jsonl`). */
export async function museSessions(home: string, trace: ReadTrace = createReadTrace()): Promise<SessionTranscripts> {
    const paths = new Map<string, string[]>();

    for (const filePath of await walk(join(home, 'sessions'), trace)) {
        if (basename(filePath) !== 'session.jsonl') continue;

        const session = basename(dirname(filePath));

        if (session.length > 0) paths.set(session, [...(paths.get(session) ?? []), filePath]);
    }

    const files = (session: string) => (paths.get(session) ?? []).map((path) => ({ path, parser: museLineParser }));

    return { files, records: (session, pinned) => pinnedLists(files(session), pinned) };
}

// ---------------------------------------------------------------------------
// Grok (retired driver, legacy transcripts)
// ---------------------------------------------------------------------------

const GROK_COST_USD_TICKS_PER_DOLLAR = 10_000_000_000;

function grokCostTicksToUsd(ticks: unknown): number | null {
    if (typeof ticks !== 'number' || !Number.isFinite(ticks) || ticks < 0) return null;

    return ticks / GROK_COST_USD_TICKS_PER_DOLLAR;
}

interface GrokUsageTotals {
    inputTokens: number;
    outputTokens: number;
    cachedReadTokens: number;
    cacheCreationTokens: number;
    reasoningTokens: number;
    modelCalls: number;
    costUsdTicks: number | null;
}

function readGrokUsageTotals(value: unknown): GrokUsageTotals | null {
    if (!isObject(value)) return null;

    return {
        inputTokens: tokenCount(value.inputTokens),
        outputTokens: tokenCount(value.outputTokens),
        cachedReadTokens: tokenCount(value.cachedReadTokens),
        cacheCreationTokens: tokenCount(value.cacheCreationTokens),
        reasoningTokens: tokenCount(value.reasoningTokens),
        modelCalls: tokenCount(value.modelCalls),
        costUsdTicks:
            typeof value.costUsdTicks === 'number' && Number.isFinite(value.costUsdTicks) ? value.costUsdTicks : null,
    };
}

function grokTotalsToUsage(totals: GrokUsageTotals): UsageTokenTotals {
    const cachedInputTokens = totals.cachedReadTokens;
    const cacheCreationTokens = totals.cacheCreationTokens;
    // Grok reports `inputTokens` inclusive of the cached portion, matching Codex.
    const uncachedInputTokens = Math.max(0, totals.inputTokens - cachedInputTokens - cacheCreationTokens);
    const outputTokens = totals.outputTokens;

    return {
        uncachedInputTokens,
        cachedInputTokens,
        cacheCreationTokens,
        outputTokens,
        reasoningTokens: Math.min(outputTokens, totals.reasoningTokens),
    };
}

/** A Grok `updates.jsonl` line's usage records, or empty for lines T3 doesn't count. */
export function parseGrokLine(line: string): readonly UsageRecord[] {
    let parsed: unknown;

    try {
        parsed = JSON.parse(line);
    } catch {
        return [];
    }

    if (!isObject(parsed) || !isObject(parsed.params)) return [];

    const params = parsed.params;

    if (!isObject(params.update)) return [];

    const update = params.update;

    if (update.sessionUpdate !== 'turn_completed' || !isObject(update.usage)) return [];

    const usage = update.usage;
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
    const promptId = typeof update.prompt_id === 'string' ? update.prompt_id : null;

    let timestampMs: number | null = null;

    if (isObject(params._meta)) {
        const agentTs = params._meta.agentTimestampMs;

        if (typeof agentTs === 'number' && Number.isFinite(agentTs)) timestampMs = agentTs;
    }

    if (timestampMs === null && typeof parsed.timestamp === 'number' && Number.isFinite(parsed.timestamp)) {
        timestampMs = parsed.timestamp > 1e12 ? parsed.timestamp : parsed.timestamp * 1000;
    }

    if (timestampMs === null) return [];

    const topLevel = readGrokUsageTotals(usage);

    if (topLevel === null) return [];

    const modelEntries: { model: string; totals: GrokUsageTotals }[] = [];

    if (isObject(usage.modelUsage)) {
        for (const [model, raw] of Object.entries(usage.modelUsage)) {
            if (model.length === 0) continue;

            const totals = readGrokUsageTotals(raw);

            if (totals !== null) modelEntries.push({ model, totals });
        }
    }

    if (modelEntries.length === 0) {
        const totals = grokTotalsToUsage(topLevel);

        if (recordTokens(totals) === 0) return [];

        return [
            {
                provider: 'grok',
                timestampMs,
                model: 'grok',
                sessionId,
                totals,
                reportedCostUsd: grokCostTicksToUsd(topLevel.costUsdTicks),
                speed: 'standard',
                ...(topLevel.modelCalls > 1 ? { modelCalls: topLevel.modelCalls } : {}),
                dedupeKey: promptId === null ? null : `${sessionId}:${promptId}:${timestampMs}:grok`,
            },
        ];
    }

    const topLevelCostUsd = grokCostTicksToUsd(topLevel.costUsdTicks);
    let usedTickedCostUsd = 0;
    let untickedTokenDenominator = 0;

    for (const entry of modelEntries) {
        const tokens = recordTokens(grokTotalsToUsage(entry.totals));

        if (tokens === 0) continue;

        if (entry.totals.costUsdTicks !== null) usedTickedCostUsd += grokCostTicksToUsd(entry.totals.costUsdTicks) ?? 0;
        else untickedTokenDenominator += tokens;
    }

    const remainingCostUsd = topLevelCostUsd === null ? null : Math.max(0, topLevelCostUsd - usedTickedCostUsd);
    const results: UsageRecord[] = [];

    for (const entry of modelEntries) {
        const totals = grokTotalsToUsage(entry.totals);
        const tokens = recordTokens(totals);

        if (tokens === 0) continue;

        let reportedCostUsd = grokCostTicksToUsd(entry.totals.costUsdTicks);

        if (reportedCostUsd === null && remainingCostUsd !== null && untickedTokenDenominator > 0) {
            reportedCostUsd = remainingCostUsd * (tokens / untickedTokenDenominator);
        }

        const calls =
            entry.totals.modelCalls > 0 ? entry.totals.modelCalls : modelEntries.length === 1 ? topLevel.modelCalls : 1;

        results.push({
            provider: 'grok',
            timestampMs,
            model: entry.model,
            sessionId,
            totals,
            reportedCostUsd,
            speed: 'standard',
            ...(calls > 1 ? { modelCalls: calls } : {}),
            dedupeKey: promptId === null ? null : `${sessionId}:${promptId}:${timestampMs}:${entry.model}`,
        });
    }

    return results;
}

const grokLineParser = (): LineParser => (line) => (line.includes('"turn_completed"') ? parseGrokLine(line) : []);

/** Lists legacy Grok session transcripts (`<home>/sessions/<session>/updates.jsonl`). */
export async function grokSessions(home: string, trace: ReadTrace = createReadTrace()): Promise<SessionTranscripts> {
    const paths = new Map<string, string[]>();

    for (const filePath of await walk(join(home, 'sessions'), trace)) {
        if (basename(filePath) !== 'updates.jsonl') continue;

        const session = basename(dirname(filePath));

        if (session.length > 0) paths.set(session, [...(paths.get(session) ?? []), filePath]);
    }

    const files = (session: string) => (paths.get(session) ?? []).map((path) => ({ path, parser: grokLineParser }));

    return { files, records: (session, pinned) => pinnedLists(files(session), pinned) };
}
