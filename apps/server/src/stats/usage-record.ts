// One API response's usage, as T3 Code counts it, and the helpers its usage
// drivers share. Ported from pingdotgg/t3code main at
// 7b89e29a6da8ce2dcb1ee1bb975f8ab0a440bbb6: packages/provider-core/src/server/usage.ts
// (`UsageRecord`, `tokenCount`, `totalTokens`, `parseTimestampMs`).

/** A record's tokens by category; reasoning is inside output, as T3 has it. */
export interface UsageTokenTotals {
    uncachedInputTokens: number;
    cachedInputTokens: number;
    cacheCreationTokens: number;
    outputTokens: number;
    reasoningTokens: number;
}

export type UsageSpeed = 'standard' | 'fast' | 'ultrafast';

export type UsageProvider = 'claude' | 'codex' | 'grok' | 'cursor' | 'opencode' | 'antigravity' | 'pi' | 'muse';

/** One API response's usage, as T3's `UsageRecord`. */
export interface UsageRecord {
    provider: UsageProvider;
    timestampMs: number;
    model: string;
    rateModel?: string;
    sessionId: string;
    totals: UsageTokenTotals;
    /** The part of `totals.cacheCreationTokens` written with a 1-hour TTL. */
    cacheCreation1hTokens?: number;
    /** The provider's own cost, when the transcript records one. */
    reportedCostUsd: number | null;
    speed: UsageSpeed;
    /** Number of underlying model requests summed into a turn summary when > 1. */
    modelCalls?: number;
    /** A Codex turn whose speed tier only T3's own history can tell. */
    unresolvedServiceTierTurnId?: string;
    /** Deduplication key across repeated blocks or copied files; null when nothing identifies the record. */
    dedupeKey: string | null;
}

/** A transcript line's usage records, or empty for a line with none. */
export type LineParser = (line: string) => readonly UsageRecord[];

export function tokenCount(value: unknown): number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

/** Total tokens of one record; reasoning is inside output and is not added again. */
export function recordTokens(totals: UsageTokenTotals): number {
    return totals.uncachedInputTokens + totals.cachedInputTokens + totals.cacheCreationTokens + totals.outputTokens;
}

export function parseTimestampMs(value: unknown): number | null {
    if (typeof value !== 'string') return null;

    const parsed = Date.parse(value);

    return Number.isNaN(parsed) ? null : parsed;
}

export const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null;
