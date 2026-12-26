import { getConnection, monitorSupplementDb } from '@/modules/database/index.js';
import type { AnyRecord, MonitorPricing, MonitorSessionModelUsage, MonitorSupplementRow, MonitorThinkTranslateSummary } from '@/shared/index.js';

import { monitorTokenUsd } from './pricing.service.js';

/** Bumped when the same tokens can cost more than before, e.g. long-context tiers. */
const PRICING_VERSION = 2;

/** Token Monitor checkpoints full-session snapshots. Concurrent, older or repeated reads cannot double count. */
export function recordUsage(rows: AnyRecord[], pricing?: MonitorPricing): void {
  const db = getConnection();
  const save = db.prepare(`
    INSERT INTO monitor_lifetime_usage(identity_hash, provider, tokens, usd, unpriced, pricing_version)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(identity_hash) DO UPDATE SET
      tokens = excluded.tokens, usd = MAX(usd, excluded.usd), pricing_version = excluded.pricing_version,
      unpriced = CASE WHEN excluded.tokens > tokens THEN excluded.unpriced ELSE MIN(unpriced, excluded.unpriced) END
    WHERE excluded.tokens > tokens OR (excluded.tokens = tokens
      AND (excluded.unpriced < unpriced OR excluded.pricing_version > pricing_version))
  `);
  db.transaction(() => {
    for (const row of rows) {
      const total = row.totals?.total;
      if (!Number.isSafeInteger(total) || total <= 0 || !row.sessionId) continue;
      let usd = 0;
      let priced = 0;
      for (const { model, tokens } of row.modelUsage as MonitorSessionModelUsage[]) {
        const rate = pricing?.models[model];
        if (!rate || typeof rate.input !== 'number') continue;
        usd += monitorTokenUsd(tokens, rate);
        priced += tokens.total;
      }
      const key = monitorSupplementDb.hashIdentity(row.provider, row.sessionId);
      // Without a price table nothing was repriced, so leave the row eligible for the next checkpoint.
      save.run(key, row.provider, total, usd, Math.max(0, total - priced), pricing ? PRICING_VERSION : 1);
    }
  })();
}

type Amount = { items: number; tokens: number; usd: number; unpriced: number };
const emptyAmount = (): Amount => ({ items: 0, tokens: 0, usd: 0, unpriced: 0 });

/** Provider whose accounts paid for a supplemental source; helper calls keep their own label. */
const SOURCE_PROVIDER: Record<string, string> = {
  'agy-session': 'antigravity', 'agy-unlisted': 'antigravity',
  'codex-subagent': 'codex', 'codex-unlisted': 'codex',
  'claude-subagent': 'claude', 'claude-unlisted': 'claude',
  'cursor-unlisted': 'cursor',
};

/** Model labels the ledger needs prices for. Used by the monitor service before `usageSummary`. */
export function supplementModels(translation?: MonitorThinkTranslateSummary): string[] {
  const models = new Set((translation?.models ?? []).map(row => row.model));
  for (const row of monitorSupplementDb.list()) for (const item of row.usage) models.add(item.model);
  return [...models];
}

/**
 * Token Monitor returns installation-wide aggregates only, with no transcript identifiers or content.
 *
 * `providers` are the sessions booked by checkpoints. `supplement` is usage those rows miss:
 * - AGY native conversations hold every request. A conversation linked to a booked session adds only
 *   what exceeds that session. Conversations without a link may belong to deleted sessions, so the
 *   whole unlinked group adds only what exceeds all booked AGY sessions without native records.
 *   The result is a lower bound and never counts a request twice.
 * - Transcripts already booked under their own id are skipped.
 */
