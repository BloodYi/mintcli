import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';
import type { NormalizedMessage } from '@/shared/types.js';

const makeMsg = (
  sessionId: string,
  id: string,
  role: 'user' | 'assistant',
  content: string,
  provider: 'antigravity' | 'cursor',
): NormalizedMessage => ({
  id,
  role,
  content,
  provider,
  sessionId,
  kind: 'text',
  timestamp: '2026-11-21T18:00:00Z',
  ...(role === 'user' ? { transcriptAnchorId: id } : {}),
});

async function isolated(run: () => Promise<void>) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'session-recall-'));
  const previous = process.env.DATABASE_PATH;
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  await writeFile(process.env.DATABASE_PATH, '');
  await initializeDatabase();
  try {
    await run();
  } finally {
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
    await rm(directory, { recursive: true, force: true });
  }
}

test('recallSessionMessage delegates to antigravity native recall for latest and earlier turns', async () => {
  await isolated(async () => {
    const agy = providerRegistry.resolveProvider('antigravity').sessions;
    const originalFetchHistory = agy.fetchHistory;
    const originalRecallMessage = agy.recallMessage;

    let store: NormalizedMessage[] = [
      { ...makeMsg('agy-1', 'u1', 'user', 'first prompt', 'antigravity'), images: [{ data: 'data:image/png;base64,QQ==' }] },
      makeMsg('agy-1', 'a1', 'assistant', 'first reply', 'antigravity'),
      makeMsg('agy-1', 'u2', 'user', 'second prompt', 'antigravity'),
      makeMsg('agy-1', 'a2', 'assistant', 'second reply', 'antigravity'),
      {
        ...makeMsg('agy-1', 'u3', 'user', 'third prompt', 'antigravity'),
        images: [{ path: '/uploads/third.png' }],
        files: [{ path: '/uploads/third.txt', name: 'notes.txt' }],
      },
      makeMsg('agy-1', 'a3', 'assistant', 'third reply', 'antigravity'),
    ];

    const calls: Array<{ sessionId: string; messageId?: string; userTurnFromEnd?: number }> = [];
    agy.fetchHistory = async () => ({
      messages: store,
      total: store.length,
      hasMore: false,
      offset: 0,
      limit: null,
    });
    agy.recallMessage = async (sessionId, input) => {
      calls.push({ sessionId, ...input });
      const idx = store.findIndex((msg) => msg.id === input.messageId);
      if (idx < 0) return false;
      store = store.slice(0, idx);
      return true;
    };

    try {
      sessionsDb.createSession('agy-1', 'antigravity', '/tmp/project', 'Test');

      // Recall latest user message
      const latest = await sessionsService.recallSessionMessage('agy-1', { userTurnFromEnd: 0 });
      assert.equal(latest.recalledContent, 'third prompt');
      assert.deepEqual(latest.recalledImages, [{ path: '/uploads/third.png' }]);
      assert.deepEqual(latest.recalledFiles, [{ path: '/uploads/third.txt', name: 'notes.txt' }]);
      assert.equal(latest.isLatestUserMessage, true);
      assert.equal(latest.removedCount, 2);
      assert.equal(latest.remainingCount, 4);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].messageId, 'u3');

      // Recall first user message -> removes everything
      const earlier = await sessionsService.recallSessionMessage('agy-1', { anchorId: 'u1' });
      assert.equal(earlier.recalledContent, 'first prompt');
      assert.deepEqual(earlier.recalledImages, [{ data: 'data:image/png;base64,QQ==' }]);
      assert.equal(earlier.recalledFiles, undefined);
      assert.equal(earlier.isLatestUserMessage, false);
      assert.equal(earlier.removedCount, 4);
      assert.equal(earlier.remainingCount, 0);
      assert.equal(store.length, 0);
    } finally {
      agy.fetchHistory = originalFetchHistory;
      agy.recallMessage = originalRecallMessage;
    }
  });
});

test('recalling an earlier picture-only turn returns its own image when two turns have no caption', async () => {
  await isolated(async () => {
    const id = 'cursor-no-caption';
    const first = { path: '/uploads/first.png', name: 'photo.png' };
    const last = { path: '/uploads/last.png', name: 'photo.png' };
    sessionsDb.createSession(id, 'cursor', '/tmp/project', 'Pictures');
    sessionsDb.rewindSessionWithHandoff(id, [
      makeMsg(id, 'intro', 'user', 'compare these', 'cursor'),
      { ...makeMsg(id, 'photo-a', 'user', '', 'cursor'), images: [first] },
      makeMsg(id, 'reply-a', 'assistant', 'A', 'cursor'),
      { ...makeMsg(id, 'photo-b', 'user', '', 'cursor'), images: [last] },
    ], '');
    const result = await sessionsService.recallSessionMessage(id, {
      messageId: 'photo-a', userTurnFromEnd: 1, content: '',
    });
    assert.equal(result.recalledContent, '');
    assert.deepEqual(result.recalledImages, [first]);
    assert.equal(result.remainingCount, 1);
    assert.equal(result.removedCount, 3);
    assert.equal(result.isLatestUserMessage, false);
  });
});

