import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { Agent, fetch as directFetch } from 'undici';

import { findApplicationRoot, getAppDataDir, getModuleDirectory } from '@/shared/index.js';
import type { AnyRecord as Row, MonitorModelPrice, MonitorPricing, MonitorTierPrice, MonitorTokens } from '@/shared/index.js';

/**
 * API-equivalent pricing for Token Monitor cost estimates.
 *
 * Prices come from the MIT-licensed LiteLLM catalog (BerriAI/litellm
 * `model_prices_and_context_window.json`, the same public source ccusage and
 * tokscale use). Only first-party list prices are kept: Anthropic, OpenAI,
 * Google (Gemini API / Vertex), xAI (Grok) and DeepSeek. DeepSeek's open-weight snapshots that
 * LiteLLM lists only through a host use Novita's price. A bundled snapshot keeps
 * costs available offline; the server refreshes it at most once a day.
 */
/** Used by this service and `scripts/token-monitor-pricing-snapshot.ts` as the public catalog URL. */
export const PRICING_SOURCE_URL =
  'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
const REFRESH_MS = 24 * 3600_000;
const RETRY_MS = 30 * 60_000;
const FETCH_TIMEOUT_MS = 30_000;
const FIRST_PARTY_BARE = new Set(['anthropic', 'openai', 'vertex_ai-language-models']);
/** Raised when entries gain fields or providers; an older on-disk cache is then ignored instead of missing prices for a day. */
const CATALOG_VERSION = 3;
const SERVICE_TIERS = ['priority', 'ultrafast', 'flex'] as const;
const EFFORT_SUFFIX = /-(?:minimal|low|medium|high|xhigh|extra-high|max|thinking|fast|latest|\d{8}|\d+[km])$/;
// Short release-channel tags such as `-trial`, `-n` or `-s`. Numeric tails (a different version)
// and long tails (e.g. `-orchestrator`) stay unmatched.
const SHORT_TAG_SUFFIX = /-[a-z][a-z0-9]{0,4}$/;
// Antigravity route and placeholder IDs that older AGY builds reported instead of the public
// Gemini 4 model names. Copied verbatim from upstream token-monitor v0.106.0
// `src/shared/history.js` (ANTIGRAVITY_MODEL_ALIASES, MIT, aligned with tokscale 4.24). Used only
// to look up a price; the reported label stays as evidence. Unlisted route IDs stay unpriced.
const ANTIGRAVITY_MODEL_ALIASES = new Map([
  ['gemini-flash-worker-agy', 'gemini-4-hydrogen'],
  ['gemini-pro-orchestrator-neon', 'gemini-4-neon'],
  ['gemini-pro-orchestrator-g1-pro', 'gemini-4-argon'],
  ['gemini-pro-orchestrator-argon', 'gemini-4-argon'],
  ['gemini-pro-orchestrator', 'gemini-4-carbon'],
  ['model_placeholder_m669', 'gemini-4-hydrogen'],
  ['model_placeholder_m537', 'gemini-4-neon'],
  ['model_placeholder_m668', 'gemini-4-argon'],
  ['model_placeholder_m681', 'gemini-4-argon'],
  ['model_placeholder_m667', 'gemini-4-carbon'],
  ['model_placeholder_m532', 'gemini-4-neon'],
  ['model_placeholder_m533', 'gemini-4-neon'],
  ['model_placeholder_m534', 'gemini-4-neon'],
  ['model_placeholder_m535', 'gemini-4-neon'],
  ['model_placeholder_m525', 'gemini-4-hydrogen'],
  ['model_placeholder_m526', 'gemini-4-hydrogen'],
  ['model_placeholder_m527', 'gemini-4-hydrogen'],
  ['model_placeholder_m528', 'gemini-4-hydrogen'],
  ['model_placeholder_m427', 'gemini-4-carbon'],
  ['model_placeholder_m437', 'gemini-4-carbon'],
  ['model_placeholder_m438', 'gemini-4-carbon'],
  ['model_placeholder_m417', 'gemini-4-argon'],
  ['model_placeholder_m418', 'gemini-4-argon'],
  ['model_placeholder_m419', 'gemini-4-argon'],
  // Not in the upstream table. AGY's own response metadata always pairs these two IDs with the
  // display names `Gemini 4 Neon (XHigh)` and `Gemini 4 Hydrogen (High)`.
  ['gemini-4-neon-control', 'gemini-4-neon'],
  ['gemini-4-hydrogen-tiered', 'gemini-4-hydrogen'],
]);

