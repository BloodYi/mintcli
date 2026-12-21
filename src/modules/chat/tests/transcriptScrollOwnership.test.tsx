import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { NormalizedMessage, Project, ProjectSession } from '@/shared/types';

/**
 * The transcript's scroll position is written from five places coordinated by
 * refs and timers rather than by one owner. These are the two cases where that
 * coordination was observably wrong; both are timing bugs, so they are driven
 * on fake timers rather than by clicking.
 */

vi.mock('@/shared/api', () => ({
  api: {
    providers: {
      sessionTokenUsage: () => Promise.resolve({ ok: false, json: async () => ({}) }),
    },
  },
}));

const SESSION_A = 'session-a';
const SESSION_B = 'session-b';

const project: Project = {
  projectId: 'project-1',
  path: '/repo',
  fullPath: '/repo',
  displayName: 'Repo',
  isStarred: false,
};

const buildMessage = (index: number, timestamp: string): NormalizedMessage => ({
  id: `m-${index}`,
  kind: 'text',
  role: index % 2 === 0 ? 'user' : 'assistant',
  provider: 'claude',
  sessionId: SESSION_A,
  content: `message ${index}`,
  timestamp,
} as NormalizedMessage);

/**
 * jsdom has no layout, so scrollHeight/clientHeight are always 0 and assigning
 * scrollTop emits nothing. These are the exact reads the scroll code makes.
 */
function createContainer(scrollHeight: number, clientHeight: number) {
  const element = document.createElement('div');
  const writes: number[] = [];
  let scrollTop = scrollHeight - clientHeight;

  Object.defineProperty(element, 'scrollHeight', { get: () => scrollHeight });
  Object.defineProperty(element, 'clientHeight', { get: () => clientHeight });
  Object.defineProperty(element, 'scrollTop', {
    get: () => scrollTop,
    set: (next: number) => {
      scrollTop = next;
      writes.push(next);
    },
  });

  return { element: element as HTMLDivElement, writes, scrollHeight };
}

function createStore(messagesBySession: Map<string, NormalizedMessage[]>) {
  // A hydrated slot, so the session-loading effect takes its early return
  // instead of re-fetching on every render.
  const slotFor = (sessionId: string) => ({
    fetchedAt: 1,
    status: 'idle' as const,
    total: messagesBySession.get(sessionId)?.length ?? 0,
    hasMore: false,
    offset: messagesBySession.get(sessionId)?.length ?? 0,
  });

  return {
    fetchFromServer: vi.fn(async (sessionId: string) => slotFor(sessionId)),
    fetchMore: vi.fn(async (sessionId: string) => ({ slot: slotFor(sessionId), prependedCount: 0 })),
    appendRealtime: vi.fn(),
    refreshLatestFromServer: vi.fn(async (sessionId: string) => ({
      slot: slotFor(sessionId),
      applied: true,
      changed: false,
      deferred: false,
    })),
    setActiveSession: vi.fn(),
    isStale: vi.fn(() => false),
    updateStreaming: vi.fn(),
    finalizeStreaming: vi.fn(),
    getMessages: vi.fn((sessionId: string) => messagesBySession.get(sessionId) ?? []),
    getSessionSlot: vi.fn((sessionId: string) => slotFor(sessionId)),
  };
}

async function renderChatSessionState(options: {
  session: ProjectSession;
  store: ReturnType<typeof createStore>;
}) {
  const { useChatSessionState } = await import('@/modules/chat/hooks/useChatSessionState');

  return renderHook(
    ({ session }: { session: ProjectSession }) =>
      useChatSessionState({
        isActive: true,
        selectedProject: project,
        selectedSession: session,
        ws: null,
        sendMessage: vi.fn(),
        resetStreamingState: vi.fn(),
        statusCheckSentAtRef: { current: new Map() },
        lastSeqRef: { current: new Map() },
        sessionStore: options.store as never,
      }),
    { initialProps: { session: options.session } },
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  // The initial-scroll effect is a separate writer that re-scrolls to the
  // bottom every animation frame until the height settles. It would satisfy an
  // assertion meant for the deferred timer, so it is silenced here — these
  // tests are about which writer wins, and it is not one of the two.
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
  localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.resetModules();
});

