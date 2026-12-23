import assert from 'node:assert/strict';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, projectsDb, sessionsDb } from '@/modules/database/index.js';
import { deleteOrArchiveProject } from '@/modules/projects/index.js';
import { sessionsService } from '@/modules/providers/index.js';

import { tokenMonitorService } from '../token-monitor.service.js';

test('usage survives archive, permanent deletion, concurrent reads and reopening the database', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mintcli-usage-'));
  const previous = process.env.DATABASE_PATH;
  const home = process.env.HOME;
  closeConnection();
  process.env.DATABASE_PATH = path.join(dir, 'test.db');
  // The supplemental scan reads the transcripts below the home directory; keep it away from real ones.
  process.env.HOME = dir;
  t.after(async () => {
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
    if (home === undefined) delete process.env.HOME;
    else process.env.HOME = home;
    await rm(dir, { recursive: true, force: true });
  });
  await initializeDatabase();
  const file = path.join(dir, 'session.jsonl');
  const turn = (id: string, model = 'claude-fable-5') => JSON.stringify({
    uuid: id, type: 'assistant', message: { id, model, content: [],
      usage: { input_tokens: 100, cache_read_input_tokens: 30, output_tokens: 20 } },
  }) + '\n';
  await writeFile(file, turn('one'));
  sessionsDb.createSession('a', 'claude', dir, 'private', undefined, undefined, file);
  await sessionsService.deleteOrArchiveSessionById('a');
  const [first, second] = await Promise.all([tokenMonitorService.lifetime(), tokenMonitorService.lifetime()]);
  assert.equal(first.providers[0].tokens, 150);
  assert.deepEqual(first.providers, second.providers);
  assert.ok(first.providers[0].usd > 0);
  await appendFile(file, turn('two'));
  await sessionsService.deleteOrArchiveSessionById('a', { force: true, deletedFromDisk: true });
  const deleted = await tokenMonitorService.lifetime();
  assert.equal(deleted.providers[0].tokens, 300);
  assert.equal(deleted.providers[0].usd, first.providers[0].usd * 2);

  // The project is deleted before its new conversation was ever viewed.
  await writeFile(file, turn('three', 'unknown-private-model'));
  sessionsDb.createSession('b', 'claude', dir, undefined, undefined, undefined, file);
  const project = projectsDb.getProjectPath(dir)!;
  await deleteOrArchiveProject(project.project_id, true);
  closeConnection();
  await initializeDatabase();
  assert.deepEqual((await tokenMonitorService.lifetime()).providers, [
    { provider: 'claude', sessions: 2, tokens: 450, unpriced: 150, usd: deleted.providers[0].usd },
  ]);
});
