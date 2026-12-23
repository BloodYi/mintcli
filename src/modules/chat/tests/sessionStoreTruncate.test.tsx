import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';

import type { NormalizedMessage } from '@/shared/types';

/**
 * When an already-sent message is replaced, every client watching the session
 * drops the superseded turns before the replacement streams in — otherwise the
 * transcript shows the question twice until the next REST refresh.
 */

const sessionMessages = vi.fn();

vi.mock('@/shared/api', () => ({
  api: {
    providers: {
      sessionMessages: (...args: unknown[]) => sessionMessages(...args),
    },
  },
}));

const row = (id: string, content: string, anchor?: string): NormalizedMessage => ({
  id,
  kind: 'text',
  role: anchor ? 'user' : 'assistant',
  provider: 'claude',
  sessionId: 'session-1',
  content,
  timestamp: `2026-01-01T00:00:0${id}.000Z`,
  ...(anchor ? { transcriptAnchorId: anchor } : {}),
} as NormalizedMessage);

const HISTORY = [
  row('1', 'first prompt', 'u1'),
  row('2', 'first answer'),
  row('3', 'second prompt', 'u2'),
  row('4', 'second answer'),
];

beforeEach(() => {
  sessionMessages.mockReset();
  sessionMessages.mockResolvedValue({
    ok: true,
    json: async () => ({ data: { messages: HISTORY, total: HISTORY.length, hasMore: false } }),
  });
});

afterEach(() => {
  vi.resetModules();
});

async function loadedStore() {
  const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
  const view = renderHook(() => useSessionStore());
  await act(async () => {
    await view.result.current.fetchFromServer('session-1', { limit: 20, offset: 0 });
  });
  return view;
}

it('reconciles consecutive Antigravity sends when the browser clock is ahead', async () => {
  const { result } = await loadedStore();
  const firstPrompt = {
    ...row('new-user-1', 'Continue', 'new-user-1'),
    provider: 'antigravity' as const,
    timestamp: '2026-01-01T00:00:05.000Z',
  };
  const nextPrompt = {
    ...firstPrompt, id: 'new-user-2', transcriptAnchorId: 'new-user-2', timestamp: '2026-01-01T00:00:07.000Z',
  };
  const firstReply = { ...row('6', 'First reply'), provider: 'antigravity' as const };
  const nextReply = { ...row('8', 'Second reply'), provider: 'antigravity' as const };
  const optimistic = (prompt: NormalizedMessage): NormalizedMessage => ({
    ...prompt, id: `local_${prompt.id}`, transcriptAnchorId: undefined, timestamp: '2026-01-01T00:01:30.000Z',
  });
  const turns = [firstPrompt, firstReply, nextPrompt, nextReply];

  act(() => {
    result.current.appendRealtime('session-1', optimistic(firstPrompt));
    result.current.appendRealtime('session-1', firstPrompt);
    result.current.appendRealtime('session-1', firstReply);
    result.current.appendRealtime('session-1', nextPrompt);
    result.current.appendRealtime('session-1', optimistic(nextPrompt));
    result.current.appendRealtime('session-1', nextReply);
  });
  assert.deepEqual(result.current.getMessages('session-1').slice(-4), turns);

  sessionMessages.mockResolvedValueOnce(Response.json({
    data: { messages: [...HISTORY, ...turns], total: HISTORY.length + turns.length, hasMore: false },
  }));
  await act(async () => { await result.current.refreshLatestFromServer('session-1'); });
  assert.deepEqual(result.current.getMessages('session-1'), [...HISTORY, ...turns]);
  assert.deepEqual(result.current.getSessionSlot('session-1')?.realtimeMessages, []);
});

it('inserts a delayed Antigravity user acknowledgement before its live reply in a fresh tab', async () => {
  const { result } = await loadedStore();
  const prompt = { ...row('1', 'Prompt', '1'), provider: 'antigravity' as const };
  const reply = { ...row('2', 'Reply'), provider: 'antigravity' as const };

  act(() => {
    result.current.appendRealtime('fresh', reply);
    result.current.appendRealtime('fresh', prompt);
  });
  assert.deepEqual(result.current.getMessages('fresh').map((message) => message.id), ['1', '2']);
});

