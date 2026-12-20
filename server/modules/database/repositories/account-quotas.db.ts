import type Database from 'better-sqlite3';

import { getConnection } from '@/modules/database/connection.js';
import type { AnyRecord } from '@/shared/types.js';

export type PersistedQuotaSnapshot = {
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

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS account_quota_snapshots (
    connection_id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    status TEXT NOT NULL,
    plan_type TEXT,
    windows_json TEXT NOT NULL,
    source TEXT,
    reason TEXT,
    reset_credits_json TEXT,
    dashboard_url TEXT,
    checked_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
`;

const initializedDbs = new WeakSet<Database.Database>();
const memoryFallback = new Map<string, PersistedQuotaSnapshot>();

function shouldUseMemoryOnly(): boolean {
  return process.env.NODE_ENV === 'test' && !process.env.DATABASE_PATH;
}

function openDb(): Database.Database | null {
  if (shouldUseMemoryOnly()) return null;
  try {
    const db = getConnection();
    if (!db.open) return null;
    if (!initializedDbs.has(db)) {
      db.exec(SCHEMA_SQL);
      initializedDbs.add(db);
    }
    return db;
  } catch {
    return null;
  }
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
    const record: PersistedQuotaSnapshot = {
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
          connection_id, provider, status, plan_type, windows_json, source, reason, reset_credits_json, dashboard_url, checked_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(connection_id) DO UPDATE SET
          provider = excluded.provider,
          status = excluded.status,
          plan_type = COALESCE(excluded.plan_type, account_quota_snapshots.plan_type),
          windows_json = excluded.windows_json,
          source = COALESCE(excluded.source, account_quota_snapshots.source),
          reason = excluded.reason,
          reset_credits_json = COALESCE(excluded.reset_credits_json, account_quota_snapshots.reset_credits_json),
          dashboard_url = COALESCE(excluded.dashboard_url, account_quota_snapshots.dashboard_url),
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
