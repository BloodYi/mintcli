import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { handleChatConnection, runDetachedChatTurn } from '@/modules/websocket/services/chat-websocket.service.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { connectedClients } from '@/modules/websocket/services/websocket-state.service.js';
import type { ProviderRuntimeWriter } from '@/shared/types.js';

/**
 * A session's turn ends while its agents, workflow or backgrounded command are
 * still going. The run registry marks the run completed at the turn's
 * `complete`, but the runtime keeps producing events through that run's
 * writer — task progress, and the turn the CLI pushes when the task reports.
 * A tab opened during that work has to attach to the run to see them, and the
 * run has to still be there to attach to.
 */

const SESSION_ID = 'held-session';
const FIVE_MINUTES = 5 * 60 * 1000;

function createFakeSocket() {
  const socket = new EventEmitter() as EventEmitter & {
    readyState: number;
    frames: Array<Record<string, unknown>>;
    send: (data: string) => void;
  };
  socket.readyState = 1;
  socket.frames = [];
  socket.send = (data: string) => socket.frames.push(JSON.parse(data) as Record<string, unknown>);
  return socket;
}

async function withIsolatedDatabase(runTest: () => Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'chat-background-subscribe-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();
  try {
    sessionsDb.createAppSession(SESSION_ID, 'claude', tempDirectory);
    await runTest();
  } finally {
    connectedClients.clear();
    chatRunRegistry.clearAll();
    chatRunRegistry.setRetentionGuard(() => false);
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

/** Starts a run for the session and ends its turn, leaving the run completed but registered. */
function startAndCompleteRun(connection: ReturnType<typeof createFakeSocket>) {
  const run = chatRunRegistry.startRun({
    appSessionId: SESSION_ID,
    provider: 'claude',
    providerSessionId: 'native-1',
    connection: connection as never,
    userId: 1,
  });
  assert.ok(run);
  run.writer.send({ kind: 'complete', provider: 'claude', sessionId: 'native-1', exitCode: 0 });
  assert.equal(chatRunRegistry.isProcessing(SESSION_ID), false);
  return run;
}

const settle = () => new Promise((resolve) => { setTimeout(resolve, 30); });

test('a tab that subscribes during background work receives the run\'s later events', async () => {
  await withIsolatedDatabase(async () => {
    const run = startAndCompleteRun(createFakeSocket());

    const newTab = createFakeSocket();
    handleChatConnection(
      newTab as never,
      { user: { id: 1 } } as never,
      { runtime: { hasBackgroundWork: (sessionId: string) => sessionId === SESSION_ID, getPendingApprovalsForSession: () => [] } as never },
    );
    newTab.emit('message', JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId: SESSION_ID, lastSeq: 0 }] }));
    await settle();

    // Not processing — the composer stays usable — but attached.
    assert.equal(newTab.frames[0]?.kind, 'chat_subscribed');
    assert.equal(newTab.frames[0]?.isProcessing, false);

    run.writer.send({ kind: 'task_status', provider: 'claude', sessionId: 'native-1', event: 'notification', taskId: 't1', status: 'completed' } as never);
    assert.ok(
      newTab.frames.some((frame) => frame.kind === 'task_status'),
      'the task event must reach the tab that subscribed after the turn ended',
    );
  });
});

test('a page that asks for a sign of life gets one', async () => {
  await withIsolatedDatabase(async () => {
    const tab = createFakeSocket();
    handleChatConnection(tab as never, { user: { id: 1 } } as never, { runtime: {} as never });
    tab.emit('message', JSON.stringify({ type: 'chat.ping' }));
    await settle();
    assert.deepEqual(tab.frames.map((frame) => frame.kind), ['chat.pong']);
  });
});

test('a tab that subscribes to an idle session is not attached to its old run', async () => {
  await withIsolatedDatabase(async () => {
    const run = startAndCompleteRun(createFakeSocket());

    const newTab = createFakeSocket();
    handleChatConnection(
      newTab as never,
      { user: { id: 1 } } as never,
      { runtime: { hasBackgroundWork: () => false, getPendingApprovalsForSession: () => [] } as never },
    );
    newTab.emit('message', JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId: SESSION_ID, lastSeq: 0 }] }));
    await settle();

    run.writer.send({ kind: 'task_status', provider: 'claude', sessionId: 'native-1', event: 'notification', taskId: 't1', status: 'completed' } as never);
    assert.ok(!newTab.frames.some((frame) => frame.kind === 'task_status'));
  });
});

test('a completed run stays registered while its session still has background work', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await withIsolatedDatabase(async () => {
      let working = true;
      chatRunRegistry.setRetentionGuard((sessionId) => sessionId === SESSION_ID && working);
      startAndCompleteRun(createFakeSocket());

      mock.timers.tick(FIVE_MINUTES);
      assert.ok(chatRunRegistry.getRun(SESSION_ID), 'the run must outlive the retention window while work is outstanding');

      working = false;
      mock.timers.tick(FIVE_MINUTES);
      assert.equal(chatRunRegistry.getRun(SESSION_ID), undefined, 'once the work is gone the run is evicted as before');
    });
  } finally {
    mock.timers.reset();
  }
});

