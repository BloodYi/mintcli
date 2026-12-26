import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createPricingService, filterLiteLlmCatalog, monitorTokenUsd, resolveModelPrice } from '../pricing.service.js';
import { createTokenMonitorService } from '../token-monitor.service.js';

const RAW_CATALOG = {
  sample_spec: { litellm_provider: 'anthropic', input_cost_per_token: 1, output_cost_per_token: 1 },
  'claude-opus-5-5': {
    litellm_provider: 'anthropic', mode: 'chat', input_cost_per_token: 4e-6, output_cost_per_token: 2e-5,
    cache_read_input_token_cost: 2e-7, cache_creation_input_token_cost: 5e-6, cache_creation_input_token_cost_above_1hr: 8e-6,
  },
  'claude-opus-5': { litellm_provider: 'anthropic', mode: 'chat', input_cost_per_token: 5e-6, output_cost_per_token: 2.5e-5 },
  'us.anthropic.claude-opus-5-5': { litellm_provider: 'bedrock_converse', mode: 'chat', input_cost_per_token: 9, output_cost_per_token: 9 },
  'gpt-6.1-sol': { litellm_provider: 'openai', mode: 'chat', input_cost_per_token: 2e-6, output_cost_per_token: 1e-5, cache_read_input_token_cost: 1e-7 },
  'gemini/gemini-4-neon': { litellm_provider: 'gemini', mode: 'chat', input_cost_per_token: 3e-6, output_cost_per_token: 1.5e-5, cache_read_input_token_cost: 1.5e-7 },
  'gemini/gemini-4-carbon': { litellm_provider: 'gemini', mode: 'chat', input_cost_per_token: 2e-6, output_cost_per_token: 1.2e-5 },
  'gemini/gemini-4-hydrogen': { litellm_provider: 'gemini', mode: 'chat', input_cost_per_token: 3e-7, output_cost_per_token: 2.5e-6 },
  'perplexity/google/gemini-4-neon': { litellm_provider: 'perplexity', mode: 'chat', input_cost_per_token: 1, output_cost_per_token: 1 },
  'gemini-pro': { litellm_provider: 'vertex_ai-language-models', mode: 'chat', input_cost_per_token: 5e-7, output_cost_per_token: 1.5e-6 },
  'text-embedding-9': { litellm_provider: 'openai', mode: 'embedding', input_cost_per_token: 1e-8, output_cost_per_token: 0 },
};

function catalog() {
  return { fetchedAt: 1, source: 'test', entries: filterLiteLlmCatalog(RAW_CATALOG) };
}

test('pricing keeps only first-party chat list prices', () => {
  const entries = filterLiteLlmCatalog(RAW_CATALOG);
  assert.deepEqual(Object.keys(entries).sort(), ['claude-opus-5', 'claude-opus-5-5', 'gemini-pro', 'gemini/gemini-4-carbon', 'gemini/gemini-4-hydrogen', 'gemini/gemini-4-neon', 'gpt-6.1-sol']);
  assert.deepEqual(entries['claude-opus-5-5'], { p: 'anthropic', i: 4e-6, o: 2e-5, cr: 2e-7, cw: 5e-6, cw1h: 8e-6 });
});

test('pricing resolves effort and channel suffixes without guessing other versions or families', () => {
  const prices = catalog();
  const exact = resolveModelPrice(prices, 'claude-opus-5-5');
  assert.equal(exact?.match, 'exact');
  assert.equal(exact?.cacheWrite1h, 8e-6);
  assert.equal(resolveModelPrice(prices, 'claude-opus-5-5[1m]')?.matchedKey, 'claude-opus-5-5');

  const effort = resolveModelPrice(prices, 'gemini-4-neon-high');
  assert.equal(effort?.matchedKey, 'gemini/gemini-4-neon');
  assert.equal(effort?.match, 'normalized');
  assert.equal(resolveModelPrice(prices, 'gemini-4-neon-trial')?.matchedKey, 'gemini/gemini-4-neon');
  assert.equal(resolveModelPrice(prices, 'claude-opus-5-5-medium')?.matchedKey, 'claude-opus-5-5');

  // A newer numeric version, a long unknown tail and unattributed usage remain unpriced.
  assert.equal(resolveModelPrice(prices, 'claude-opus-5-6'), null);
  assert.equal(resolveModelPrice(prices, 'gemini-pro-orchestrator-xenon'), null);
  assert.equal(resolveModelPrice(prices, 'gemini-pro-worker'), null);
  assert.equal(resolveModelPrice(prices, '__unattributed'), null);

  // Missing cache prices fall back to the input rate; missing 1-hour writes use the 5-minute rate.
  const codex = resolveModelPrice(prices, 'gpt-6.1-sol');
  assert.equal(codex?.cacheRead, 1e-7);
  assert.equal(codex?.cacheWrite, 2e-6);
  assert.equal(codex?.cacheWrite1h, 2e-6);
});

