import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { closeConnection, featureDatabase, initializeDatabase, keepsRecordsInMemory } from '@/modules/database/index.js';

async function withDatabase(run: () => Promise<void> | void): Promise<void> {
  const previous = process.env.DATABASE_PATH;
  const directory = await mkdtemp(path.join(os.tmpdir(), 'feature-database-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  try {
    await initializeDatabase();
    await run();
  } finally {
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
    await rm(directory, { recursive: true, force: true });
  }
}

test('no two places define a table of the same name', async () => {
  const server = fileURLToPath(new URL('../../../', import.meta.url));
  const definitions = new Map<string, string[]>();
  for (const file of await readdir(server, { recursive: true })) {
    if (!file.endsWith('.ts') || file.includes(`tests${path.sep}`)) continue;
    for (const [, table] of (await readFile(path.join(server, file), 'utf8')).matchAll(/CREATE TABLE(?: IF NOT EXISTS)? (\w+) \(/g)) {
      definitions.set(table, [...(definitions.get(table) ?? []), file]);
    }
  }
  assert.ok(definitions.size > 30, 'the search still finds the tables');
  assert.deepEqual([...definitions].filter(([, files]) => files.length > 1), []);
});

test('creates the tables of a feature once, and adds what an older installation lacks', async () => {
  await withDatabase(() => {
    let upgrades = 0;
    const open = featureDatabase('Example', 'CREATE TABLE IF NOT EXISTS example (id TEXT PRIMARY KEY);', (db) => {
      upgrades += 1;
      db.exec('ALTER TABLE example ADD COLUMN note TEXT');
    });
    open()!.prepare('INSERT INTO example (id, note) VALUES (?, ?)').run('a', 'kept');
    assert.deepEqual(open()!.prepare('SELECT * FROM example').all(), [{ id: 'a', note: 'kept' }]);
    assert.equal(upgrades, 1);
  });
});

test('says so when the tables of a feature cannot be used, once', async (t) => {
  const logged = t.mock.method(console, 'error', () => undefined);
  await withDatabase(() => {
    // The mistake that lost the handoff records: another feature already has a table of this name.
    const open = featureDatabase('Example', `
      CREATE TABLE IF NOT EXISTS session_handoffs (id TEXT PRIMARY KEY, source TEXT);
      CREATE INDEX IF NOT EXISTS idx_example ON session_handoffs(source);
    `);
    assert.equal(open(), null);
    assert.equal(open(), null);
  });
  assert.equal(logged.mock.callCount(), 1);
  assert.match(String(logged.mock.calls[0].arguments[0]), /Example.*in memory/);
});

test('a test run without a database keeps records in memory', () => {
  const previous = process.env.DATABASE_PATH;
  delete process.env.DATABASE_PATH;
  try {
    assert.equal(keepsRecordsInMemory(), true);
    assert.equal(featureDatabase('Example', 'not SQL')(), null);
  } finally {
    if (previous !== undefined) process.env.DATABASE_PATH = previous;
  }
});
