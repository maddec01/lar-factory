// Fixtures ported from T3 Code's apps/server/src/usage/usagePricing.test.ts
// (pingdotgg/t3code main at f054d1b8018721bd997d99cbb918a7b17bf098a4), with the
// costs T3 gives for them.

import assert from 'node:assert/strict';
import { test } from 'vite-plus/test';

import { apiCost, createOverrideRateTable, parseRateTable, priceUsage, resolveModelAliases } from './usage-pricing.ts';
import type { Pricing } from './usage-pricing.ts';
import type { UsageRecord, UsageSpeed } from './usage-record.ts';

const rate = (input: number, cacheRead?: number) => ({
    input_cost_per_token: input,
    output_cost_per_token: input * 5,
    ...(cacheRead === undefined ? {} : { cache_read_input_token_cost: cacheRead }),
});

const totals = {
    uncachedInputTokens: 1_000_000,
    cachedInputTokens: 1_000_000,
    cacheCreationTokens: 1_000_000,
    outputTokens: 1_000_000,
    reasoningTokens: 500_000,
};

const record = (model: string, reportedCostUsd: number | null = null, speed: UsageSpeed = 'standard') => ({
    model,
    totals,
    reportedCostUsd,
    speed,
});

const close = (actual: number, expected: number) =>
    assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);

test('custom token rates go ahead of public and provider-reported costs', () => {
    const table = parseRateTable({ 'example-model': rate(1) });
    const overrides = createOverrideRateTable({
        'example-model': {
            inputCostPerMillionTokens: 2,
            outputCostPerMillionTokens: 8,
            cacheReadCostPerMillionTokens: 0.5,
            cacheWriteCostPerMillionTokens: 3,
        },
    });

    for (const reported of [null, 99]) {
        assert.deepEqual(priceUsage(table, record('example-model', reported), overrides), {
            costUsd: 13.5,
            costSource: 'modelPriced',
        });
    }
});

function usage(model: string, input: number, extra: Partial<UsageRecord> = {}): UsageRecord {
    return {
        provider: 'claude',
        timestampMs: 0,
        model,
        sessionId: 's',
        dedupeKey: null,
        reportedCostUsd: null,
        speed: 'standard',
        totals: {
            uncachedInputTokens: input,
            cachedInputTokens: 0,
            cacheCreationTokens: 0,
            outputTokens: 0,
            reasoningTokens: 0,
        },
        ...extra,
    };
}

// oxlint-disable-next-line vitest/expect-expect -- close() asserts the cost
test("an item's API cost sums its records, after aliases, with overrides for the aliased model", () => {
    const pricing: Pricing = {
        rates: parseRateTable({ 'claude-opus-4-1': rate(1e-5), 'gpt-6-sol': rate(2e-6) }),
        overrides: createOverrideRateTable({
            'my-proxy-model': { inputCostPerMillionTokens: 3, outputCostPerMillionTokens: 3 },
        }),
        aliases: resolveModelAliases({ 'internal-opus': 'claude-opus-4-1', 'proxy-alias': 'my-proxy-model' }),
    };
    const cost = apiCost(
        [
            usage('claude-opus-4-1', 1000),
            usage('internal-opus', 1000),
            usage('proxy-alias', 1_000_000, { reportedCostUsd: 99 }),
            usage('gpt-6-sol', 1000, { speed: 'fast', reportedCostUsd: 0.5 }),
            usage('mystery-model', 1_000_000),
        ],
        pricing,
    );

    close(cost ?? NaN, 0.01 + 0.01 + 3 + 0.5);
});

