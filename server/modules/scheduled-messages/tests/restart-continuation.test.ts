import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

import { closeConnection, getConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { providerRuntimeService } from '@/modules/providers/index.js';
import { goalLoopService } from '@/modules/scheduled-messages/services/goal-loop.service.js';
import { restartContinuationService } from '@/modules/scheduled-messages/services/restart-continuation.service.js';
import { chatRunRegistry, runDetachedChatTurn } from '@/modules/websocket/index.js';
import type { AnyRecord, ProviderRuntimeWriter } from '@/shared/types.js';

const SESSION_ID = 'interrupted-session';

type RunCall = { command: string; options: AnyRecord; finish: () => void };

/** Runs `check` against a fresh database, with the turn hooks the server installs and scripted provider runs. */
async function withServer(check: (runs: RunCall[]) => Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const directory = await mkdtemp(path.join(tmpdir(), 'restart-continuation-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  await initializeDatabase();
  const original = { run: providerRuntimeService.run, hasRuntime: providerRuntimeService.hasRuntime };
  const runs: RunCall[] = [];
  providerRuntimeService.hasRuntime = () => true;
  providerRuntimeService.run = (_provider, command, options, writer: ProviderRuntimeWriter) =>
    new Promise<void>((resolve) => {
      runs.push({
        command,
        options,
        finish: () => {
          writer.send({ kind: 'complete', provider: 'claude', sessionId: SESSION_ID, exitCode: 0 });
          resolve();
        },
      });
    });
  chatRunRegistry.setTurnHooks({
    onTurnStart: (input) => restartContinuationService.recordRunStart(input),
    onTurnEnd: ({ sessionId, aborted }) => restartContinuationService.recordRunEnd(sessionId, Boolean(aborted)),
  });

  try {
    sessionsDb.createAppSession(SESSION_ID, 'claude', directory, 'Interrupted session');
    await check(runs);
  } finally {
    runs.forEach((run) => run.finish());
    await delay(10);
    Object.assign(providerRuntimeService, original);
    chatRunRegistry.setTurnHooks(undefined);
    chatRunRegistry.clearAll();
    restartContinuationService.resetForTests();
    closeConnection();
    if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDatabasePath;
    await rm(directory, { recursive: true, force: true });
  }
}

async function until(predicate: () => boolean): Promise<void> {
  for (let count = 0; count < 100 && !predicate(); count += 1) await delay(5);
  assert.ok(predicate());
}

function startTurn(content: string, options: AnyRecord = {}): void {
  void runDetachedChatTurn({ sessionId: SESSION_ID, userId: 1, content, options }, { runtime: providerRuntimeService });
}

/** Stops the server and starts it again: the next process has the same database, and no memory of the runs. */
async function restartServer(whileStopping: () => void = () => undefined): Promise<void> {
  restartContinuationService.close();
  whileStopping();
  await delay(10);
  chatRunRegistry.clearAll();
  restartContinuationService.resetForTests();
}

function record() {
  const found = restartContinuationService.listRecent().find((item) => item.sessionId === SESSION_ID);
  assert.ok(found);
  return found;
}

/** Moves the row's times into the past, as if the turn had been going that long. */
function age(minutes: number): void {
  const then = new Date(Date.now() - minutes * 60_000).toISOString();
  getConnection().prepare('UPDATE interrupted_runs SET started_at = ?, updated_at = ?').run(then, then);
}

test('a turn whose agent was stopped along with the server is continued with its own settings', async () => {
  await withServer(async (runs) => {
    const settings = {
      connectionId: 'account-2',
      permissionMode: 'bypassPermissions',
      toolsSettings: { allowedTools: [], disallowedTools: [], skipPermissions: true },
      skipPermissions: true,
    };
    startTurn('migrate the database', { ...settings, model: 'model-x', effort: 'high' });
    await until(() => runs.length === 1);
    const startedAt = record().startedAt;

    // systemd signals the agent process together with the server, so the turn
    // ends while the server is still shutting down.
    await restartServer(() => runs[0].finish());

    assert.deepEqual((await restartContinuationService.recoverInterruptedAfterStartup()).resumed, [SESSION_ID]);
    await until(() => runs.length === 2);
    assert.match(runs[1].command, /server restarted[\s\S]*migrate the database/);
    const { connectionId, permissionMode, toolsSettings, skipPermissions, model, effort } = runs[1].options;
    assert.deepEqual({ connectionId, permissionMode, toolsSettings, skipPermissions }, settings);
    assert.deepEqual({ model, effort }, { model: 'model-x', effort: 'high' });
    assert.equal(runs[1].options.interruptedRunStartedAt, startedAt);
  });
});

test('a turn that had been going for hours is continued, and one that ended is not', async () => {
  await withServer(async (runs) => {
    startTurn('a long task');
    await until(() => runs.length === 1);
    age(180);
    await restartServer();

    assert.deepEqual((await restartContinuationService.recoverInterruptedAfterStartup()).resumed, [SESSION_ID]);
    await until(() => runs.length === 2);
    runs[1].finish();
    await until(() => record().status === 'completed');
    await restartServer();
    assert.equal((await restartContinuationService.recoverInterruptedAfterStartup()).scanned, 0);
  });
});

test('a turn that began while the server was still starting is continued after the next restart', async () => {
  await withServer(async (runs) => {
    startTurn('summarise the logs');
    await until(() => runs.length === 1);

    assert.equal((await restartContinuationService.recoverInterruptedAfterStartup()).scanned, 0);
    assert.equal(record().status, 'running');

    await restartServer();
    assert.deepEqual((await restartContinuationService.recoverInterruptedAfterStartup()).resumed, [SESSION_ID]);
  });
});

test('a server that stayed down longer than the age limit does not pick its turns up again', async () => {
  await withServer(async (runs) => {
    startTurn('yesterday\'s task');
    await until(() => runs.length === 1);
    await restartServer();
    age(180);

    const { resumed, skipped } = await restartContinuationService.recoverInterruptedAfterStartup();
    assert.deepEqual(resumed, []);
    assert.equal(skipped.length, 1);
  });
});

test('a second restart continues the user\'s request, not the notice about the first one', async () => {
  await withServer(async (runs) => {
    startTurn('rename the module');
    await until(() => runs.length === 1);
    const startedAt = record().startedAt;
    await restartServer();
    await restartContinuationService.recoverInterruptedAfterStartup();
    await until(() => runs.length === 2);
    assert.equal(record().status, 'running');

    await restartServer();
    await restartContinuationService.recoverInterruptedAfterStartup();
    await until(() => runs.length === 3);
    assert.match(runs[2].command, /interrupted request: "rename the module"/);
    assert.equal(runs[2].options.interruptedRunStartedAt, startedAt);
  });
});

test('the end of a turn that another one replaced does not mark the new one as stopped', async () => {
  await withServer(async (runs) => {
    startTurn('first');
    await until(() => runs.length === 1);
    // The reply is complete, but the first turn's process is slow to close.
    chatRunRegistry.completeRun(SESSION_ID, { exitCode: 0 });
    startTurn('second');
    await until(() => runs.length === 2);
    runs[0].finish();
    await delay(10);
    assert.equal(record().status, 'running');

    restartContinuationService.recordUserStop(SESSION_ID);
    assert.equal(record().status, 'aborted', 'the stop button counts at once');
  });
});

test('a turn the goal loop starts keeps the settings of the one before it', async () => {
  await withServer(async (runs) => {
    goalLoopService.setGoal({ sessionId: SESSION_ID, userId: 1, criteria: 'make the tests pass' });
    startTurn('start', { permissionMode: 'bypassPermissions', connectionId: 'account-2' });
    await until(() => runs.length === 1);
    runs[0].finish();
    await delay(10);
    await goalLoopService.onTurnCompleted(SESSION_ID);
    await until(() => runs.length === 2);
    assert.equal(runs[1].options.permissionMode, 'bypassPermissions');
    assert.equal(runs[1].options.connectionId, 'account-2');
  });
});
