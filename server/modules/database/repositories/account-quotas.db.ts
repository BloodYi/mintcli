
import type Database from 'better-sqlite3';

import { featureDatabase } from '@/modules/database/feature-database.js';
import { ACCOUNT_QUOTA_SNAPSHOTS_TABLE_SCHEMA_SQL } from '@/modules/database/schema.js';
import type { AnyRecord } from '@/shared/types.js';

/**
 * What the account's own balance (credits, extra usage, on-demand spend) was at the last read. The keys are those of
 * the provider's quota snapshot. `ordinaryUsageAllowed` is left out on purpose: it is only true for the moment it was
 * read, and a saved "no" would keep blocking turns after the window it was about has reset.
 */
const BALANCE_KEYS = ['credits', 'creditsReported', 'creditsIneligible', 'useG1Credits', 'creditsBillingUrl', 'extraUsage', 'onDemand'] as const;
type SavedBalance = Partial<Record<typeof BALANCE_KEYS[number], unknown>>;

export type PersistedQuotaSnapshot = SavedBalance & {
  connectionId: string;
  provider: string;
  status: string;
  planType?: string;
  windows: AnyRecord[];
  source?: string;
  reason?: string;
  resetCredits?: AnyRecord | null;
  dashboardUrl?: string;
  checkedAt: number;
  updatedAt: number;
};

const memoryFallback = new Map<string, PersistedQuotaSnapshot>();

const openDb = featureDatabase('Account quotas', ACCOUNT_QUOTA_SNAPSHOTS_TABLE_SCHEMA_SQL, (db: Database.Database) => {
  const columns = db.prepare('PRAGMA table_info(account_quota_snapshots)').all() as { name: string }[];
  if (!columns.some(column => column.name === 'balance_json')) db.exec('ALTER TABLE account_quota_snapshots ADD COLUMN balance_json TEXT');
});

/** The balance fields a snapshot has. A read that did not ask for the balance has none, which differs from null. */
function balanceOf(snapshot: AnyRecord | null | undefined): SavedBalance {
  return Object.fromEntries(BALANCE_KEYS.flatMap(key => (snapshot?.[key] === undefined ? [] : [[key, snapshot[key]]])));
}

type SnapshotRow = {
  connection_id: string;
  provider: string;
  status: string;
  plan_type: string | null;
  windows_json: string;
  source: string | null;
  reason: string | null;
  reset_credits_json: string | null;
  dashboard_url: string | null;
  balance_json: string | null;
  checked_at: number;
  updated_at: number;
};

function parseRow(row: SnapshotRow): PersistedQuotaSnapshot | null {
  try {
    const windows = JSON.parse(row.windows_json);
    const isManaged = row.status === 'managed';
    if (!Array.isArray(windows) || (!windows.length && !isManaged)) return null;
    const resetCredits = row.reset_credits_json ? JSON.parse(row.reset_credits_json) : undefined;
    return {
      ...balanceOf(row.balance_json ? JSON.parse(row.balance_json) : null),
      connectionId: row.connection_id,
      provider: row.provider,
      status: row.status,
      ...(row.plan_type ? { planType: row.plan_type } : {}),
      windows,
      ...(row.source ? { source: row.source } : {}),
      ...(row.reason ? { reason: row.reason } : {}),
      ...(resetCredits !== undefined ? { resetCredits } : {}),
      ...(row.dashboard_url ? { dashboardUrl: row.dashboard_url } : {}),
      checkedAt: Number(row.checked_at) || 0,
      updatedAt: Number(row.updated_at) || 0,
    };
  } catch {
    return null;
  }
}