/** Compact catalog rates: USD per token. */
type PricingCatalogRates = { i: number; o: number; cr?: number; cw?: number; cw1h?: number };
/**
 * `lc` is the prompt size above which the whole request is billed at the `long` rates. `t` holds the
 * complete rates of each non-standard tier (`long`, `priority`, `priority_long`, `fast`, ...).
 */
type PricingCatalogEntry = PricingCatalogRates & { p: string; lc?: number; t?: Record<string, PricingCatalogRates> };
type PricingCatalog = { version?: number; fetchedAt: number; source: string; entries: Record<string, PricingCatalogEntry> };

const appRoot = findApplicationRoot(getModuleDirectory(import.meta.url));
const bundledPath = path.join(appRoot, 'plugins/token-monitor/vendor/pricing-snapshot.json');

function price(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Reads one complete set of rates; tiers without their own cache price keep the standard tier's relative discount. */
function readRates(value: Row, suffix: string, base?: PricingCatalogRates): PricingCatalogRates | null {
  const i = price(value[`input_cost_per_token${suffix}`]);
  const o = price(value[`output_cost_per_token${suffix}`]);
  if (i === undefined || o === undefined) return null;
  const rates: PricingCatalogRates = { i, o };
  const scale = base && base.i > 0 ? i / base.i : 1;
  const cr = price(value[`cache_read_input_token_cost${suffix}`]) ?? (base?.cr === undefined ? undefined : base.cr * scale);
  const cw = price(value[`cache_creation_input_token_cost${suffix}`]) ?? (base?.cw === undefined ? undefined : base.cw * scale);
  const cw1h = price(value[`cache_creation_input_token_cost_above_1hr${suffix}`]) ?? (base?.cw1h === undefined ? undefined : base.cw1h * scale);
  if (cr !== undefined) rates.cr = cr;
  if (cw !== undefined) rates.cw = cw;
  if (cw1h !== undefined) rates.cw1h = cw1h;
  return rates;
}

/** Collects the surcharge tiers LiteLLM lists for one model: long context, OpenAI service tiers and Claude fast mode. */
function readTiers(value: Row, base: PricingCatalogRates): Pick<PricingCatalogEntry, 'lc' | 't'> {
  const tiers: Record<string, PricingCatalogRates> = {};
  const thresholds = Object.keys(value)
    .map(key => Number(/^input_cost_per_token_above_(\d+)k_tokens$/.exec(key)?.[1]))
    .filter(limit => limit > 0);
  const threshold = thresholds.length ? Math.min(...thresholds) : 0;
  const longSuffix = `_above_${threshold}k_tokens`;
  const long = threshold ? readRates(value, longSuffix, base) : null;
  if (long) tiers.long = long;
  for (const tier of SERVICE_TIERS) {
    const rates = readRates(value, `_${tier}`, base);
    if (rates) tiers[tier] = rates;
    const longRates = long ? readRates(value, `${longSuffix}_${tier}`, base) : null;
    if (longRates) tiers[`${tier}_long`] = longRates;
  }
  const fast = price(value.provider_specific_entry?.fast);
  if (fast) {
    tiers.fast = Object.fromEntries(Object.entries(base).map(([key, rate]) => [key, rate * fast])) as PricingCatalogRates;
  }
  return { ...(long ? { lc: threshold * 1000 } : {}), ...(Object.keys(tiers).length ? { t: tiers } : {}) };
}

/**
 * Keeps first-party chat list prices from the raw LiteLLM catalog. Used by the background refresh
 * and by `scripts/token-monitor-pricing-snapshot.ts`, which regenerates `vendor/pricing-snapshot.json`.
 */
export function filterLiteLlmCatalog(raw: Row): Record<string, PricingCatalogEntry> {
  const entries: Record<string, PricingCatalogEntry> = {};
  for (const [key, listed] of Object.entries(raw || {})) {
    if (!listed || typeof listed !== 'object' || key === 'sample_spec') continue;
    // LiteLLM publishes some current names only as an alias, e.g. `gemini/gemini-4-helium`.
    const alias = (listed as Row).alias_of;
    const value = (typeof alias === 'string' ? raw[alias] : listed) as Row | undefined;
    if (!value || typeof value !== 'object') continue;
    const provider = String(value.litellm_provider || '');
    const deepSeek = /^(?:novita\/)?deepseek\/(deepseek-[^/]+)$/.exec(key);
    const firstParty = deepSeek
      ? provider === 'deepseek' || provider === 'novita'
      : key.includes('/')
        ? (provider === 'gemini' && /^gemini\/[^/]+$/.test(key))
          || (provider === 'xai' && /^xai\/[^/]+$/.test(key))
        : FIRST_PARTY_BARE.has(provider);
    if (!firstParty) continue;
    const mode = value.mode;
    if (mode !== undefined && mode !== 'chat' && mode !== 'responses') continue;
    const base = readRates(value, '');
    if (!base) continue;
    const target = deepSeek ? `deepseek/${deepSeek[1]}` : key;
    // DeepSeek's own price wins over a host's price for the same snapshot.
    if (deepSeek && entries[target]?.p === 'deepseek') continue;
    entries[target] = { p: provider, ...base, ...readTiers(value, base) };
  }
  return entries;
}

/**
 * Lower-cased label without a context tag (`[1m]`) or provider prefix. AGY and Cursor display names
 * become IDs (`Gemini 4 Neon (High)` → `gemini-4-neon-high`, `Grok 4.7 256K Extra High` →
 * `grok-4.7-256k-extra-high`). Cursor's `cursor-grok-*` prefix is stripped, and DeepSeek IDs lose a
 * relay prefix and regain the dotted version (`sn-deepseek-v4-1-flash-1214` → `deepseek-v4.1-flash-1214`).
 */
function cleanModelName(model: string): string {
  return model.replace(/[\u200b-\u200d\ufeff]/g, '').trim().toLowerCase()
    .replace(/\[[^\]]*\]$/, '')
    .replace(/^(?:anthropic|openai|google|models|gemini|deepseek|xai|x-ai)\//, '')
    .replace(/\s*\(([a-z]+)\)$/, '-$1')
    .replace(/\s+/g, '-')
    .replace(/^cursor-(?=grok-)/, '')
    .replace(/^claude-(opus|sonnet|haiku|fable)-(\d+)\.(\d+)/, 'claude-$1-$2-$3')
    .replace(/^[a-z]{2,3}-(?=deepseek-)/, '')
    .replace(/^(deepseek-v\d+)-(\d)(?=-|$)/, '$1.$2');
}

/**
 * Public Gemini 4 name for a listed AGY route ID, also after removing effort suffixes
 * (`gemini-pro-orchestrator-high`). Short channel tags are not removed here, so an unlisted
 * `gemini-pro-orchestrator-<tag>` is never folded into the bare `gemini-pro-orchestrator` alias.
 */
function antigravityAlias(model: string): string | undefined {
  let name = cleanModelName(model);
  for (;;) {
    const target = ANTIGRAVITY_MODEL_ALIASES.get(name);
    if (target || !EFFORT_SUFFIX.test(name)) return target;
    name = name.replace(EFFORT_SUFFIX, '');
  }
}

/** Model-name candidates from most to least specific; the first is the cleaned name itself. */
function pricingCandidates(model: string): string[] {
  const name = cleanModelName(model);
  const out: string[] = [];
  const push = (value: string) => { if (value && !out.includes(value)) out.push(value); };
  push(name);
  let current = name;
  while (EFFORT_SUFFIX.test(current)) { current = current.replace(EFFORT_SUFFIX, ''); push(current); }
  // Drop at most two short channel tags, keeping a family-version-variant name (three segments).
  for (let step = 0; step < 2 && SHORT_TAG_SUFFIX.test(current); step += 1) {
    const next = current.replace(SHORT_TAG_SUFFIX, '');
    if (next.split('-').length < 3) break;
    current = next;
    push(current);
    while (EFFORT_SUFFIX.test(current)) { current = current.replace(EFFORT_SUFFIX, ''); push(current); }
  }
  return out;
}

/**
 * Resolves a reported/requested model label to first-party list prices, or null when unknown.
 * Used by the pricing service and its tests; never maps to a different numeric version. Listed
 * Antigravity route IDs are priced as their upstream Gemini 4 alias only when the label itself
 * has no catalog entry.
 */
export function resolveModelPrice(catalog: PricingCatalog, model: string): MonitorModelPrice | null {
  if (!model || model === '__unattributed') return null;
  const rates = (entry: PricingCatalogRates): MonitorTierPrice => {
    const cacheWrite = entry.cw ?? entry.i;
    return { input: entry.i, output: entry.o, cacheRead: entry.cr ?? entry.i, cacheWrite, cacheWrite1h: entry.cw1h ?? cacheWrite };
  };
  const lookup = (name: string, match: (index: number) => MonitorModelPrice['match']): MonitorModelPrice | null => {
    for (const [index, candidate] of pricingCandidates(name).entries()) {
      for (const key of [candidate, `gemini/${candidate}`, `deepseek/${candidate}`, `xai/${candidate}`]) {
        const entry = catalog.entries[key];
        if (!entry) continue;
        return {
          model,
          matchedKey: key,
          match: match(index),
          provider: entry.p,
          ...rates(entry),
          ...(entry.lc ? { longContextAbove: entry.lc } : {}),
          ...(entry.t ? { tiers: Object.fromEntries(Object.entries(entry.t).map(([tier, value]) => [tier, rates(value)])) } : {}),
        };
      }
    }
    return null;
  };
  const direct = lookup(model, index => (index === 0 ? 'exact' : 'normalized'));
  if (direct) return direct;
  const alias = antigravityAlias(model);
  return alias ? lookup(alias, () => 'alias') : null;
}

/**
 * Names the surcharge tier that applies to one request, or null at the standard rate. `serviceTier`
 * must come from the response; a tier the catalog does not price is ignored rather than guessed.
 */
function monitorBillingTier(modelPrice: MonitorModelPrice | null, promptTokens: number, serviceTier?: string | null): string | null {
  if (!modelPrice?.tiers) return null;
  const long = Boolean(modelPrice.longContextAbove && promptTokens > modelPrice.longContextAbove);
  const service = serviceTier && modelPrice.tiers[serviceTier] ? serviceTier : null;
  if (service && long && modelPrice.tiers[`${service}_long`]) return `${service}_long`;
  return service ?? (long && modelPrice.tiers.long ? 'long' : null);
}

/**
 * USD for one disjoint token bucket, including the surcharge of its `billing` tiers. Mirrors the
 * client's `computeMonitorTokenCost`. Used by the lifetime ledger and the supplemental usage scan.
 */
export function monitorTokenUsd(tokens: Partial<MonitorTokens>, modelPrice: MonitorModelPrice): number {
  const usd = (bucket: Partial<MonitorTokens>, rates: MonitorTierPrice) => {
    // Reasoning is already part of output. One-hour writes are a subset of cache writes.
    const writes = bucket.cacheWrite ?? 0;
    const longWrites = Math.min(writes, bucket.cacheWrite1h ?? 0);
    return (bucket.input ?? 0) * rates.input + (bucket.output ?? 0) * rates.output + (bucket.cacheRead ?? 0) * rates.cacheRead
      + (writes - longWrites) * rates.cacheWrite + longWrites * rates.cacheWrite1h;
  };
  let total = usd(tokens, modelPrice);
  for (const [tier, bucket] of Object.entries(tokens.billing ?? {})) {
    const rates = modelPrice.tiers?.[tier];
    if (rates) total += usd(bucket, rates) - usd(bucket, modelPrice);
  }
  return total;
}

function validCatalog(value: unknown): PricingCatalog | null {
  const row = value as PricingCatalog | null;
  if (!row || typeof row !== 'object' || typeof row.fetchedAt !== 'number' || !row.entries || typeof row.entries !== 'object') return null;
  return Object.keys(row.entries).length > 0 ? row : null;
}

async function readCatalogFile(file: string): Promise<PricingCatalog | null> {
  try { return validCatalog(JSON.parse(await readFile(file, 'utf8'))); } catch { return null; }
}

/** Public catalog download; a direct connection is tried only after a configured proxy fails. */
async function downloadCatalog(): Promise<Row> {
  const init = { headers: { Accept: 'application/json', 'User-Agent': 'mintcli-token-monitor' }, redirect: 'error' as const };
  try {
    const response = await fetch(PRICING_SOURCE_URL, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!response.ok) throw new Error('pricing request failed');
    return await response.json() as Row;
  } catch (error) {
    if (!process.env.HTTPS_PROXY && !process.env.https_proxy && !process.env.ALL_PROXY && !process.env.all_proxy) throw error;
    const dispatcher = new Agent();
    try {
      const response = await directFetch(PRICING_SOURCE_URL, { ...init, dispatcher, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!response.ok) throw new Error('pricing request failed');
      return await response.json() as Row;
    } finally { await dispatcher.destroy(); }
  }
}

/** Used by the Token Monitor service (through `pricingService`); tests inject paths and a fake download. */
export function createPricingService(options: {
  cachePath?: string;
  bundledPath?: string;
  download?: () => Promise<Row>;
  refresh?: boolean;
  now?: () => number;
} = {}) {
  const cachePath = options.cachePath ?? path.join(getAppDataDir(), 'token-monitor', 'pricing-catalog.json');
  const snapshotPath = options.bundledPath ?? bundledPath;
  const download = options.download ?? downloadCatalog;
  const refreshEnabled = options.refresh ?? (process.env.NODE_ENV !== 'test' && process.env.MINTCLI_PRICING_OFFLINE !== '1');
  const now = options.now ?? Date.now;
  let catalog: PricingCatalog | null = null;
  let origin: MonitorPricing['origin'] = 'none';
  let loading: Promise<void> | null = null;
  let refreshing: Promise<void> | null = null;
  let nextRefreshAt = 0;
  let lastError: string | null = null;
  const resolved = new Map<string, MonitorModelPrice | null>();

  const install = (next: PricingCatalog, from: MonitorPricing['origin']) => {
    catalog = next;
    origin = from;
    resolved.clear();
  };

  const load = () => {
    loading ??= (async () => {
      const saved = await readCatalogFile(cachePath);
      const cached = saved?.version === CATALOG_VERSION ? saved : null;
      const bundled = await readCatalogFile(snapshotPath);
      if (cached && (!bundled || cached.fetchedAt >= bundled.fetchedAt)) install(cached, 'cache');
      else if (bundled) install(bundled, 'bundled');
      nextRefreshAt = catalog ? catalog.fetchedAt + REFRESH_MS : 0;
    })();
    return loading;
  };

  const refresh = () => {
    if (!refreshEnabled || refreshing || now() < nextRefreshAt) return;
    refreshing = (async () => {
      try {
        const entries = filterLiteLlmCatalog(await download());
        if (Object.keys(entries).length < 20) throw new Error('pricing catalog looks incomplete');
        const next: PricingCatalog = { version: CATALOG_VERSION, fetchedAt: now(), source: PRICING_SOURCE_URL, entries };
        await mkdir(path.dirname(cachePath), { recursive: true, mode: 0o700 });
        const temporary = `${cachePath}.${process.pid}.tmp`;
        await writeFile(temporary, JSON.stringify(next), { mode: 0o600 });
        await rename(temporary, cachePath);
        install(next, 'live');
        nextRefreshAt = now() + REFRESH_MS;
        lastError = null;
      } catch {
        nextRefreshAt = now() + RETRY_MS;
        lastError = '价格表在线刷新失败，暂用本地缓存价格';
      }
    })().finally(() => { refreshing = null; });
  };

  return {
    /** Returns list prices for the given model labels; refreshes the catalog in the background when stale. */
    async pricing(models: Iterable<string | null | undefined>): Promise<MonitorPricing> {
      await load();
      refresh();
      const result: Record<string, MonitorModelPrice | null> = {};
      for (const model of models) {
        if (typeof model !== 'string' || !model || model in result) continue;
        if (!catalog) { result[model] = null; continue; }
        if (!resolved.has(model)) resolved.set(model, resolveModelPrice(catalog, model));
        result[model] = resolved.get(model) ?? null;
      }
      return {
        currency: 'USD',
        basis: 'api-list-price',
        source: 'LiteLLM model_prices_and_context_window.json',
        sourceUrl: PRICING_SOURCE_URL,
        origin,
        updatedAt: catalog?.fetchedAt ?? null,
        error: lastError,
        models: result,
      };
    },
    /** Returns a tier resolver over the loaded catalog, so token aggregation can split surcharged requests. */
    async billingTiers(): Promise<(model: string, promptTokens: number, serviceTier?: string | null) => string | null> {
      await load();
      return (model, promptTokens, serviceTier) => {
        if (!catalog) return null;
        if (!resolved.has(model)) resolved.set(model, resolveModelPrice(catalog, model));
        return monitorBillingTier(resolved.get(model) ?? null, promptTokens, serviceTier);
      };
    },
    /** Test hook: waits for an in-flight background refresh. */
    async settle() { await loading; await refreshing; },
  };
}

/** Used by the Token Monitor service for the current server instance. */
export const pricingService = createPricingService();