test('pricing maps listed older Antigravity route IDs to their upstream Gemini 4 names', () => {
  const prices = catalog();
  const carbon = resolveModelPrice(prices, 'gemini-pro-orchestrator');
  assert.equal(carbon?.model, 'gemini-pro-orchestrator');
  assert.equal(carbon?.matchedKey, 'gemini/gemini-4-carbon');
  assert.equal(carbon?.match, 'alias');
  assert.equal(carbon?.input, 2e-6);
  assert.equal(resolveModelPrice(prices, 'gemini-flash-worker-agy')?.matchedKey, 'gemini/gemini-4-hydrogen');
  assert.equal(resolveModelPrice(prices, 'MODEL_PLACEHOLDER_M537')?.matchedKey, 'gemini/gemini-4-neon');
  // The specific route wins over the bare orchestrator alias; effort suffixes are removed first.
  assert.equal(resolveModelPrice(prices, 'gemini-pro-orchestrator-neon')?.matchedKey, 'gemini/gemini-4-neon');
  assert.equal(resolveModelPrice(prices, 'gemini-pro-orchestrator-high')?.matchedKey, 'gemini/gemini-4-carbon');
  // Without a catalog price for the alias target the route ID stays unpriced.
  assert.equal(resolveModelPrice(prices, 'gemini-pro-orchestrator-argon'), null);
  // A catalog entry for the label itself takes precedence over the alias.
  const own = { ...prices, entries: { ...prices.entries, 'gemini-pro-orchestrator': { p: 'vertex_ai-language-models', i: 1e-6, o: 1e-6 } } };
  assert.equal(resolveModelPrice(own, 'gemini-pro-orchestrator')?.match, 'exact');
});

