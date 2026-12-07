// API cost of usage records, priced as T3 Code's usage page prices them. Ported from
// pingdotgg/t3code main at 7b89e29a6da8ce2dcb1ee1bb975f8ab0a440bbb6:
// - apps/server/src/usage/usagePricing.ts: the rate table, model-name normalisation,
//   1-hour cache-write rates, context tiers, speed tiers, first-party bare aliases,
//   overrides, `rateModel` lookup and provider-reported costs
//   (`parseRateTable`, `createOverrideRateTable`, `lookupRate`, `priceUsage`);
// - apps/server/src/usage/usageAggregation.ts: model aliases (`resolveModelAliases`,
//   `#mapModel`), applied before a record is priced.
// Pure: item-stats.ts reads the rate table, and t3/t3-settings.ts T3's settings.

import type { UsageProvider, UsageRecord, UsageSpeed, UsageTokenTotals } from './usage-record.ts';

interface TokenRates {
    inputCostPerToken: number;
    outputCostPerToken: number;
    cacheReadCostPerToken: number;
    cacheCreationCostPerToken: number;
    /** Cache writes with a 1-hour TTL; the 5-minute rate when unpublished. */
    cacheCreation1hCostPerToken: number;
}

interface SpeedRates extends TokenRates {
    fast: TokenRates | null;
    ultrafast: TokenRates | null;
}

/** A request whose prompt exceeds `thresholdTokens` bills every token at this tier. */
interface ContextTier {
    thresholdTokens: number;
    rate: SpeedRates;
}

/** A model's rates; LiteLLM's `*_flex` and `*_batches` variants aren't in transcripts, so aren't priced. */
interface ModelRate extends SpeedRates {
    /** Sorted by descending threshold. */
    contextTiers: readonly ContextTier[];
}

export type RateTable = ReadonlyMap<string, ModelRate>;

/** A user's price for a model, per million tokens, as T3's `UsageModelPriceOverride`; omitted cache rates use the input rate. */
export interface PriceOverride {
    inputCostPerMillionTokens: number;
    outputCostPerMillionTokens: number;
    cacheReadCostPerMillionTokens?: number;
    cacheWriteCostPerMillionTokens?: number;
}

export function createOverrideRateTable(overrides: Readonly<Record<string, PriceOverride>>): RateTable {
    return new Map(
        Object.entries(overrides).map(([model, prices]) => {
            const cacheCreationCostPerToken =
                (prices.cacheWriteCostPerMillionTokens ?? prices.inputCostPerMillionTokens) / 1_000_000;

            return [
                model.trim(),
                {
                    inputCostPerToken: prices.inputCostPerMillionTokens / 1_000_000,
                    outputCostPerToken: prices.outputCostPerMillionTokens / 1_000_000,
                    cacheReadCostPerToken:
                        (prices.cacheReadCostPerMillionTokens ?? prices.inputCostPerMillionTokens) / 1_000_000,
                    cacheCreationCostPerToken,
                    cacheCreation1hCostPerToken: cacheCreationCostPerToken,
                    fast: null,
                    ultrafast: null,
                    contextTiers: [],
                },
            ];
        }),
    );
}

type LiteLlmEntry = Readonly<Record<string, unknown>>;