describe('deferred scroll-to-bottom', () => {
  it('does not yank the view back down when the user scrolls up inside the delay', async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, [buildMessage(0, '2026-01-01T00:00:00.000Z')]],
    ]);
    const store = createStore(messages);
    const { result, rerender } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    const container = createContainer(5000, 500);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;

    // A new row lands while the user is at the bottom: a scroll is armed for +50ms.
    messages.set(SESSION_A, [
      ...messages.get(SESSION_A)!,
      buildMessage(1, '2026-01-01T00:00:01.000Z'),
    ]);
    act(() => {
      rerender({ session: { id: SESSION_A } as ProjectSession });
    });

    // ...and the user drags upward before it fires.
    act(() => {
      result.current.setIsUserScrolledUp(true);
    });
    container.writes.length = 0;

    act(() => {
      vi.advanceTimersByTime(200);
    });

    assert.deepEqual(
      container.writes,
      [],
      `a scroll armed before the user scrolled up must not fire afterwards; got ${JSON.stringify(container.writes)}`,
    );
  });

  it('pins a replaced tail before paint even when the message count stays fixed', async () => {
    const messages = new Map([[SESSION_A, [buildMessage(0, '2026-01-01T00:00:00.000Z')]]]);
    const session = { id: SESSION_A } as ProjectSession;
    const { result, rerender } = await renderChatSessionState({ session, store: createStore(messages) });
    const container = createContainer(5000, 500);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;
    messages.set(SESSION_A, [buildMessage(1, '2026-01-01T00:00:01.000Z')]);
    rerender({ session });
    expect(container.writes).toContain(container.scrollHeight);
    act(() => result.current.setIsUserScrolledUp(true));
    container.writes.length = 0;
    messages.set(SESSION_A, [buildMessage(2, '2026-01-01T00:00:02.000Z')]);
    rerender({ session });
    expect(container.writes).toEqual([]);
  });

  it('still sticks to the bottom when the user has not scrolled away', async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, [buildMessage(0, '2026-01-01T00:00:00.000Z')]],
    ]);
    const store = createStore(messages);
    const { result, rerender } = await renderChatSessionState({
      session: { id: SESSION_A } as ProjectSession,
      store,
    });

    const container = createContainer(5000, 500);
    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;

    messages.set(SESSION_A, [
      ...messages.get(SESSION_A)!,
      buildMessage(1, '2026-01-01T00:00:01.000Z'),
    ]);
    act(() => {
      rerender({ session: { id: SESSION_A } as ProjectSession });
    });
    container.writes.length = 0;

    act(() => {
      vi.advanceTimersByTime(200);
    });

    expect(container.writes).toContain(container.scrollHeight);
  });
});

describe('search jump ownership', () => {
  it('does not follow the user into the next session', { timeout: 20_000 }, async () => {
    const messages = new Map<string, NormalizedMessage[]>([
      [SESSION_A, [buildMessage(0, '2026-01-01T00:00:00.000Z')]],
      [SESSION_B, [buildMessage(1, '2026-01-01T00:00:05.000Z')]],
    ]);
    const store = createStore(messages);
    const searchSession = {
      id: SESSION_A,
      __searchTargetSnippet: 'message 0',
      __searchTargetTimestamp: '2026-01-01T00:00:00.000Z',
    } as unknown as ProjectSession;

    const { result, rerender } = await renderChatSessionState({ session: searchSession, store });

    const container = createContainer(5000, 500);
    // The row session B renders. The jump requested against session A resolves
    // by timestamp, and on its last retry it accepts the nearest row it can
    // find — which, after the switch, is this one.
    const sessionBRow = document.createElement('div');
    sessionBRow.setAttribute('data-message-timestamp', '2026-01-01T00:00:05.000Z');
    container.element.appendChild(sessionBRow);

    (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;

    // Let the jump arm and start retrying.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });

    // The user gives up waiting and opens a different session.
    await act(async () => {
      rerender({ session: { id: SESSION_B } as ProjectSession });
    });

    // Let the whole retry budget elapse (20 retries, 150ms apart).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3400);
    });

    assert.equal(
      scrollIntoView.mock.calls.length,
      0,
      'a jump requested in the previous session must not scroll the new one',
    );
    assert.equal(
      container.element.querySelectorAll('.search-highlight-flash').length,
      0,
      'and must not flash the search highlight on one of its rows',
    );
  });
});