/** Persists valid per-account quota snapshots in SQLite so Total Quota and account views load immediately. */
export const accountQuotasDb = {
  get(connectionId: string): PersistedQuotaSnapshot | null {
    const db = openDb();
    if (!db) {
      const hit = memoryFallback.get(connectionId);
      return hit ? { ...hit, windows: [...hit.windows] } : null;
    }
    try {
      const row = db
        .prepare('SELECT * FROM account_quota_snapshots WHERE connection_id = ?')
        .get(connectionId) as SnapshotRow | undefined;
      return row ? parseRow(row) : null;
    } catch {
      return null;
    }
  },

  getAll(): Map<string, PersistedQuotaSnapshot> {
    const map = new Map<string, PersistedQuotaSnapshot>();
    const db = openDb();
    if (!db) {
      for (const [id, item] of memoryFallback) map.set(id, { ...item, windows: [...item.windows] });
      return map;
    }
    try {
      const rows = db.prepare('SELECT * FROM account_quota_snapshots').all() as SnapshotRow[];
      for (const row of rows) {
        const parsed = parseRow(row);
        if (parsed) map.set(parsed.connectionId, parsed);
      }
    } catch {
      // Return empty map if the DB is unavailable.
    }
    return map;
  },

  save(connectionId: string, provider: string, snapshot: AnyRecord): void {
    const isAvailable = snapshot?.status === 'available' && Array.isArray(snapshot.windows) && snapshot.windows.length > 0;
    const isManaged = snapshot?.status === 'managed' && Array.isArray(snapshot.windows);
    if (!connectionId || (!isAvailable && !isManaged)) {
      return;
    }
    const checkedAt = typeof snapshot.checkedAt === 'number' && Number.isFinite(snapshot.checkedAt) && snapshot.checkedAt > 0
      ? Math.round(snapshot.checkedAt)
      : Date.now();
    const now = Date.now();
    // Reads that skip the balance keep the last known one.
    const balance = { ...balanceOf(this.get(connectionId)), ...balanceOf(snapshot) };
    const record: PersistedQuotaSnapshot = {
      ...balance,
      connectionId,
      provider,
      status: isManaged ? 'managed' : 'available',
      ...(typeof snapshot.planType === 'string' && snapshot.planType.trim() ? { planType: snapshot.planType.trim() } : {}),
      windows: snapshot.windows as AnyRecord[],
      ...(typeof snapshot.source === 'string' && snapshot.source ? { source: snapshot.source } : {}),
      ...(isManaged && typeof snapshot.reason === 'string' && snapshot.reason ? { reason: snapshot.reason } : {}),
      ...(snapshot.resetCredits !== undefined ? { resetCredits: snapshot.resetCredits as AnyRecord | null } : {}),
      ...(typeof snapshot.dashboardUrl === 'string' && snapshot.dashboardUrl ? { dashboardUrl: snapshot.dashboardUrl } : {}),
      checkedAt,
      updatedAt: now,
    };

    const db = openDb();
    if (!db) {
      memoryFallback.set(connectionId, record);
      return;
    }
    try {
      db.prepare(`
        INSERT INTO account_quota_snapshots (
          connection_id, provider, status, plan_type, windows_json, source, reason, reset_credits_json, dashboard_url, balance_json, checked_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(connection_id) DO UPDATE SET
          provider = excluded.provider,
          status = excluded.status,
          plan_type = COALESCE(excluded.plan_type, account_quota_snapshots.plan_type),
          windows_json = excluded.windows_json,
          source = COALESCE(excluded.source, account_quota_snapshots.source),
          reason = excluded.reason,
          reset_credits_json = COALESCE(excluded.reset_credits_json, account_quota_snapshots.reset_credits_json),
          dashboard_url = COALESCE(excluded.dashboard_url, account_quota_snapshots.dashboard_url),
          balance_json = excluded.balance_json,
          checked_at = excluded.checked_at,
          updated_at = excluded.updated_at
      `).run(
        record.connectionId,
        record.provider,
        record.status,
        record.planType ?? null,
        JSON.stringify(record.windows),
        record.source ?? null,
        record.reason ?? null,
        record.resetCredits !== undefined ? JSON.stringify(record.resetCredits) : null,
        record.dashboardUrl ?? null,
        Object.keys(balance).length ? JSON.stringify(balance) : null,
        record.checkedAt,
        record.updatedAt,
      );
    } catch {
      // Persistence failure must never break live quota display.
    }
  },

  remove(connectionId: string): void {
    memoryFallback.delete(connectionId);
    const db = openDb();
    if (!db) return;
    try {
      db.prepare('DELETE FROM account_quota_snapshots WHERE connection_id = ?').run(connectionId);
    } catch {
      // Best-effort cleanup.
    }
  },

  clearMemoryForTests(): void {
    memoryFallback.clear();
  },
};
