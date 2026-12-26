import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, it, vi } from 'vitest';

import { normalizedToChatMessages } from '@/modules/chat/hooks/useChatMessages';
import { useChatRealtimeHandlers } from '@/modules/chat/hooks/useChatRealtimeHandlers';
import { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import { getIntrinsicMessageKey } from '@/modules/chat/utils/messageKeys';
import type * as SharedApi from '@/shared/api';
import type { NormalizedMessage, ServerEvent } from '@/shared/types';

/**
 * A reply is shown while it is being written: the server sends what was added
 * (`text_delta`) and then the complete row. These follow one session through the
 * event handler and the store, the way a page does, and look at what a reader
 * would see.
 */

const sessionMessages = vi.fn();
vi.mock('@/shared/api', async (importOriginal) => {
  const original = await importOriginal<typeof SharedApi>();
  return {
    ...original,
    api: {
      ...original.api,
      providers: {
        ...original.api.providers,
        sessionMessages: (...args: unknown[]) => sessionMessages(...args),
      },
    },
  };
});

const SESSION = 'session-1';
const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();

const row = (id: string, second: number, content: string, fields: Partial<NormalizedMessage> = {}): NormalizedMessage => ({
  id, sessionId: SESSION, timestamp: at(second), provider: 'claude', kind: 'text', role: 'assistant', content, ...fields,
});
const prompt = row('u1', 1, 'Tell me', { role: 'user', transcriptAnchorId: 'u1' });

function openPage() {
  let listener: (event: ServerEvent) => void = () => {};
  const subscribe = (next: (event: ServerEvent) => void) => {
    listener = next;
    return () => {};
  };
  const lastSeqRef = { current: new Map() };
  const statusCheckSentAtRef = { current: new Map() };
  const requestLatestMessages = vi.fn(async () => {});
  const { result } = renderHook(() => {
    const store = useSessionStore();
    store.setActiveSession(SESSION);
    useChatRealtimeHandlers({
      isActive: true, subscribe, provider: 'claude', selectedSession: { id: SESSION } as never,
      currentSessionId: SESSION, setTokenBudget: () => {}, pendingPermissionRequests: [],
      setPendingPermissionRequests: () => {}, lastSeqRef, statusCheckSentAtRef,
      requestLatestMessages, sessionStore: store,
    });
    return store;
  });

  let seq = 0;
  let runId = 'run-1';
  return {
    receive: (event: Record<string, unknown>) => act(() => {
      seq += 1;
      listener({ sessionId: SESSION, runId, seq, ...event } as ServerEvent);
    }),
    startNextRun: () => { runId = 'run-2'; seq = 0; },
    acknowledge: (isProcessing: boolean) => act(() => {
      listener({ kind: 'chat_subscribed', sessionId: SESSION, isProcessing } as ServerEvent);
    }),
    loadHistory: async (messages: NormalizedMessage[]) => {
      sessionMessages.mockResolvedValueOnce(Response.json({ data: { messages, total: messages.length, hasMore: false } }));
      await act(async () => { await result.current.refreshLatestFromServer(SESSION); });
    },
    rows: () => result.current.getMessages(SESSION),
    shown: () => normalizedToChatMessages(result.current.getMessages(SESSION))
      .map((message) => `${message.isThinking ? 'thought' : message.type}${message.isStreaming ? '…' : ''}: ${message.content}`),
    keys: () => normalizedToChatMessages(result.current.getMessages(SESSION)).map(getIntrinsicMessageKey),
  };
}

const piece = (rowId: string, offset: number, content: string, fields: Record<string, unknown> = {}) => ({
  kind: 'text_delta', provider: 'claude', timestamp: at(2), rowId, rowKind: 'text', offset, content, ...fields,
});

beforeEach(() => {
  sessionMessages.mockReset();
});

describe('a reply that is being written', () => {
  it('grows in place and becomes the complete row', async () => {
    const page = openPage();
    await page.loadHistory([prompt]);

    page.receive(piece('live', 0, 'One'));
    page.receive(piece('live', 3, ' two'));
    assert.deepEqual(page.shown(), ['user: Tell me', 'assistant…: One two']);

    page.receive(row('live', 4, 'One two three') as never);
    assert.deepEqual(page.shown(), ['user: Tell me', 'assistant: One two three']);
  });

  it('follows a provider that rewrites the end of what it said', () => {
    const page = openPage();
    page.receive(piece('live', 0, 'The answer is 41'));
    page.receive(piece('live', 15, '2, surely'));
    assert.deepEqual(page.shown(), ['assistant…: The answer is 42, surely']);
  });

  it('keeps thoughts and replies apart', () => {
    const page = openPage();
    page.receive(piece('thought', 0, 'Hm', { rowKind: 'thinking' }));
    page.receive(piece('reply', 0, 'Yes', { timestamp: at(3) }));
    page.receive(piece('thought', 2, ', yes', { rowKind: 'thinking' }));
    assert.deepEqual(page.shown(), ['thought…: Hm, yes', 'assistant…: Yes']);
  });

  it('is the same bubble under the id Claude gives the finished row, and after the history was read', async () => {
    const page = openPage();
    await page.loadHistory([prompt]);
    page.receive(piece('live_msg_0', 0, 'Done'));
    const keyWhileWriting = page.keys()[1];

    page.receive({ ...row('uuid_0', 4, 'Done.'), replacesRowId: 'live_msg_0' });
    assert.deepEqual(page.shown(), ['user: Tell me', 'assistant: Done.']);
    assert.equal(page.keys()[1], keyWhileWriting);

    await page.loadHistory([prompt, row('uuid_0', 4, 'Done.')]);
    assert.deepEqual(page.shown(), ['user: Tell me', 'assistant: Done.']);
    assert.equal(page.rows()[1].id, 'uuid_0', 'the row itself has its real id, which edit and recall send back');
    assert.equal(page.keys()[1], keyWhileWriting);
  });

  it('is the same bubble when the saved reply only has the same text, as with Codex', async () => {
    const page = openPage();
    await page.loadHistory([{ ...prompt, provider: 'codex' }]);
    page.receive(piece('item_1', 0, 'Done', { provider: 'codex' }));
    const keyWhileWriting = page.keys()[1];
    page.receive(row('item_1', 4, 'Done.', { provider: 'codex' }) as never);
    page.receive({ kind: 'complete', success: true });

    await page.loadHistory([{ ...prompt, provider: 'codex' }, row('saved-1', 5, 'Done.', { provider: 'codex' })]);
    assert.deepEqual(page.rows().map((message) => message.id), ['u1', 'saved-1']);
    assert.equal(page.keys()[1], keyWhileWriting);
  });

  it('disappears when the request behind it was broken off and is sent again', () => {
    const page = openPage();
    page.receive(piece('live-1', 0, 'First tr'));
    page.receive(row('live-1', 2, '') as never);
    page.receive(piece('live-2', 0, 'Second try', { timestamp: at(5) }));
    assert.deepEqual(page.shown(), ['assistant…: Second try']);
  });

  it('is left out until it is complete where the page has missed its beginning', () => {
    const page = openPage();
    page.receive(piece('live', 40, 'the end of a sentence'));
    assert.deepEqual(page.shown(), []);
    page.receive(row('live', 4, 'All of it, with the end of a sentence') as never);
    assert.deepEqual(page.shown(), ['assistant: All of it, with the end of a sentence']);
  });

  it('continues from the saved text where the provider saves a reply while writing it', async () => {
    const page = openPage();
    const saved = row('step-1', 2, 'One two', { provider: 'antigravity', isStreaming: true });
    page.receive(piece('step-1', 0, 'One', { provider: 'antigravity' }));
    await page.loadHistory([prompt, saved]);
    page.receive(piece('step-1', 3, ' two three', { provider: 'antigravity' }));
    assert.deepEqual(page.shown(), ['user: Tell me', 'assistant…: One two three']);
  });
});

describe('a reply that nobody finishes', () => {
  it('stays as it is after a stop, until the rest of what was written is saved', async () => {
    const page = openPage();
    await page.loadHistory([prompt]);
    page.receive(piece('live_msg_0', 0, 'Half a sen'));
    page.receive({ ...row('live_msg_0', 2, 'Half a sentence'), isCutOff: true });
    page.receive({ kind: 'complete', aborted: true });
    assert.deepEqual(page.shown(), ['user: Tell me', 'assistant: Half a sentence']);

    await page.loadHistory([prompt, row('uuid_0', 3, 'Half a sentence or so')]);
    assert.deepEqual(page.shown(), ['user: Tell me', 'assistant: Half a sentence or so']);
  });

  it.each([
    ['before', 'after'], ['after', 'before'],
  ])('is replaced by the saved one when the run ended during a lost connection (history read %s the server says so)', async (order) => {
    const page = openPage();
    await page.loadHistory([prompt]);
    page.receive(piece('thought', 0, 'Let me', { rowKind: 'thinking' }));
    page.receive(piece('live_msg_1', 0, 'The answ', { timestamp: at(3) }));

    const history = [prompt, row('uuid_0', 4, 'Let me think', { kind: 'thinking', role: undefined }), row('uuid_1', 5, 'The answer')];
    if (order === 'before') {
      await page.loadHistory(history);
      page.acknowledge(false);
    } else {
      page.acknowledge(false);
      await page.loadHistory(history);
    }
    assert.deepEqual(page.shown(), ['user: Tell me', 'thought: Let me think', 'assistant: The answer']);
  });

  it('is kept when the saved history does not have it', async () => {
    const page = openPage();
    await page.loadHistory([prompt]);
    page.receive(piece('live', 0, 'Something'));
    page.acknowledge(false);
    await page.loadHistory([prompt, row('uuid_0', 5, 'Another reply')]);
    assert.deepEqual(page.shown(), ['user: Tell me', 'assistant: Something', 'assistant: Another reply']);
  });

  it('does not go on growing when the next run starts', () => {
    const page = openPage();
    page.receive(piece('live', 0, 'Unfinished'));
    page.startNextRun();
    page.receive(piece('live-2', 0, 'New', { timestamp: at(9) }));
    assert.deepEqual(page.shown(), ['assistant: Unfinished', 'assistant…: New']);
  });

  it('is still being written after a lost connection if the run goes on', () => {
    const page = openPage();
    page.receive(piece('live', 0, 'One'));
    page.acknowledge(true);
    // What the server replays is all of it so far, not the pieces that were missed.
    page.receive(piece('live', 0, 'One two three'));
    page.receive(piece('live', 13, ' four'));
    assert.deepEqual(page.shown(), ['assistant…: One two three four']);
  });
});