it('starts one older page on upward motion before hitting the top', async () => {
  const store = createStore(new Map());
  store.fetchFromServer.mockResolvedValueOnce({ ...store.getSessionSlot(SESSION_A), hasMore: true });
  const { result } = await renderChatSessionState({
    session: { id: SESSION_A } as ProjectSession,
    store,
  });
  await act(async () => {});
  const { element } = createContainer(3000, 500);
  (result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = element;
  await act(async () => {
    element.scrollTop = 700;
    await result.current.handleScroll();
    element.scrollTop = 900;
    await result.current.handleScroll();
  });
  expect(store.fetchMore).not.toHaveBeenCalled();
  await act(async () => {
    element.scrollTop = 350;
    await Promise.all([result.current.handleScroll(), result.current.handleScroll()]);
  });
  expect(store.fetchMore).toHaveBeenCalledTimes(1);
  expect(result.current.showLoadAllOverlay).toBe(false);
});

it('shares a pending first page and ignores it after switching sessions', async () => {
  const store = createStore(new Map());
  let finish!: (slot: ReturnType<typeof store.getSessionSlot>) => void;
  store.fetchFromServer.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const { result, rerender } = await renderChatSessionState({
    session: { id: SESSION_A } as ProjectSession,
    store,
  });
  rerender({ session: { id: SESSION_A } as ProjectSession });
  expect(store.fetchFromServer).toHaveBeenCalledTimes(1);
  await act(async () => {
    rerender({ session: { id: SESSION_B } as ProjectSession });
  });
  await act(async () => {
    finish({ ...store.getSessionSlot(SESSION_A), total: 99, hasMore: true });
  });
  expect(result.current.currentSessionId).toBe(SESSION_B);
  expect(result.current.totalMessages).toBe(0);
  expect(result.current.hasMoreMessages).toBe(false);
});

it('uses a matching timestamp and snippet without fetching a complete long transcript', async () => {
  const timestamp = '2026-01-01T00:00:00.000Z';
  const store = createStore(new Map([[SESSION_A, [buildMessage(1, timestamp)]]]));
  store.fetchFromServer.mockResolvedValueOnce({ ...store.getSessionSlot(SESSION_A), hasMore: true });
  const session = { id: SESSION_A, __searchTargetSnippet: 'message 1', __searchTargetTimestamp: timestamp } as unknown as ProjectSession;
  const { result } = await renderChatSessionState({ session, store });
  await act(async () => {});
  expect(store.fetchFromServer).toHaveBeenCalledTimes(1);
  expect(result.current.hasMoreMessages).toBe(true);
});

it('cancels the full lookup for an older hit when leaving the session', async () => {
  const store = createStore(new Map([[SESSION_A, [buildMessage(1, '2026-01-01T00:00:00Z')]]]));
  let finish!: (slot: ReturnType<typeof store.getSessionSlot>) => void;
  store.fetchFromServer.mockResolvedValueOnce({ ...store.getSessionSlot(SESSION_A), hasMore: true })
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const session = { id: SESSION_A, __searchTargetSnippet: 'message 1', __searchTargetTimestamp: '2025-01-01T00:00:00Z' } as unknown as ProjectSession;
  const { result, rerender } = await renderChatSessionState({ session, store });
  await act(async () => {});
  expect(store.fetchFromServer).toHaveBeenCalledTimes(2);
  const [, request] = store.fetchFromServer.mock.calls[1] as unknown as [string, { signal: AbortSignal; limit: number | null }];
  expect(request.limit).toBeNull();
  await act(async () => rerender({ session: { id: SESSION_B } as ProjectSession }));
  expect(request.signal.aborted).toBe(true);
  await act(async () => finish({ ...store.getSessionSlot(SESSION_A), total: 999 }));
  expect(result.current.totalMessages).toBe(0);
});

it('subscribes once per socket and session even while the history read is blocked', async () => {
  const { useChatSessionState } = await import('@/modules/chat/hooks/useChatSessionState');
  const store = createStore(new Map());
  store.fetchFromServer.mockImplementationOnce(() => new Promise(() => {}));
  const sendMessage = vi.fn();
  const socket = {} as WebSocket;
  const lastSeqRef = { current: new Map([[SESSION_A, { seq: 14, runId: 'live-run-1' }]]) };
  const statusCheckSentAtRef = { current: new Map() };
  const resetStreamingState = vi.fn();
  const hook = renderHook(({ ws }) => useChatSessionState({
    isActive: true, ws, selectedProject: { ...project }, selectedSession: { id: SESSION_A } as ProjectSession,
    sessionStore: store as never, sendMessage, lastSeqRef, statusCheckSentAtRef, resetStreamingState,
  }), { initialProps: { ws: socket } });
  hook.rerender({ ws: socket });
  expect(sendMessage).toHaveBeenCalledTimes(1);
  hook.rerender({ ws: {} as WebSocket });
  expect(sendMessage).toHaveBeenCalledTimes(2);
  expect(sendMessage).toHaveBeenLastCalledWith({
    type: 'chat.subscribe', sessions: [{ sessionId: SESSION_A, lastSeq: 14, runId: 'live-run-1' }],
  });
});
