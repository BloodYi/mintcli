import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { guestLinksService } from '@/modules/guest-links/index.js';
import { providerRuntimeService } from '@/modules/providers/index.js';
import { chatRunRegistry, runDetachedChatTurn } from '@/modules/websocket/index.js';
import type { AnyRecord, ProviderRuntimeWriter } from '@/shared/types.js';

test('a guest proposal is decided once, and runs like the session without its permissions', async (t) => {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const directory = await mkdtemp(path.join(os.tmpdir(), 'guest-links-'));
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

  const prompts: string[] = [];
  const optionsUsed: AnyRecord[] = [];
  t.mock.method(providerRuntimeService, 'run', async (
    _provider: string, command: string, options: AnyRecord, writer: ProviderRuntimeWriter,
  ) => {
    prompts.push(command);
    optionsUsed.push(options);
    writer.send({ kind: 'complete', provider: 'claude', sessionId: 'shared', exitCode: 0 });
  });
  sessionsDb.createAppSession('shared', 'claude', directory);
  await runDetachedChatTurn({
    sessionId: 'shared',
    userId: 1,
    content: 'the owner\'s own request',
    options: { connectionId: 'account-2', model: 'model-x', effort: 'high', permissionMode: 'bypassPermissions', skipPermissions: true },
  }, { runtime: providerRuntimeService });
  prompts.length = 0;
  const link = guestLinksService.createLink({ sessionId: 'shared' });
  const propose = (message: string) => guestLinksService.submitProposal(link.token, { guestName: 'Ann', message });
  const settle = () => new Promise((resolve) => { setTimeout(resolve, 50); });

  // A double click, or the same banner open in two tabs.
  const approved = propose('please add tests');
  await Promise.all([
    guestLinksService.resolveProposal(approved.id, 'approved', 1),
    guestLinksService.resolveProposal(approved.id, 'approved', 1),
  ]);
  await settle();
  assert.equal(prompts.length, 1);
  const { connectionId, model, effort, permissionMode, skipPermissions } = optionsUsed[1];
  assert.deepEqual({ connectionId, model, effort }, { connectionId: 'account-2', model: 'model-x', effort: 'high' });
  assert.deepEqual({ permissionMode, skipPermissions }, { permissionMode: undefined, skipPermissions: undefined });

  const refused = propose('delete everything');
  await guestLinksService.resolveProposal(refused.id, 'rejected', 1);
  const late = await guestLinksService.resolveProposal(refused.id, 'approved', 1);
  await settle();
  assert.equal(late.status, 'rejected');
  assert.equal(prompts.length, 1);
});