// oxlint-disable-next-line vitest/expect-expect -- close() asserts the cost
test('rate table handles 1h cache writes, context tiers with modelCalls, first-party bare aliases and Bedrock base IDs', () => {
    const table = parseRateTable({
        'anthropic/claude-opus-4-6': {
            input_cost_per_token: 5e-6,
            output_cost_per_token: 25e-6,
            cache_read_input_token_cost: 0.5e-6,
            cache_creation_input_token_cost: 6.25e-6,
            cache_creation_input_token_cost_above_1hr: 10e-6,
            input_cost_per_token_above_200k_tokens: 10e-6,
            output_cost_per_token_above_200k_tokens: 37.5e-6,
        },
        // Reseller with different price must lose to first-party anthropic/ for bare alias.
        'openrouter/claude-opus-4-6': {
            input_cost_per_token: 99e-6,
            output_cost_per_token: 99e-6,
        },
        // Bedrock base ID yields bare alias; regional prefix does not.
        'anthropic.claude-sonnet-4-5-v1:0': rate(3e-6),
        'us.anthropic.claude-haiku-4-5-v1:0': rate(1e-6),
    });

    // Under 200k prompt: standard tier + split 5m/1h cache write pricing.
    const standard = priceUsage(table, {
        model: 'claude-opus-4-6',
        totals: {
            uncachedInputTokens: 10_000,
            cachedInputTokens: 20_000,
            cacheCreationTokens: 100_000,
            outputTokens: 1_000,
            reasoningTokens: 0,
        },
        cacheCreation1hTokens: 40_000,
        reportedCostUsd: null,
        speed: 'standard',
    });

    close(standard.costUsd, 10_000 * 5e-6 + 20_000 * 0.5e-6 + 60_000 * 6.25e-6 + 40_000 * 10e-6 + 1_000 * 25e-6);

    // Above 200k prompt on a single call triggers the >200k tier; averaging across 2 calls stays in base tier.
    const singleHigh = priceUsage(table, {
        model: 'claude-opus-4-6',
        totals: {
            uncachedInputTokens: 250_000,
            cachedInputTokens: 0,
            cacheCreationTokens: 0,
            outputTokens: 1_000,
            reasoningTokens: 0,
        },
        reportedCostUsd: null,
        speed: 'standard',
    });

    close(singleHigh.costUsd, 250_000 * 10e-6 + 1_000 * 37.5e-6);

    const multiCall = priceUsage(table, {
        model: 'claude-opus-4-6',
        totals: {
            uncachedInputTokens: 250_000,
            cachedInputTokens: 0,
            cacheCreationTokens: 0,
            outputTokens: 1_000,
            reasoningTokens: 0,
        },
        modelCalls: 2,
        reportedCostUsd: null,
        speed: 'standard',
    });

    close(multiCall.costUsd, 250_000 * 5e-6 + 1_000 * 25e-6);

    // Bedrock base alias resolves; regional Bedrock ID does not create a bare alias.
    assert.equal(priceUsage(table, record('claude-sonnet-4-5-v1:0')).costSource, 'modelPriced');
    assert.equal(priceUsage(table, record('claude-haiku-4-5-v1:0')).costSource, 'unpriced');
});

// oxlint-disable-next-line vitest/expect-expect -- close() asserts the cost
test('model alias resolution drops cycles and applies provider rateModel fallback for unpriced targets', () => {
    const aliases = resolveModelAliases({
        a: 'b',
        b: 'custom/claude-opus-4-6',
        cycle1: 'cycle2',
        cycle2: 'cycle1',
        leadsIntoCycle: 'cycle1',
    });

    assert.deepEqual(
        [...aliases.entries()],
        [
            ['a', 'custom/claude-opus-4-6'],
            ['b', 'custom/claude-opus-4-6'],
        ],
    );

    const pricing: Pricing = {
        rates: parseRateTable({ 'claude-opus-4-6': rate(5e-6) }),
        overrides: createOverrideRateTable({}),
        aliases,
        rateModel: (provider, model) => (provider === 'pi' ? model.slice(model.indexOf('/') + 1) : undefined),
    };
    const cost = apiCost([usage('a', 1_000_000, { provider: 'pi', rateModel: 'ignored-before-alias' })], pricing);

    close(cost ?? NaN, 5);
});