export function usageSummary(pricing?: MonitorPricing, translation?: MonitorThinkTranslateSummary) {
  const booked = getConnection().prepare('SELECT identity_hash, provider, tokens, usd, unpriced FROM monitor_lifetime_usage')
    .all() as { identity_hash: string; provider: string; tokens: number; usd: number; unpriced: number }[];
  const providers = new Map<string, { provider: string; sessions: number; tokens: number; usd: number; unpriced: number }>();
  for (const row of booked) {
    const sum = providers.get(row.provider) ?? { provider: row.provider, sessions: 0, tokens: 0, usd: 0, unpriced: 0 };
    sum.sessions += 1;
    sum.tokens += row.tokens;
    sum.usd += row.usd;
    sum.unpriced += row.unpriced;
    providers.set(row.provider, sum);
  }

  const sources = new Map<string, Amount>();
  const add = (source: string, amount: Amount) => {
    if (amount.tokens <= 0 && amount.usd <= 0) return;
    const sum = sources.get(source) ?? emptyAmount();
    for (const key of ['items', 'tokens', 'usd', 'unpriced'] as const) sum[key] += amount[key];
    sources.set(source, sum);
  };
  const measure = (amount: Amount, usage: { model: string; tokens: Parameters<typeof monitorTokenUsd>[0] & { total: number } }[]) => {
    for (const { model, tokens } of usage) {
      const rate = pricing?.models[model];
      amount.tokens += tokens.total;
      if (rate) amount.usd += monitorTokenUsd(tokens, rate);
      else amount.unpriced += tokens.total;
    }
  };
  const beyond = (native: Amount, known: { tokens: number; usd: number }): Amount => {
    const tokens = Math.max(0, native.tokens - known.tokens);
    return { items: native.items, tokens, usd: Math.max(0, native.usd - known.usd), unpriced: Math.min(tokens, native.unpriced) };
  };

  const bookedByHash = new Map(booked.map(row => [row.identity_hash, row]));
  const nativeGroups = new Map<string, Amount>();
  const unlinked = emptyAmount();
  for (const row of monitorSupplementDb.list()) {
    // Translation runs are metered separately, including those whose conversation was not kept.
    if (row.source === 'agy-translate') continue;
    if (row.source !== 'agy') {
      if (bookedByHash.has(row.identity_hash)) continue;
      const amount = { ...emptyAmount(), items: row.items };
      measure(amount, row.usage);
      add(row.source, amount);
      continue;
    }
    const group = row.owner_hash ?? (bookedByHash.has(row.identity_hash) ? row.identity_hash : null);
    let amount = unlinked;
    if (group) {
      amount = nativeGroups.get(group) ?? emptyAmount();
      nativeGroups.set(group, amount);
    }
    amount.items += 1;
    measure(amount, row.usage);
  }
  const antigravity = providers.get('antigravity');
  for (const [group, native] of nativeGroups) {
    const known = bookedByHash.get(group);
    add(known ? 'agy-session' : 'agy-unlisted', beyond(native, known ?? { tokens: 0, usd: 0 }));
    // Native records name the exact model where the session only kept an unpriced display label.
    if (known && antigravity) {
      const nativePriced = native.tokens - native.unpriced;
      antigravity.unpriced -= Math.min(known.unpriced, Math.max(0, nativePriced - (known.tokens - known.unpriced)));
    }
  }
  const unmatched = { tokens: 0, usd: 0 };
  for (const row of booked) {
    if (row.provider !== 'antigravity' || nativeGroups.has(row.identity_hash)) continue;
    unmatched.tokens += row.tokens;
    unmatched.usd += row.usd;
  }
  add('agy-unlisted', beyond(unlinked, unmatched));

  if (translation) {
    const amount = { ...emptyAmount(), items: Math.max(0, translation.totalCalls - translation.cachedCalls - translation.failedCalls) };
    measure(amount, translation.models);
    add('think-translate', amount);
  }
  const supplement: MonitorSupplementRow[] = [...sources]
    .map(([source, amount]) => ({ source, provider: SOURCE_PROVIDER[source] ?? 'api', ...amount }))
    .sort((left, right) => right.usd - left.usd || right.tokens - left.tokens);
  return { providers: [...providers.values()].sort((left, right) => right.tokens - left.tokens), supplement };
}