it('keeps a repeated Antigravity prompt pending until an older server saves a new matching row', async () => {
  const { result } = await loadedStore();
  const local = {
    ...row('5', 'first prompt', 'new'),
    id: 'local_client-id', provider: 'antigravity' as const, transcriptAnchorId: undefined,
  };
  act(() => result.current.appendRealtime('session-1', local));
  assert.equal(result.current.getMessages('session-1').at(-1)?.id, local.id);

  const earlier = HISTORY.map((message, index) => ({
    ...message, id: `earlier-${index}`, content: `Earlier message ${index}`, timestamp: '2025-12-31T23:59:00.000Z',
  }));
  const refreshed = [...earlier, ...HISTORY];
  sessionMessages.mockResolvedValueOnce(Response.json({
    data: { messages: refreshed, total: refreshed.length, hasMore: false },
  }));
  await act(async () => { await result.current.refreshLatestFromServer('session-1'); });
  assert.equal(result.current.getMessages('session-1').at(-1)?.id, local.id);

  const saved = { ...row('6', 'first prompt', 'legacy-server-id'), provider: 'antigravity' as const };
  sessionMessages.mockResolvedValueOnce(Response.json({
    data: { messages: [...refreshed, saved], total: refreshed.length + 1, hasMore: false },
  }));
  await act(async () => { await result.current.refreshLatestFromServer('session-1'); });
  assert.deepEqual(result.current.getMessages('session-1'), [...refreshed, saved]);
  assert.deepEqual(result.current.getSessionSlot('session-1')?.realtimeMessages, []);
});

