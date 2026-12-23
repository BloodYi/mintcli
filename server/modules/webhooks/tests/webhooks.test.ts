import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { providerRuntimeService, sessionsService } from '@/modules/providers/index.js';
import { webhooksService } from '@/modules/webhooks/index.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';
import type { ProviderRuntimeWriter } from '@/shared/types.js';

test('a delivery starts a new conversation instead of resuming one that does not exist', async (t) => {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const directory = await mkdtemp(path.join(os.tmpdir(), 'webhooks-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  await initializeDatabase();
  t.after(async () => {
    chatRunRegistry.clearAll();
    closeConnection();
    if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDatabasePath;
    await rm(directory, { recursive: true, force: true });
  });

  const resumed: Array<string | null> = [];
  t.mock.method(providerRuntimeService, 'run', async (
    _provider: string, _command: string, options: { sessionId?: string }, writer: ProviderRuntimeWriter,
  ) => {
    resumed.push(sessionsService.resolveProviderSessionId(options.sessionId));
    writer.send({ kind: 'complete', provider: 'claude', sessionId: 'native-1', exitCode: 0 });
  });

  const webhook = webhooksService.create({
    userId: 1, name: 'CI', projectId: 'demo', projectPath: directory, promptTemplate: 'Look at {{event}}',
  });
  const delivery = await webhooksService.ingest({
    webhookId: webhook.id, rawBody: '{}', payload: {}, headers: {}, skipSignatureCheck: true,
  });
  await new Promise((resolve) => { setTimeout(resolve, 50); });

  assert.equal(delivery.status, 'triggered');
  assert.deepEqual(resumed, [null]);
  assert.equal(sessionsDb.getSessionById(String(delivery.sessionId))?.custom_name, '[Webhook] CI · webhook');
});