function finiteNumber(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Anthropic bills cache reads at a discount and cache writes at a premium. When the
 * standard tier omits them, cached input is priced as plain input rather than as free,
 * and a missing 1-hour write rate falls back to the 5-minute rate.
 */
function readTokenRates(
    entry: LiteLlmEntry,
    suffix: string,
    standard?: TokenRates,
    outputFallback?: number,
): TokenRates | null {
    const input = finiteNumber(entry[`input_cost_per_token${suffix}`]);
    const output = finiteNumber(entry[`output_cost_per_token${suffix}`]) ?? outputFallback ?? null;

    if (input === null || output === null) return null;

    const cacheRate = (
        name: string,
        field: 'cacheReadCostPerToken' | 'cacheCreationCostPerToken' | 'cacheCreation1hCostPerToken',
        fallback = input,
    ) =>
        finiteNumber(entry[`${name}${suffix}`]) ??
        (standard !== undefined && standard.inputCostPerToken > 0
            ? (standard[field] / standard.inputCostPerToken) * input
            : fallback);
    const cacheCreationCostPerToken = cacheRate('cache_creation_input_token_cost', 'cacheCreationCostPerToken');

    return {
        inputCostPerToken: input,
        outputCostPerToken: output,
        cacheReadCostPerToken: cacheRate('cache_read_input_token_cost', 'cacheReadCostPerToken'),
        cacheCreationCostPerToken,
        cacheCreation1hCostPerToken: cacheRate(
            'cache_creation_input_token_cost_above_1hr',
            'cacheCreation1hCostPerToken',
            cacheCreationCostPerToken,
        ),
    };
}

function scaleTokenRates(rates: TokenRates, multiple: number): TokenRates {
    return {
        inputCostPerToken: rates.inputCostPerToken * multiple,
        outputCostPerToken: rates.outputCostPerToken * multiple,
        cacheReadCostPerToken: rates.cacheReadCostPerToken * multiple,
        cacheCreationCostPerToken: rates.cacheCreationCostPerToken * multiple,
        cacheCreation1hCostPerToken: rates.cacheCreation1hCostPerToken * multiple,
    };
}

function fastMultiplier(entry: LiteLlmEntry): number | null {
    const specific = entry['provider_specific_entry'];

    if (typeof specific !== 'object' || specific === null) return null;

    const fast = finiteNumber((specific as Record<string, unknown>)['fast']);

    return fast !== null && fast > 0 ? fast : null;
}

function readSpeedRates(entry: LiteLlmEntry, standard: TokenRates, suffix = ''): SpeedRates {
    const multiple = fastMultiplier(entry);

    return {
        ...standard,
        fast:
            multiple === null
                ? readTokenRates(entry, `${suffix}_priority`, standard)
                : scaleTokenRates(standard, multiple),
        ultrafast: readTokenRates(entry, `${suffix}_ultrafast`, standard),
    };
}

const CONTEXT_TIER_INPUT_KEY = /^input_cost_per_token_above_(\d{1,7})k_tokens(?:_priority|_ultrafast)?$/;

/** Fields a tier omits fall back to base rates, so a priority-only tier still prices standard requests at base. */
function readContextTiers(entry: LiteLlmEntry, base: TokenRates): ContextTier[] {
    const thresholds = new Set<string>();

    for (const key of Object.keys(entry)) {
        const match = CONTEXT_TIER_INPUT_KEY.exec(key);

        if (match !== null) thresholds.add(match[1]!);
    }

    return [...thresholds]
        .map((threshold) => {
            const suffix = `_above_${threshold}k_tokens`;
            const standard = readTokenRates(entry, suffix, base, base.outputCostPerToken) ?? base;

            return {
                thresholdTokens: Number(threshold) * 1_000,
                rate: readSpeedRates(entry, standard, suffix),
            };
        })
        .toSorted((a, b) => b.thresholdTokens - a.thresholdTokens);
}

// LiteLLM prefixes for the model makers' own APIs; their price beats a cloud's or reseller's for a bare name.
const FIRST_PARTY_PROVIDERS = new Set(['anthropic', 'deepseek', 'gemini', 'meta', 'mistral', 'openai', 'xai']);

/**
 * The rate table from LiteLLM's price document. Entries without both an input and an
 * output rate are dropped: a half-priced model would under-report cost.
 */
export function parseRateTable(document: unknown): RateTable {
    const table = new Map<string, ModelRate>();

    if (typeof document !== 'object' || document === null) return table;

    for (const [name, raw] of Object.entries(document as Record<string, unknown>)) {
        if (typeof raw !== 'object' || raw === null) continue;

        const entry = raw as LiteLlmEntry;
        const standard = readTokenRates(entry, '');

        if (standard === null) continue;

        const key = normalizeRateKey(name);

        if (key.length === 0) continue;

        table.set(key, {
            ...readSpeedRates(entry, standard),
            contextTiers: readContextTiers(entry, standard),
        });
    }

    const aliasCandidates = new Map<string, { rate: ModelRate | null; firstParty: boolean }>();

    for (const [key, rate] of table) {
        const slash = key.indexOf('/');
        const alias = slash === -1 ? bedrockBaseModelName(key) : bareModelName(key);

        if (alias.length === 0 || alias === key || table.has(alias)) continue;

        const firstParty = slash !== -1 && FIRST_PARTY_PROVIDERS.has(key.slice(0, slash));
        const held = aliasCandidates.get(alias);

        if (held === undefined || (firstParty && !held.firstParty)) {
            aliasCandidates.set(alias, { rate, firstParty });
        } else if (held.rate !== null && firstParty === held.firstParty) {
            aliasCandidates.set(alias, { rate: mergeAliasRate(held.rate, rate), firstParty });
        }
    }
    for (const [alias, { rate }] of aliasCandidates) if (rate !== null) table.set(alias, rate);

    return table;
}

function sameTokenRates(a: TokenRates | null, b: TokenRates | null): boolean {
    if (a === null || b === null) return a === b;

    return (
        a.inputCostPerToken === b.inputCostPerToken &&
        a.outputCostPerToken === b.outputCostPerToken &&
        a.cacheReadCostPerToken === b.cacheReadCostPerToken &&
        a.cacheCreationCostPerToken === b.cacheCreationCostPerToken &&
        a.cacheCreation1hCostPerToken === b.cacheCreation1hCostPerToken
    );
}

// Resellers often omit speed and context tiers, so a missing tier fills from the other entry instead of conflicting.
function mergeSpeedRates(a: SpeedRates, b: SpeedRates): SpeedRates | null {
    const fast = a.fast ?? b.fast;
    const ultrafast = a.ultrafast ?? b.ultrafast;

    if (
        !sameTokenRates(a, b) ||
        !sameTokenRates(fast, b.fast ?? fast) ||
        !sameTokenRates(ultrafast, b.ultrafast ?? ultrafast)
    ) {
        return null;
    }

    return { ...a, fast, ultrafast };
}

function mergeContextTiers(a: readonly ContextTier[], b: readonly ContextTier[]): readonly ContextTier[] | null {
    if (a.length === 0) return b;

    if (b.length === 0) return a;

    if (a.length !== b.length) return null;

    const merged: ContextTier[] = [];

    for (const [index, tier] of a.entries()) {
        const other = b[index]!;
        const rate = mergeSpeedRates(tier.rate, other.rate);

        if (tier.thresholdTokens !== other.thresholdTokens || rate === null) return null;

        merged.push({ thresholdTokens: tier.thresholdTokens, rate });
    }

    return merged;
}

function mergeAliasRate(a: ModelRate, b: ModelRate): ModelRate | null {
    const speeds = mergeSpeedRates(a, b);
    const contextTiers = mergeContextTiers(a.contextTiers, b.contextTiers);

    return speeds === null || contextTiers === null ? null : { ...speeds, contextTiers };
}

function promptTokens(totals: UsageTokenTotals): number {
    return totals.uncachedInputTokens + totals.cachedInputTokens + totals.cacheCreationTokens;
}

// A tier without the requested speed keeps the base tier's rate for that speed.
function ratesAt(rate: ModelRate, speed: UsageSpeed, totals: UsageTokenTotals, modelCalls?: number): TokenRates {
    // Tiers apply per request; a multi-call turn sums its calls, so compare the average.
    const prompt = promptTokens(totals) / Math.max(1, modelCalls ?? 1);
    const tier = rate.contextTiers.find((candidate) => prompt > candidate.thresholdTokens)?.rate;

    if (speed === 'standard') return tier ?? rate;

    return tier?.[speed] ?? rate[speed] ?? tier ?? rate;
}

function normalizeRateKey(model: string): string {
    return model.trim().toLowerCase();
}

function bareModelName(key: string): string {
    const slash = key.lastIndexOf('/');

    return slash === -1 ? key : key.slice(slash + 1);
}

// Only Bedrock's base ID gives a bare alias; its regional (us., eu.) and GovCloud IDs carry markups.
function bedrockBaseModelName(key: string): string {
    return key.startsWith('anthropic.') ? key.slice('anthropic.'.length) : key;
}

/** Drops a bracketed variant suffix such as Claude Code's 1M context tier `[1m]`: priced at the base tier. */
function stripVariantSuffix(key: string): string {
    const bracket = key.indexOf('[');

    return bracket === -1 ? key : key.slice(0, bracket);
}

/** Never billed (`<synthetic>`), or a bare family name ambiguous across generations. */
const UNPRICEABLE_MODELS = new Set(['<synthetic>', 'synthetic', 'opus', 'sonnet', 'haiku', 'fable']);

const resolvedRates = new WeakMap<RateTable, Map<string, ModelRate | null>>();

function lookupRate(table: RateTable, model: string): ModelRate | null {
    let resolved = resolvedRates.get(table);

    if (resolved === undefined) {
        resolved = new Map();
        resolvedRates.set(table, resolved);
    }

    let rate = resolved.get(model);

    if (rate === undefined) {
        const key = stripVariantSuffix(normalizeRateKey(model));
        const bareName = bareModelName(key);

        rate = bareName.length === 0 || UNPRICEABLE_MODELS.has(bareName) ? null : (table.get(key) ?? null);
        resolved.set(model, rate);
    }

    return rate;
}

export type CostSource = 'modelPriced' | 'providerReported' | 'unpriced';

export type PricedRecord = Pick<
    UsageRecord,
    'model' | 'rateModel' | 'totals' | 'cacheCreation1hTokens' | 'speed' | 'modelCalls' | 'reportedCostUsd'
>;

function recordRate(table: RateTable, record: PricedRecord): ModelRate | null {
    const rate = record.rateModel === undefined ? null : lookupRate(table, record.rateModel);

    return rate ?? lookupRate(table, record.model);
}

function listCost(record: PricedRecord, rates: TokenRates): number {
    const { totals } = record;
    const oneHour = Math.min(record.cacheCreation1hTokens ?? 0, totals.cacheCreationTokens);

    return (
        totals.uncachedInputTokens * rates.inputCostPerToken +
        totals.cachedInputTokens * rates.cacheReadCostPerToken +
        (totals.cacheCreationTokens - oneHour) * rates.cacheCreationCostPerToken +
        oneHour * rates.cacheCreation1hCostPerToken +
        totals.outputTokens * rates.outputCostPerToken
    );
}

/**
 * A record's cost: a user's override first, then the provider's own cost, then the
 * rate table. Reasoning is inside output, so it isn't charged again.
 */
export function priceUsage(
    table: RateTable,
    record: PricedRecord,
    overrides?: RateTable,
    model = record.model,
): { costUsd: number; costSource: CostSource } {
    const { totals, reportedCostUsd } = record;
    const target = model === record.model ? record : { ...record, model };
    const override = overrides?.get(target.model.trim());
    const reported =
        override === undefined && reportedCostUsd !== null && Number.isFinite(reportedCostUsd) ? reportedCostUsd : null;

    // T3 also splits a priced record's cost by category, which only its usage page shows.
    if (reported !== null) return { costUsd: reported, costSource: 'providerReported' };

    const rate = override ?? recordRate(table, target);

    if (rate === null) return { costUsd: 0, costSource: 'unpriced' };

    return {
        costUsd: listCost(target, ratesAt(rate, target.speed, totals, target.modelCalls)),
        costSource: 'modelPriced',
    };
}

/** Each aliased model's final target, following chains; a model in a cycle keeps its own name. */
export function resolveModelAliases(aliases: Readonly<Record<string, string>>): ReadonlyMap<string, string> {
    const models = Object.keys(aliases);
    const memo = new Map<string, string | null>();

    for (const model of models) {
        if (memo.has(model)) continue;

        const path: string[] = [];
        let target = model;

        while (Object.hasOwn(aliases, target) && !memo.has(target)) {
            path.push(target);
            // Null marks both the active walk and paths that end in a cycle.
            memo.set(target, null);
            target = aliases[target]!;
        }

        const terminal = Object.hasOwn(aliases, target) ? (memo.get(target) ?? null) : target;

        for (const alias of path) memo.set(alias, terminal);
    }

    const resolved = new Map<string, string>();

    for (const model of models) {
        const target = memo.get(model);

        if (target !== null && target !== undefined) resolved.set(model, target);
    }

    return resolved;
}

/** What T3 prices with: its rate table, and the user's overrides and model aliases from its settings. */
export interface Pricing {
    rates: RateTable;
    overrides: RateTable;
    aliases: ReadonlyMap<string, string>;
    rateModel?: (provider: UsageProvider, model: string) => string | undefined;
}

/** Aliases use the target's rate; only an unpriced target goes through the provider's own rate naming. */
function mapModel(record: UsageRecord, pricing: Pricing): UsageRecord {
    const model = pricing.aliases.get(record.model);

    if (model === undefined) return record;

    const { rateModel: _rateModel, ...rest } = record;
    const rateModel =
        lookupRate(pricing.rates, model) === null ? pricing.rateModel?.(record.provider, model) : undefined;

    return rateModel === undefined ? { ...rest, model } : { ...rest, model, rateModel };
}

/** The records' API cost, as T3 sums it; null when none of them could be priced. */
export function apiCost(records: Iterable<UsageRecord>, pricing: Pricing): number | null {
    let total = 0;
    let priced = false;

    for (const record of records) {
        const { costUsd, costSource } = priceUsage(pricing.rates, mapModel(record, pricing), pricing.overrides);

        total += costUsd;

        if (costSource !== 'unpriced') priced = true;
    }

    return priced ? total : null;
}
