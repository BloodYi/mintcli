import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, getConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { contextHandoffService } from '@/modules/handoff/index.js';

test('a handoff is still known after a restart, next to what an engine switch keeps', async () => {
  const previous = process.env.DATABASE_PATH;
  const directory = await mkdtemp(path.join(os.tmpdir(), 'context-handoff-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  try {
    await initializeDatabase();
    sessionsDb.createAppSession('source', 'claude', directory, 'Work');
    const { handoff } = await contextHandoffService.executeHandoff({
      sourceSessionId: 'source',
      targetProvider: 'codex',
      userId: 1,
      dispatchNow: false,
    });

    closeConnection();
    await initializeDatabase();
    // Read from the database itself: a record held in memory would still be there in this process.
    assert.deepEqual(getConnection().prepare('SELECT id FROM context_handoffs').all(), [{ id: handoff.id }]);
    assert.deepEqual(contextHandoffService.getLineage('source'), { incoming: [], outgoing: [handoff] });
    assert.deepEqual(contextHandoffService.getLineage(handoff.targetSessionId), { incoming: [handoff], outgoing: [] });
  } finally {
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
    await rm(directory, { recursive: true, force: true });
  }
});