describe('truncateAt', () => {
  it('drops the anchored message and everything after it', async () => {
    const { result } = await loadedStore();

    act(() => {
      result.current.truncateAt('session-1', 'u2');
    });

    assert.deepEqual(
      result.current.getMessages('session-1').map((message) => message.content),
      ['first prompt', 'first answer'],
    );
  });

  it('keeps a message whose anchor was not the cut point', async () => {
    const { result } = await loadedStore();

    act(() => {
      result.current.truncateAt('session-1', 'u1');
    });

    assert.deepEqual(result.current.getMessages('session-1'), []);
  });

  it('leaves the transcript alone for an anchor it does not hold', async () => {
    const { result } = await loadedStore();

    act(() => {
      result.current.truncateAt('session-1', 'not-here');
    });

    assert.equal(result.current.getMessages('session-1').length, 4);
  });

  it('clears rows that streamed for the turn being replaced', async () => {
    const { result } = await loadedStore();

    act(() => {
      result.current.appendRealtime('session-1', row('5', 'streaming reply'));
    });
    assert.equal(result.current.getMessages('session-1').length, 5);

    act(() => {
      result.current.truncateAt('session-1', 'u2');
    });

    assert.deepEqual(
      result.current.getMessages('session-1').map((message) => message.content),
      ['first prompt', 'first answer'],
    );
  });

  it('keeps the replacement the cut was made for', async () => {
    const { result } = await loadedStore();

    // The composer appends its echo of the edited message before the server
    // acknowledges the edit, so the cut arrives with the replacement already
    // on screen. Clearing it left the chat pane without the message the user
    // had just sent until the run finished.
    act(() => {
      result.current.appendRealtime('session-1', {
        ...row('5', 'second prompt, corrected'),
        role: 'user',
        replacesAnchorId: 'u2',
      } as NormalizedMessage);
    });

    act(() => {
      result.current.truncateAt('session-1', 'u2');
    });

    assert.deepEqual(
      result.current.getMessages('session-1').map((message) => message.content),
      ['first prompt', 'first answer', 'second prompt, corrected'],
    );
  });

  it('keeps the replacement last when the kept history comes back re-stamped', async () => {
    const { result } = await loadedStore();

    act(() => {
      result.current.appendRealtime('session-1', {
        ...row('5', 'second prompt, corrected'),
        role: 'user',
        replacesAnchorId: 'u2',
      } as NormalizedMessage);
      result.current.truncateAt('session-1', 'u2');
    });

    // A provider that rewinds by branching writes the surviving turns into a
    // fresh transcript, so the next refresh returns them stamped later than
    // the replacement was typed. Without a floor on where a replacement can
    // sort, the message the user just sent moves to the top.
    sessionMessages.mockResolvedValue({
      ok: true,
      json: async () => ({
        data: {
          messages: [
            { ...row('1', 'first prompt', 'u1'), timestamp: '2026-01-01T00:00:09.000Z' },
            { ...row('2', 'first answer'), timestamp: '2026-01-01T00:00:09.001Z' },
          ],
          total: 2,
          hasMore: false,
        },
      }),
    });

    await act(async () => {
      await result.current.refreshLatestFromServer('session-1');
    });

    assert.deepEqual(
      result.current.getMessages('session-1').map((message) => message.content),
      ['first prompt', 'first answer', 'second prompt, corrected'],
    );
  });

  it('keeps only the newest replacement when an earlier attempt was refused', async () => {
    const { result } = await loadedStore();

    // A refused send leaves its echo in place — nothing rolls it back — so by
    // the time an edit succeeds the store can be holding two attempts at the
    // same message.
    act(() => {
      result.current.appendRealtime('session-1', {
        ...row('5', 'first attempt'),
        role: 'user',
        replacesAnchorId: 'u2',
      } as NormalizedMessage);
      result.current.appendRealtime('session-1', {
        ...row('6', 'second attempt'),
        role: 'user',
        replacesAnchorId: 'u2',
      } as NormalizedMessage);
      result.current.truncateAt('session-1', 'u2');
    });

    assert.deepEqual(
      result.current.getMessages('session-1').map((message) => message.content),
      ['first prompt', 'first answer', 'second attempt'],
    );
  });

  it('clears a replacement tagged for a different cut', async () => {
    const { result } = await loadedStore();

    act(() => {
      result.current.appendRealtime('session-1', {
        ...row('5', 'first prompt, corrected'),
        role: 'user',
        replacesAnchorId: 'u1',
      } as NormalizedMessage);
    });

    act(() => {
      result.current.truncateAt('session-1', 'u2');
    });

    assert.deepEqual(
      result.current.getMessages('session-1').map((message) => message.content),
      ['first prompt', 'first answer'],
    );
  });
});

describe('transcript array reuse', () => {
  it('shares unchanged rows and copies only when removing echoes', async () => {
    const { result } = await loadedStore();
    assert.equal(result.current.getMessages('session-1'), HISTORY);
    const raw = [
      ...HISTORY,
      row('5', 'second answer'),
      { ...row('6', 'final'), kind: 'stream_delta' },
      row('7', 'final'),
      row('8', 'final'),
      row('9', 'next', 'u3'),
    ];
    sessionMessages.mockResolvedValueOnce({ ok: true, json: async () => ({ data: { messages: raw } }) });
    await act(async () => { await result.current.fetchFromServer('session-1'); });
    assert.deepEqual(result.current.getMessages('session-1').map(m => m.id), ['1', '2', '3', '4', '7', '9']);
    assert.equal(result.current.getSessionSlot('session-1')?.offset, 9);
    assert.equal(raw[5].kind, 'stream_delta');
  });
});