test('a retained run\'s eviction timer cannot evict the session\'s next run early', async () => {
  // Run one completes with work outstanding and is re-armed at five minutes;
  // run two takes the slot and completes with two minutes of retention to
  // go. Run one's timer firing on the slot alone would evict run two.
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await withIsolatedDatabase(async () => {
      let working = true;
      chatRunRegistry.setRetentionGuard((sessionId) => sessionId === SESSION_ID && working);
      const first = startAndCompleteRun(createFakeSocket());
      mock.timers.tick(FIVE_MINUTES);
      assert.equal(chatRunRegistry.getRun(SESSION_ID), first);

      working = false;
      mock.timers.tick(FIVE_MINUTES - 2 * 60 * 1000);
      const second = startAndCompleteRun(createFakeSocket());
      assert.equal(chatRunRegistry.getRun(SESSION_ID), second);

      // Run one's re-armed timer fires now; run two's has two minutes left.
      mock.timers.tick(2 * 60 * 1000);
      assert.equal(chatRunRegistry.getRun(SESSION_ID), second, 'run two keeps its own retention window');
      mock.timers.tick(FIVE_MINUTES);
      assert.equal(chatRunRegistry.getRun(SESSION_ID), undefined);
    });
  } finally {
    mock.timers.reset();
  }
});

/** A runtime whose every turn gives one reply, for turns the server starts on its own. */
const oneReplyRuntime = {
  hasRuntime: () => true,
  hasBackgroundWork: () => false,
  getPendingApprovalsForSession: () => [],
  run: async (_provider: string, _command: string, _options: unknown, writer: ProviderRuntimeWriter) => {
    writer.send({ kind: 'text', provider: 'claude', sessionId: 'native-1', role: 'assistant', content: 'the reply' });
    writer.send({ kind: 'complete', provider: 'claude', sessionId: 'native-1', exitCode: 0 });
  },
} as never;

/** Opens a tab on the chat socket and returns it with a way to pick the session it shows. */
function openTab() {
  const tab = createFakeSocket();
  handleChatConnection(tab as never, { user: { id: 1 } } as never, { runtime: oneReplyRuntime });
  const show = async (sessionId: string) => {
    tab.emit('message', JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId, lastSeq: 0 }] }));
    await settle();
  };
  return { tab, show };
}

const startScheduledTurn = () => runDetachedChatTurn(
  { sessionId: SESSION_ID, userId: 1, content: 'scheduled question' },
  { runtime: oneReplyRuntime },
);

test('a tab showing an idle session sees a turn the server starts, prompt included', async () => {
  await withIsolatedDatabase(async () => {
    const { tab, show } = openTab();
    await show(SESSION_ID);
    await startScheduledTurn();

    const live = tab.frames.filter((frame) => typeof frame.seq === 'number');
    assert.deepEqual(live.map((frame) => frame.kind), ['status', 'text', 'text', 'complete']);
    assert.equal(live[0].canInterrupt, true);
    // The `local_` prefix is what lets the client swap the row for the saved prompt later.
    assert.match(String(live[1].id), /^local_/);
    assert.deepEqual([live[1].role, live[1].content], ['user', 'scheduled question']);
    assert.deepEqual([live[2].role, live[2].content], ['assistant', 'the reply']);
  });
});

test('a message sent in one tab appears in the others showing the session, and only there', async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('other-session', 'claude', os.tmpdir());
    const [sender, watcher, elsewhere] = [openTab(), openTab(), openTab()];
    await sender.show(SESSION_ID);
    await watcher.show(SESSION_ID);
    await elsewhere.show('other-session');
    for (const { tab } of [sender, watcher, elsewhere]) tab.frames.length = 0;

    sender.tab.emit('message', JSON.stringify({ type: 'chat.send', sessionId: SESSION_ID, content: 'typed question', options: {} }));
    await settle();

    const rows = (tab: ReturnType<typeof createFakeSocket>) => tab.frames
      .filter((frame) => ['status', 'text', 'complete'].includes(String(frame.kind)))
      .map((frame) => [frame.kind, frame.role, frame.content].filter(Boolean).join(' '));
    // The sender's composer drew the prompt and knows it is busy.
    assert.deepEqual(rows(sender.tab), ['text assistant the reply', 'complete']);
    assert.deepEqual(rows(watcher.tab), ['status', 'text user typed question', 'text assistant the reply', 'complete']);
    assert.match(String(watcher.tab.frames.find((frame) => frame.role === 'user')?.id), /^local_/);
    assert.deepEqual(rows(elsewhere.tab), []);
  });
});

test('a tab is only sent server-started turns of the session it shows, while it is open', async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('other-session', 'claude', os.tmpdir());
    const moved = openTab();
    await moved.show(SESSION_ID);
    await moved.show('other-session');
    const closed = openTab();
    await closed.show(SESSION_ID);
    closed.tab.emit('close');

    await startScheduledTurn();

    assert.equal(moved.tab.frames.some((frame) => typeof frame.seq === 'number'), false);
    assert.equal(closed.tab.frames.some((frame) => typeof frame.seq === 'number'), false);
  });
});
