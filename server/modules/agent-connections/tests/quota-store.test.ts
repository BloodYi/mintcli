import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import { accountQuotasDb as quotaStore, closeConnection } from '@/modules/database/index.js';

test('quotaStore persists valid snapshots in SQLite and ignores unavailable or empty writes', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mintcli-quota-store-'));
  const dbPath = path.join(tempDir, 'auth.db');
  const previousDbPath = process.env.DATABASE_PATH;
  closeConnection();
  process.env.DATABASE_PATH = dbPath;

  try {
    const checkedAt = Date.now() - 10_000;
    quotaStore.save('antigravity:acc-1', 'antigravity', {
      status: 'available',
      planType: 'PaidPro',
      checkedAt,
      windows: [
        { model: 'Gemini Models', type: 'weekly', bucket: 'Weekly Limit Remaining', remainingPercent: 88, resetsAt: null },
      ],
    });
    // Empty/unavailable snapshots must never overwrite saved valid data.
    quotaStore.save('antigravity:acc-1', 'antigravity', {
      status: 'unavailable',
      windows: [],
      checkedAt: Date.now(),
    });

    // Reopen connection to verify persistence on disk.
    closeConnection();
    const loaded = quotaStore.get('antigravity:acc-1');
    assert.ok(loaded);
    assert.equal(loaded.connectionId, 'antigravity:acc-1');
    assert.equal(loaded.planType, 'PaidPro');
    assert.equal(loaded.checkedAt, checkedAt);
    assert.equal(loaded.windows.length, 1);
    assert.equal(loaded.windows[0]?.remainingPercent, 88);

    const all = quotaStore.getAll();
    assert.equal(all.size, 1);
    assert.ok(all.has('antigravity:acc-1'));

    quotaStore.remove('antigravity:acc-1');
    assert.equal(quotaStore.get('antigravity:acc-1'), null);

    // Managed Workspace/Enterprise snapshots also persist across restarts.
    quotaStore.save('antigravity:team-1', 'antigravity', {
      status: 'managed',
      planType: 'Gemini Teams Premium',
      reason: '企业/团队共享配额由管理员统一管理，官方不提供个人 5 小时/每周百分比窗口。',
      dashboardUrl: 'https://gemini.admin.google.com',
      checkedAt,
      windows: [
        { model: 'Gemini Models', type: 'managed', bucket: '企业/团队共享配额', note: '使用企业/团队配额', remainingPercent: null, resetsAt: null },
      ],
    });
    closeConnection();
    const loadedManaged = quotaStore.get('antigravity:team-1');
    assert.ok(loadedManaged);
    assert.equal(loadedManaged.status, 'managed');
    assert.equal(loadedManaged.planType, 'Gemini Teams Premium');
    assert.equal(loadedManaged.dashboardUrl, 'https://gemini.admin.google.com');
    assert.equal(loadedManaged.windows.length, 1);
  } finally {
    closeConnection();
    if (previousDbPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDbPath;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('quotaStore keeps the account balance, also in a database from before it was saved', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mintcli-quota-balance-'));
  const dbPath = path.join(tempDir, 'auth.db');
  const previousDbPath = process.env.DATABASE_PATH;
  closeConnection();
  process.env.DATABASE_PATH = dbPath;
  const old = new Database(dbPath);
  old.exec(`CREATE TABLE account_quota_snapshots (connection_id TEXT PRIMARY KEY, provider TEXT NOT NULL, status TEXT NOT NULL, plan_type TEXT,
    windows_json TEXT NOT NULL, source TEXT, reason TEXT, reset_credits_json TEXT, dashboard_url TEXT, checked_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    INSERT INTO account_quota_snapshots VALUES ('codex:a', 'codex', 'available', 'team', '[{"bucket":"codex","remainingPercent":5}]', NULL, NULL, NULL, NULL, 1, 1);`);
  old.close();

  try {
    const loaded = quotaStore.get('codex:a');
    assert.equal(loaded?.planType, 'team');
    assert.equal(loaded && 'credits' in loaded, false);

    const windows = [{ bucket: 'codex', remainingPercent: 0, resetsAt: null }];
    const credits = { hasCredits: true, unlimited: false, balance: '2197.5', expiring: [{ granted: 1250, remaining: 947.5, expiresAt: 1800823434 }] };
    quotaStore.save('codex:a', 'codex', { status: 'available', windows, credits, ordinaryUsageAllowed: false });
    closeConnection();
    assert.deepEqual(quotaStore.get('codex:a')?.credits, credits);
    assert.deepEqual(quotaStore.getAll().get('codex:a')?.credits, credits);
    // Only true at the moment of the read; a saved one would block turns after the window has reset.
    assert.equal('ordinaryUsageAllowed' in quotaStore.get('codex:a')!, false);

    // A read without the balance keeps it, an explicit null replaces it.
    quotaStore.save('codex:a', 'codex', { status: 'available', windows });
    assert.deepEqual(quotaStore.get('codex:a')?.credits, credits);
    quotaStore.save('codex:a', 'codex', { status: 'available', windows, credits: null });
    assert.equal(quotaStore.get('codex:a')?.credits, null);
  } finally {
    closeConnection();
    if (previousDbPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDbPath;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