test('pricing service prefers a newer cache, refreshes in the background and survives download failures', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'monitor-pricing-'));
  const cachePath = path.join(directory, 'cache', 'pricing-catalog.json');
  const bundledPath = path.join(directory, 'bundled.json');
  await writeFile(bundledPath, JSON.stringify({ fetchedAt: 1000, source: 'bundled', entries: filterLiteLlmCatalog(RAW_CATALOG) }));
  let downloads = 0;
  // The bundled snapshot (fetchedAt 1000) is stale after a day.
  const stale = 1000 + 25 * 3600_000;
  let now = stale;
  const many = Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`gpt-test-${index}`, RAW_CATALOG['gpt-6.1-sol']]));
  try {
    const offline = createPricingService({ cachePath, bundledPath, refresh: false });
    const first = await offline.pricing(['claude-opus-5-5', 'unknown-model', 'claude-opus-5-5']);
    assert.equal(first.origin, 'bundled');
    assert.equal(first.updatedAt, 1000);
    assert.equal(first.models['claude-opus-5-5']?.input, 4e-6);
    assert.equal(first.models['unknown-model'], null);

    const failing = createPricingService({
      cachePath, bundledPath, now: () => now, refresh: true,
      download: async () => { downloads += 1; throw new Error('offline'); },
    });
    await failing.pricing(['claude-opus-5-5']);
    await failing.settle();
    const afterFailure = await failing.pricing(['claude-opus-5-5']);
    assert.equal(afterFailure.origin, 'bundled');
    assert.match(afterFailure.error ?? '', /刷新失败/);
    assert.equal(downloads, 1, 'a failed refresh waits before retrying');

    const online = createPricingService({
      cachePath, bundledPath, now: () => now, refresh: true,
      download: async () => { downloads += 1; return { ...RAW_CATALOG, ...many }; },
    });
    await online.pricing([]);
    await online.settle();
    const refreshed = await online.pricing(['gpt-test-3']);
    assert.equal(refreshed.origin, 'live');
    assert.equal(refreshed.updatedAt, stale);
    assert.equal(refreshed.models['gpt-test-3']?.output, 1e-5);
    const saved = JSON.parse(await readFile(cachePath, 'utf8'));
    assert.equal(saved.fetchedAt, stale);

    now = stale + 1000;
    const restarted = createPricingService({ cachePath, bundledPath, refresh: false });
    assert.equal((await restarted.pricing([])).origin, 'cache');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('Claude 1-hour cache writes reach per-model usage and monitor payloads carry list prices', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'monitor-cost-claude-'));
  const file = path.join(directory, 'claude.jsonl');
  const usage = (write5m: number, write1h: number) => ({
    input_tokens: 10, output_tokens: 100, cache_read_input_tokens: 1000,
    cache_creation_input_tokens: write5m + write1h,
    cache_creation: { ephemeral_5m_input_tokens: write5m, ephemeral_1h_input_tokens: write1h },
  });
  await writeFile(file, [
    { timestamp: '2026-12-03T01:00:00.000Z', type: 'user', message: { content: 'hi' } },
    { uuid: 'a', timestamp: '2026-12-03T01:00:02.000Z', type: 'assistant', message: { id: 'm1', model: 'claude-opus-5-5', usage: usage(0, 400), content: [{ type: 'text', text: 'one' }] } },
    { timestamp: '2026-12-03T01:00:03.000Z', type: 'user', message: { content: [{ type: 'tool_result', content: 'ok' }] } },
    { uuid: 'b', timestamp: '2026-12-03T01:00:05.000Z', type: 'assistant', message: { id: 'm2', model: 'claude-opus-5-5', usage: usage(100, 0), content: [{ type: 'text', text: 'two' }] } },
  ].map(row => JSON.stringify(row)).join('\n'));
  const session = { session_id: 'claude-cost', provider: 'claude', jsonl_path: file };
  const requested: string[][] = [];
  const service = createTokenMonitorService({
    getSession: () => session,
    listSessions: () => [session],
    readPricing: async models => {
      requested.push(models);
      return { currency: 'USD', basis: 'api-list-price', source: 'test', sourceUrl: 'https://example.invalid', origin: 'bundled', updatedAt: 1, error: null,
        models: Object.fromEntries(models.map(model => [model, resolveModelPrice(catalog(), model)])) };
    },
  });
  try {
    const snap = await service.snapshot('claude-cost');
    const row = snap.modelUsage.find((item: { model: string }) => item.model === 'claude-opus-5-5');
    assert.equal(row.tokens.cacheWrite, 500);
    assert.equal(row.tokens.cacheWrite1h, 400);
    assert.equal(row.reportedTokens.cacheWrite1h, 400);
    assert.equal(snap.pricing?.models['claude-opus-5-5']?.cacheWrite1h, 8e-6);

    const history = await service.sessions();
    assert.equal(history.models[0].tokens.cacheWrite1h, 400);
    assert.ok(history.pricing?.models['claude-opus-5-5']);
    assert.ok(requested.every(models => models.includes('claude-opus-5-5')));

    // Pricing is decoration only: a failing price table must not hide usage.
    const resilient = createTokenMonitorService({
      getSession: () => session,
      listSessions: () => [session],
      readPricing: async () => { throw new Error('boom'); },
    });
    const plain = await resilient.snapshot('claude-cost');
    assert.equal(plain.totals.cacheWrite, 500);
    assert.equal('pricing' in plain, false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('pricing reads surcharge tiers, aliases and DeepSeek prices from the catalog', async () => {
  const entries = filterLiteLlmCatalog({
    'gpt-9': {
      litellm_provider: 'openai', mode: 'chat', input_cost_per_token: 2e-6, output_cost_per_token: 1e-5, cache_read_input_token_cost: 2e-7,
      input_cost_per_token_above_272k_tokens: 4e-6, output_cost_per_token_above_272k_tokens: 1.5e-5,
      input_cost_per_token_priority: 5e-6, output_cost_per_token_priority: 2.5e-5, cache_read_input_token_cost_priority: 5e-7,
    },
    'claude-opus-9': { litellm_provider: 'anthropic', mode: 'chat', input_cost_per_token: 4e-6, output_cost_per_token: 2e-5, provider_specific_entry: { fast: 2 } },
    'gemini/gemini-4-helium': { alias_of: 'gemini/gemini-4-helium-001' },
    'gemini/gemini-4-helium-001': { litellm_provider: 'gemini', mode: 'chat', input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 },
    'gemini/gemini-4-neon': { litellm_provider: 'gemini', mode: 'chat', input_cost_per_token: 3e-6, output_cost_per_token: 1.5e-5 },
    'gemini/gemini-4-hydrogen': { litellm_provider: 'gemini', mode: 'chat', input_cost_per_token: 3e-7, output_cost_per_token: 2.5e-6 },
    'novita/deepseek/deepseek-v4.1-flash-1214': { litellm_provider: 'novita', mode: 'chat', input_cost_per_token: 9e-8, output_cost_per_token: 3e-7 },
    'deepseek/deepseek-chat': { litellm_provider: 'deepseek', mode: 'chat', input_cost_per_token: 2e-7, output_cost_per_token: 4e-7 },
    'novita/deepseek/deepseek-chat': { litellm_provider: 'novita', mode: 'chat', input_cost_per_token: 9, output_cost_per_token: 9 },
    'novita/other/model': { litellm_provider: 'novita', mode: 'chat', input_cost_per_token: 9, output_cost_per_token: 9 },
  });
  const prices = { fetchedAt: 1, source: 'test', entries };
  const gpt = resolveModelPrice(prices, 'gpt-9')!;
  assert.equal(gpt.longContextAbove, 272_000);
  // Without a long-context cache price of its own, the cache discount of the standard tier applies.
  assert.ok(Math.abs(gpt.tiers!.long.cacheRead - 4e-7) < 1e-15);
  assert.equal(gpt.tiers!.priority.cacheRead, 5e-7);
  assert.equal(resolveModelPrice(prices, 'claude-opus-9')?.tiers?.fast.output, 4e-5);
  assert.equal(resolveModelPrice(prices, 'gemini-4-helium-high')?.input, 1e-6);
  assert.equal(resolveModelPrice(prices, 'sn-deepseek-v4-1-flash-1214')?.matchedKey, 'deepseek/deepseek-v4.1-flash-1214');
  assert.equal(resolveModelPrice(prices, 'deepseek-chat')?.input, 2e-7);
  assert.equal(resolveModelPrice(prices, 'other/model'), null);
  // AGY display names, and the two route IDs its own metadata pairs with these names.
  assert.equal(resolveModelPrice(prices, 'Gemini 4 Neon (XHigh)')?.matchedKey, 'gemini/gemini-4-neon');
  assert.equal(resolveModelPrice(prices, 'gemini-4-neon-control')?.match, 'alias');
  assert.equal(resolveModelPrice(prices, 'gemini-4-hydrogen-tiered-high')?.matchedKey, 'gemini/gemini-4-hydrogen');
  assert.equal(resolveModelPrice(prices, 'gemini-4-neon-unknown'), null);

  // A tier replaces the standard rate of its own tokens only.
  const long = { input: 300_000, output: 1000, cacheRead: 0, cacheWrite: 0 };
  const usd = monitorTokenUsd({ input: 400_000, output: 2000, cacheRead: 0, cacheWrite: 0, total: 402_000, billing: { long, unknown: long } }, gpt);
  assert.ok(Math.abs(usd - (100_000 * 2e-6 + 1000 * 1e-5 + 300_000 * 4e-6 + 1000 * 1.5e-5)) < 1e-9);

  const directory = await mkdtemp(path.join(os.tmpdir(), 'monitor-tiers-'));
  try {
    const bundledPath = path.join(directory, 'bundled.json');
    await writeFile(bundledPath, JSON.stringify({ version: 3, ...prices }));
    const tier = await createPricingService({ cachePath: path.join(directory, 'none.json'), bundledPath, refresh: false }).billingTiers();
    assert.equal(tier('gpt-9', 272_000), null);
    assert.equal(tier('gpt-9', 272_001), 'long');
    assert.equal(tier('gpt-9', 10, 'priority'), 'priority');
    assert.equal(tier('gpt-9', 10, 'default'), null);
    assert.equal(tier('claude-opus-9', 10, 'fast'), 'fast');
    assert.equal(tier('missing', 999_999, 'priority'), null);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('pricing includes first-party xAI Grok models and Cursor Grok display/effort variants', async () => {
  const entries = filterLiteLlmCatalog({
    'xai/grok-4.7': {
      litellm_provider: 'xai', mode: 'chat',
      input_cost_per_token: 2e-6, output_cost_per_token: 6e-6, cache_read_input_token_cost: 5e-7,
      input_cost_per_token_above_200k_tokens: 4e-6, output_cost_per_token_above_200k_tokens: 1.2e-5,
      cache_read_input_token_cost_above_200k_tokens: 1e-6,
    },
    'xai/grok-4.6': { litellm_provider: 'xai', mode: 'chat', input_cost_per_token: 2e-6, output_cost_per_token: 6e-6, cache_read_input_token_cost: 5e-7 },
    'xai/grok-4.5': { litellm_provider: 'xai', mode: 'chat', input_cost_per_token: 2e-6, output_cost_per_token: 6e-6, cache_read_input_token_cost: 3e-7 },
    'xai/grok-latest': { alias_of: 'xai/grok-4.7' },
    'xai/grok-imagine-image': { litellm_provider: 'xai', mode: 'image_generation', input_cost_per_token: 1, output_cost_per_token: 1 },
    'azure_ai/grok-4.7': { litellm_provider: 'azure_ai', mode: 'chat', input_cost_per_token: 9, output_cost_per_token: 9 },
  });
  assert.deepEqual(Object.keys(entries).sort(), ['xai/grok-4.5', 'xai/grok-4.6', 'xai/grok-4.7', 'xai/grok-latest']);

  const prices = { fetchedAt: 1, source: 'test', entries };
  assert.equal(resolveModelPrice(prices, 'grok-4.7')?.match, 'exact');
  assert.equal(resolveModelPrice(prices, 'xai/grok-4.7')?.matchedKey, 'xai/grok-4.7');
  assert.equal(resolveModelPrice(prices, 'x-ai/grok-4.7')?.matchedKey, 'xai/grok-4.7');
  assert.equal(resolveModelPrice(prices, 'grok-4.7-xhigh')?.matchedKey, 'xai/grok-4.7');
  assert.equal(resolveModelPrice(prices, 'grok-4.7-xhigh')?.match, 'normalized');
  assert.equal(resolveModelPrice(prices, 'grok-4.7-high-fast')?.matchedKey, 'xai/grok-4.7');
  assert.equal(resolveModelPrice(prices, 'Grok 4.7 256K Extra High')?.matchedKey, 'xai/grok-4.7');
  assert.equal(resolveModelPrice(prices, 'Grok 4.7 High Fast\u200b\u200b')?.matchedKey, 'xai/grok-4.7');
  assert.equal(resolveModelPrice(prices, 'cursor-grok-4.6-high')?.matchedKey, 'xai/grok-4.6');
  assert.equal(resolveModelPrice(prices, 'cursor-grok-4.5-high-fast')?.matchedKey, 'xai/grok-4.5');
  assert.equal(resolveModelPrice(prices, 'grok-4.8'), null);

  const grok47 = resolveModelPrice(prices, 'grok-4.7-xhigh')!;
  assert.equal(grok47.longContextAbove, 200_000);
  assert.equal(grok47.tiers?.long.input, 4e-6);
  assert.equal(grok47.tiers?.long.output, 1.2e-5);
  assert.equal(grok47.tiers?.long.cacheRead, 1e-6);

  const directory = await mkdtemp(path.join(os.tmpdir(), 'monitor-grok-tiers-'));
  try {
    const bundledPath = path.join(directory, 'bundled.json');
    await writeFile(bundledPath, JSON.stringify({ version: 3, ...prices }));
    const tier = await createPricingService({ cachePath: path.join(directory, 'none.json'), bundledPath, refresh: false }).billingTiers();
    assert.equal(tier('grok-4.7-xhigh', 200_000), null);
    assert.equal(tier('grok-4.7-xhigh', 200_001), 'long');
    assert.equal(tier('Grok 4.7 256K Extra High', 220_000), 'long');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