test('recallSessionMessage rewinds via handoff fallback when provider has no native recall', async () => {
  await isolated(async () => {
    const cursor = providerRegistry.resolveProvider('cursor').sessions;
    const originalFetchHistory = cursor.fetchHistory;
    const history: NormalizedMessage[] = [
      makeMsg('cur-1', 'u1', 'user', 'initial question', 'cursor'),
      makeMsg('cur-1', 'a1', 'assistant', 'initial answer', 'cursor'),
      makeMsg('cur-1', 'u2', 'user', 'follow-up question', 'cursor'),
      makeMsg('cur-1', 'a2', 'assistant', 'follow-up answer', 'cursor'),
    ];
    cursor.fetchHistory = async () => ({
      messages: history,
      total: history.length,
      hasMore: false,
      offset: 0,
      limit: null,
    });

    try {
      sessionsDb.createSession('cur-1', 'cursor', '/tmp/project', 'Cursor Test');

      const result = await sessionsService.recallSessionMessage('cur-1', { userTurnFromEnd: 0 });
      assert.equal(result.recalledContent, 'follow-up question');
      assert.equal(result.isLatestUserMessage, true);
      assert.equal(result.removedCount, 2);
      assert.equal(result.remainingCount, 2);

      const session = sessionsDb.getSessionById('cur-1');
      assert.equal(session?.provider_session_id, null);

      const handoff = sessionsDb.getSessionHandoff('cur-1');
      assert.ok(handoff);
      assert.deepEqual(
        handoff.messages.map((msg) => msg.content),
        ['initial question', 'initial answer'],
      );
      assert.match(handoff.promptPrefix, /initial question/);

      // Recalling the very first message clears the handoff completely
      const fullReset = await sessionsService.recallSessionMessage('cur-1', { userTurnFromEnd: 0 });
      assert.equal(fullReset.recalledContent, 'initial question');
      assert.equal(fullReset.remainingCount, 0);
      assert.equal(sessionsDb.getSessionHandoff('cur-1'), null);
    } finally {
      cursor.fetchHistory = originalFetchHistory;
    }
  });
});

/** A Claude conversation of one saved turn, in the place the CLI writes it and not yet noticed by the watcher. */
async function withNewTranscript(run: (sessionId: string, append: (role: 'user' | 'assistant', text: string) => Promise<void>) => Promise<void>) {
  await isolated(async () => {
    const native = randomUUID();
    const directory = path.join(os.homedir(), '.claude', 'projects', `-recall-${native}`);
    await mkdir(directory, { recursive: true });
    let parentUuid: string | null = null;
    const append = async (role: 'user' | 'assistant', text: string) => {
      const uuid = randomUUID();
      const row = {
        parentUuid, uuid, type: role, sessionId: native, cwd: '/tmp/recall', isSidechain: false, timestamp: new Date().toISOString(),
        message: role === 'user' ? { role, content: text } : { role, id: `msg_${uuid}`, content: [{ type: 'text', text }] },
      };
      parentUuid = uuid;
      await writeFile(path.join(directory, `${native}.jsonl`), `${JSON.stringify(row)}\n`, { flag: 'a' });
    };
    try {
      await append('user', 'first prompt');
      await append('assistant', 'first reply');
      sessionsDb.createAppSession('new-1', 'claude', '/tmp/recall', 'New');
      sessionsDb.assignProviderSessionId('new-1', native);
      await run('new-1', append);
    } finally {
      chatRunRegistry.clearAll();
      await rm(directory, { recursive: true, force: true });
    }
  });
}

test('the first message of a new conversation is found before the watcher has noticed its transcript', async () => {
  await withNewTranscript(async (sessionId) => {
    assert.equal(sessionsDb.getSessionById(sessionId)?.jsonl_path, null);

    const recalled = await sessionsService.recallSessionMessage(sessionId, {
      messageId: 'local_1', userTurnFromEnd: 0, content: 'first prompt',
    });

    assert.equal(recalled.recalledContent, 'first prompt');
    assert.equal(recalled.removedCount, 2);
    assert.deepEqual((await sessionsService.fetchHistory(sessionId)).messages, []);
  });
});

test('a message the engine never wrote down is taken back without touching the turn before it', async () => {
  await withNewTranscript(async (sessionId) => {
    for (const content of ['second prompt', 'first prompt']) {
      await delay(1_100);
      const run = chatRunRegistry.startRun({
        appSessionId: sessionId, provider: 'claude', providerSessionId: null, connection: null, userId: 1,
      });
      assert.ok(run);

      const recalled = await sessionsService.recallSessionMessage(sessionId, {
        messageId: 'local_2', userTurnFromEnd: 0, content,
      });

      assert.equal(recalled.recalledContent, content);
      assert.equal(recalled.removedCount, 0);
      assert.deepEqual(
        (await sessionsService.fetchHistory(sessionId)).messages.map((message) => message.content),
        ['first prompt', 'first reply'],
      );
    }
  });
});

test('a message above one that was never written down is still found', async () => {
  await withNewTranscript(async (sessionId, append) => {
    await append('user', 'second prompt');
    await append('assistant', 'second reply');

    const recalled = await sessionsService.recallSessionMessage(sessionId, {
      messageId: 'local_2', userTurnFromEnd: 1, content: 'second prompt',
    });

    assert.equal(recalled.recalledContent, 'second prompt');
    assert.equal(recalled.removedCount, 2);
    assert.equal(recalled.remainingCount, 2);
  });
});

test('a saved message that is gone is reported instead of taking another one back', async () => {
  await withNewTranscript(async (sessionId) => {
    await assert.rejects(
      sessionsService.recallSessionMessage(sessionId, { messageId: 'gone', userTurnFromEnd: 0, content: 'other prompt' }),
      { code: 'RECALL_TARGET_NOT_FOUND' },
    );
    assert.equal((await sessionsService.fetchHistory(sessionId)).messages.length, 2);
  });
});