it('retires the Codex echo on session re-entry when the client clock runs ahead', async () => {
  const { result } = await loadedStore();
  const local = {
    ...row('5', 'first prompt', 'new'),
    id: 'local_codex', provider: 'codex' as const, transcriptAnchorId: undefined,
    timestamp: '2026-01-01T00:01:18.000Z',
  };
  act(() => result.current.appendRealtime('session-1', local));
  // An intentional repeat must remain visible until its own saved row arrives.
  assert.equal(result.current.getMessages('session-1').at(-1)?.id, local.id);
  const saved = { ...row('5', 'first prompt', 'codex-turn'), provider: 'codex' as const };
  const reply = { ...row('6', 'final answer'), provider: 'codex' as const };
  const messages = [...HISTORY, saved, reply];
  sessionMessages.mockResolvedValueOnce(Response.json({
    data: { messages, total: messages.length, hasMore: false },
  }));
  await act(async () => { await result.current.refreshLatestFromServer('session-1'); });
  assert.deepEqual(result.current.getMessages('session-1').map(m => m.id), messages.map(m => m.id));
  assert.deepEqual(result.current.getSessionSlot('session-1')?.realtimeMessages, []);
});

it('shows a prompt the server sent once, whether the page was open before or after it was saved', async () => {
  const { result } = await loadedStore();
  // A scheduled message, echoed by the gateway with the server's clock. The
  // same words were already sent a few seconds earlier.
  const echo = {
    ...row('6', 'second prompt', 'new'),
    id: 'local_scheduled', provider: 'codex' as const, transcriptAnchorId: undefined, seq: 2,
  };
  const saved = { ...row('7', 'second prompt', 'codex-turn'), provider: 'codex' as const };
  const partial = { ...row('8', 'working on it'), provider: 'codex' as const };
  const messages = [...HISTORY, saved, partial];

  act(() => result.current.appendRealtime('session-1', echo));
  assert.deepEqual(result.current.getMessages('session-1').map(m => m.id), [...HISTORY, echo].map(m => m.id));

  sessionMessages.mockResolvedValueOnce(Response.json({
    data: { messages, total: messages.length, hasMore: false },
  }));
  await act(async () => { await result.current.refreshLatestFromServer('session-1'); });
  assert.deepEqual(result.current.getMessages('session-1').map(m => m.id), messages.map(m => m.id));

  // A page opened now loads that history first, and then replays the turn from its start.
  act(() => result.current.appendRealtime('session-1', echo));
  assert.deepEqual(result.current.getMessages('session-1').map(m => m.id), messages.map(m => m.id));
});

it('keeps partial replies separate through navigation and background completion', async () => {
  const { result } = await loadedStore();
  const store = result.current;
  act(() => {
    store.queueStreamDelta('a', 'first', 'claude');
    store.queueStreamDelta('b', 'other', 'codex');
    store.flushStreams();
    store.queueStreamDelta('a', ' reply', 'claude');
    store.finalizeStreaming('b');
    store.finalizeStreaming('a');
  });
  assert.deepEqual(store.getMessages('a').map(row => row.content), ['first reply']);
  assert.deepEqual(store.getMessages('b').map(row => row.content), ['other']);
  assert.equal(store.getMessages('b')[0].provider, 'codex');
  assert.equal(store.getMessages('a')[0].kind, 'text');
});

it('keeps new text visible when history contains an older snapshot of the same step', async () => {
  const { result } = await loadedStore();
  const store = result.current;
  const partial = { ...row('5', 'Hel'), isStreaming: true, provider: 'antigravity' as const };
  const loadSnapshot = async (message: NormalizedMessage) => {
    sessionMessages.mockResolvedValueOnce({
      ok: true, json: async () => ({ data: { messages: [...HISTORY, message], total: 5, hasMore: false } }),
    });
    await act(async () => { await store.fetchFromServer('session-1'); });
  };
  await loadSnapshot(partial);
  act(() => store.appendRealtime('session-1', { ...partial, content: 'Hello' }));
  assert.equal(store.getMessages('session-1').at(-1)?.content, 'Hello');
  const final = { ...partial, content: 'Hello world', isStreaming: false };
  act(() => store.appendRealtime('session-1', final));
  await loadSnapshot(partial);
  assert.deepEqual(store.getMessages('session-1'), [...HISTORY, final]);
  await loadSnapshot(final);
  assert.equal(store.getSessionSlot('session-1')?.realtimeMessages.length, 0);
});

