import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import { copyWorkspaceDatabase, diagnostics } from '../maintenance.service.js';

test('backup includes WAL writes, checks integrity and refuses existing destinations', async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'doctor-'));
  const source = path.join(cwd, 'source.db');
  const copy = path.join(cwd, 'snapshot.db');
  const restored = path.join(cwd, 'restored.db');
  const db = new Database(source);
  try {
    db.pragma('journal_mode = WAL');
    db.exec('CREATE TABLE sessions (id INTEGER); INSERT INTO sessions VALUES (1)');
    await copyWorkspaceDatabase(source, copy);
    await assert.rejects(copyWorkspaceDatabase(source, copy));
    await copyWorkspaceDatabase(copy, restored);
    assert.equal(diagnostics(restored)[1].ok, true);
    if (process.platform !== 'win32') assert.equal((await stat(restored)).mode & 0o077, 0);
    const target = new Database(restored, { readonly: true });
    try {
      assert.deepEqual(target.prepare('SELECT * FROM sessions').get(), { id: 1 });
    } finally {
      target.close();
    }
  } finally {
    db.close();
    await rm(cwd, { recursive: true, force: true });
  }
});
