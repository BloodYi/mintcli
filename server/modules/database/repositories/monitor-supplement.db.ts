import { createHash } from 'node:crypto';

import { getConnection } from '@/modules/database/connection.js';
import type { MonitorTokens } from '@/shared/types.js';

type MonitorSupplementUsage = { model: string; tokens: MonitorTokens };
type MonitorSupplementRow = {
  identity_hash: string;
  source: string;
  owner_hash: string | null;
  stamp: string;
  items: number;
  usage: MonitorSupplementUsage[];
};

const hashIdentity = (scope: string, id: string) => createHash('sha256').update(`${scope}\0${id}`).digest('hex');

/** Used by Token Monitor for scanned usage and by Text Generation for direct API calls. Stores no content or raw ids. */
export const monitorSupplementDb = {
  /** Same hash as the lifetime ledger when `scope` is a provider, so both tables can be compared. */
  hashIdentity,

  stamps(): Map<string, string> {
    const rows = getConnection().prepare('SELECT identity_hash, stamp FROM monitor_supplement_usage').all() as MonitorSupplementRow[];
    return new Map(rows.map(row => [row.identity_hash, row.stamp]));
  },

  save(row: MonitorSupplementRow): void {
    getConnection().prepare(`
      INSERT INTO monitor_supplement_usage(identity_hash, source, owner_hash, stamp, items, usage)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(identity_hash) DO UPDATE SET source = excluded.source, stamp = excluded.stamp, items = excluded.items,
        usage = excluded.usage, owner_hash = COALESCE(excluded.owner_hash, owner_hash)
    `).run(row.identity_hash, row.source, row.owner_hash, row.stamp, row.items, JSON.stringify(row.usage));
  },

  /** Links stay after the session's own records are deleted; only missing links are filled in. */
  linkOwners(owners: Map<string, string>): void {
    const db = getConnection();
    const link = db.prepare('UPDATE monitor_supplement_usage SET owner_hash = ? WHERE identity_hash = ? AND owner_hash IS NULL');
    db.transaction(() => { for (const [identity, owner] of owners) link.run(owner, identity); })();
  },

  list(): MonitorSupplementRow[] {
    const rows = getConnection().prepare('SELECT * FROM monitor_supplement_usage').all() as (Omit<MonitorSupplementRow, 'usage'> & { usage: string })[];
    return rows.map(row => ({ ...row, usage: JSON.parse(row.usage) as MonitorSupplementUsage[] }));
  },

  /** Adds one direct API call to the running total of its source and model. */
  addCall(source: string, model: string, tokens: MonitorTokens): void {
    const db = getConnection();
    const identity = hashIdentity(source, model);
    db.transaction(() => {
      const saved = db.prepare('SELECT items, usage FROM monitor_supplement_usage WHERE identity_hash = ?').get(identity) as { items: number; usage: string } | undefined;
      const total = saved ? (JSON.parse(saved.usage) as MonitorSupplementUsage[])[0].tokens : { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0 };
      for (const key of ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning', 'total'] as const) total[key] += tokens[key];
      monitorSupplementDb.save({ identity_hash: identity, source, owner_hash: null, stamp: 'calls', items: (saved?.items ?? 0) + 1, usage: [{ model, tokens: total }] });
    })();
  },
};