it('keeps a slow-clock send and its stream after history through stale and fresh reads', async () => {
  const { result } = await loadedStore();
  const store = result.current;
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date('2025-12-31T23:59:00Z'));
    act(() => {
      store.appendRealtime('session-1', {
        ...row('5', 'next', 'turn'), id: 'local_next', provider: 'codex',
        transcriptAnchorId: undefined, timestamp: new Date().toISOString(),
      });
      store.queueStreamDelta('session-1', 'reply', 'codex');
      store.flushStreams();
    });
    const tail = () => store.getMessages('session-1').slice(-2).map(m => m.content);
    assert.deepEqual(tail(), ['next', 'reply']);
    act(() => store.finalizeStreaming('session-1'));
    await act(async () => { await store.refreshLatestFromServer('session-1'); });
    assert.deepEqual(tail(), ['next', 'reply']);
    const messages = [...HISTORY, row('5', 'next', 'turn'), row('6', 'reply')];
    for (const page of [messages.slice(0, -1), messages]) {
      sessionMessages.mockResolvedValueOnce(Response.json({
        data: { messages: page, total: page.length, hasMore: false },
      }));
      await act(async () => { await store.refreshLatestFromServer('session-1'); });
      assert.deepEqual(tail(), ['next', 'reply']);
    }
    assert.deepEqual(store.getMessages('session-1'), messages);
  } finally {
    vi.useRealTimers();
  }
});

it('shows the steps of a finished Codex turn once, and keeps what the transcript does not have yet', async () => {
  const { result } = await loadedStore();
  const codex = (message: Partial<NormalizedMessage> & { id: string }, second: number): NormalizedMessage => ({
    provider: 'codex', sessionId: 'session-1', timestamp: `2026-01-01T00:00:0${second}.000Z`, ...message,
  } as NormalizedMessage);
  // Codex names its live steps itself; the transcript knows them by call id.
  const live = [
    codex({ id: 'run:item_0', kind: 'thinking', content: 'Looking' }, 6),
    codex({ id: 'run:item_1', kind: 'tool_use', toolName: 'Bash', toolId: 'run:item_1', toolInput: { command: 'ls' } }, 6),
    codex({ id: 'run:item_1_result', kind: 'tool_result', toolId: 'run:item_1', content: 'a.ts' }, 6),
    codex({ id: 'run:item_2', kind: 'text', role: 'assistant', content: 'One file.' }, 7),
    codex({ id: 'run:item_3', kind: 'tool_use', toolName: 'Bash', toolId: 'run:item_3', toolInput: { command: 'wc a.ts' } }, 8),
    codex({ id: 'failed', kind: 'error', content: 'Quota used up' }, 9),
  ];
  const prompt = codex({ id: 'saved-0', kind: 'text', role: 'user', content: 'Which files?' }, 5);
  const saved = [
    prompt,
    codex({ id: 'saved-1', kind: 'thinking', content: 'Looking' }, 6),
    codex({ id: 'saved-2', kind: 'tool_use', toolName: 'Bash', toolId: 'call-1', toolInput: '{"command":"ls"}' }, 6),
    codex({ id: 'saved-3', kind: 'text', role: 'assistant', content: 'One file.' }, 7),
  ];
  act(() => { for (const message of [prompt, ...live]) result.current.appendRealtime('session-1', message); });

  sessionMessages.mockResolvedValueOnce(Response.json({
    data: { messages: [...HISTORY, ...saved], total: HISTORY.length + saved.length, hasMore: false },
  }));
  await act(async () => { await result.current.refreshLatestFromServer('session-1'); });
  assert.deepEqual(
    result.current.getMessages('session-1').slice(HISTORY.length).map((message) => message.id),
    ['saved-0', 'saved-1', 'saved-2', 'saved-3', 'run:item_3', 'failed'],
  );
});
