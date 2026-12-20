import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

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
