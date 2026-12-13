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
  } finally {
    closeConnection();
    if (previousDbPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDbPath;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
