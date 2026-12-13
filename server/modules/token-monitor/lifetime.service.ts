import { createHash } from 'node:crypto';

import { getConnection } from '@/modules/database/index.js';
import type { AnyRecord, MonitorPricing, MonitorSessionModelUsage } from '@/shared/index.js';

/** Token Monitor checkpoints full-session snapshots. Concurrent, older or repeated reads cannot double count. */
export function recordUsage(rows: AnyRecord[], pricing?: MonitorPricing): void {
  const db = getConnection();
  const save = db.prepare(`
    INSERT INTO monitor_lifetime_usage(identity_hash, provider, tokens, usd, unpriced)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(identity_hash) DO UPDATE SET
      tokens = excluded.tokens, usd = MAX(usd, excluded.usd), unpriced = excluded.unpriced
    WHERE excluded.tokens > tokens OR (excluded.tokens = tokens AND excluded.unpriced < unpriced)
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
        // Reasoning is already part of output. One-hour writes are a subset of cache writes.
        const longWrites = Math.min(tokens.cacheWrite, tokens.cacheWrite1h ?? 0);
        usd += tokens.input * rate.input + tokens.output * rate.output + tokens.cacheRead * rate.cacheRead
          + (tokens.cacheWrite - longWrites) * rate.cacheWrite + longWrites * rate.cacheWrite1h;
        priced += tokens.total;
      }
      const key = createHash('sha256').update(row.provider + '\0' + row.sessionId).digest('hex');
      save.run(key, row.provider, total, usd, Math.max(0, total - priced));
    }
  })();
}

/** Token Monitor returns installation-wide aggregates only, with no transcript identifiers or content. */
export function usageSummary() {
  const providers = getConnection().prepare(`
    SELECT provider, COUNT(*) AS sessions, SUM(tokens) AS tokens, SUM(usd) AS usd, SUM(unpriced) AS unpriced
    FROM monitor_lifetime_usage GROUP BY provider ORDER BY tokens DESC
  `).all() as { provider: string; sessions: number; tokens: number; usd: number; unpriced: number }[];
  return { providers };
}
