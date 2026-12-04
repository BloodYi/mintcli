import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { NormalizedMessage, Project, ProjectSession } from '@/shared/types';

/**
 * Opening a session pins the transcript to its newest message while the rows
 * finish rendering. On phones the transcript re-renders in bursts ~100ms
 * apart, and the old anchor stopped after three stable frames, so the second
 * burst left the newest message below the fold. Frames are driven by hand
 * here so the burst timing is exact.
 */

vi.mock('@/shared/api', () => ({
  api: {
    providers: {
      sessionTokenUsage: () => Promise.resolve({ ok: false, json: async () => ({}) }),
    },
  },
}));

const SESSION_ID = 'session-a';

const project: Project = {
  projectId: 'project-1',
  path: '/repo',
  fullPath: '/repo',
  displayName: 'Repo',
  isStarred: false,
};

const buildMessage = (index: number): NormalizedMessage => ({
  id: `m-${index}`,
  kind: 'text',
  role: index % 2 === 0 ? 'user' : 'assistant',
  provider: 'claude',
  sessionId: SESSION_ID,
  content: `message ${index}`,
  timestamp: `2026-01-01T00:00:0${index}.000Z`,
} as NormalizedMessage);

/** jsdom has no layout; the transcript height is set by hand to mimic render bursts. */
function createContainer(clientHeight: number) {
  const element = document.createElement('div');
  const writes: number[] = [];
  let scrollHeight = clientHeight;
  let scrollTop = 0;
  Object.defineProperty(element, 'scrollHeight', { get: () => scrollHeight });
  Object.defineProperty(element, 'clientHeight', { get: () => clientHeight });
  Object.defineProperty(element, 'scrollTop', {
    get: () => scrollTop,
    set: (next: number) => {
      scrollTop = next;
      writes.push(next);
    },
  });
  return {
    element: element as HTMLDivElement,
    writes,
    setHeight: (next: number) => { scrollHeight = next; },
  };
}

function createStore(transcript: { messages: NormalizedMessage[]; bySession?: Map<string, NormalizedMessage[]> }) {
  const slot = { fetchedAt: 1, status: 'idle' as const, total: 1, hasMore: false, offset: 1 };
  return {
    fetchFromServer: vi.fn(async () => slot),
    fetchMore: vi.fn(async () => ({ slot, prependedCount: 0 })),
    appendRealtime: vi.fn(),
    refreshLatestFromServer: vi.fn(async () => ({ slot, applied: true, changed: false, deferred: false })),
    setActiveSession: vi.fn(),
    isStale: vi.fn(() => false),
    updateStreaming: vi.fn(),
    finalizeStreaming: vi.fn(),
    getMessages: vi.fn((sessionId: string) => transcript.bySession?.get(sessionId) ?? transcript.messages),
    getSessionSlot: vi.fn(() => slot),
  };
}

let frameQueue = new Map<number, FrameRequestCallback>();
let nextFrameId = 1;
let frameClock = 0;

/** Runs queued animation frames until `untilMs`, one frame every 16ms. */
function runFrames(untilMs: number, onFrame?: (now: number) => void) {
  while (frameClock < untilMs) {
    frameClock += 16;
    onFrame?.(frameClock);
    const callbacks = [...frameQueue.values()];
    frameQueue = new Map();
    callbacks.forEach((callback) => callback(frameClock));
  }
}

async function openSession(container: ReturnType<typeof createContainer>) {
  const { useChatSessionState } = await import('@/modules/chat/hooks/useChatSessionState');
  const transcript = { messages: [buildMessage(0)] };
  const store = createStore(transcript);
  const hook = renderHook(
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
        sessionStore: store as never,
      }),
    { initialProps: { session: { id: SESSION_ID } as ProjectSession } },
  );
  (hook.result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;
  // A second row arriving re-runs the initial-scroll effect now that the container exists.
  transcript.messages = [...transcript.messages, buildMessage(1)];
  act(() => {
    hook.rerender({ session: { id: SESSION_ID } as ProjectSession });
  });
  // Let the session load settle so the effect sees isLoadingSessionMessages === false.
  await act(async () => {});
  expect(hook.result.current.isLoadingSessionMessages).toBe(false);
  expect(frameQueue.size).toBeGreaterThan(0);
  return hook;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  frameQueue = new Map();
  nextFrameId = 1;
  frameClock = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    const id = nextFrameId++;
    frameQueue.set(id, callback);
    return id;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    frameQueue.delete(id);
  });
  localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.resetModules();
});

describe('initial scroll to the newest message', () => {
  it('follows a render burst that lands after a short stable pause', async () => {
    const container = createContainer(680);
    container.setHeight(3000);
    await openSession(container);

    // Stable for ~5 frames (the old loop gave up after 3), then the next burst grows the transcript.
    runFrames(200, (now) => {
      if (now >= 100) container.setHeight(5000);
    });

    expect(container.writes).toContain(5000);
  });

  it('lets go once the height has settled', async () => {
    const container = createContainer(680);
    container.setHeight(3000);
    await openSession(container);
    runFrames(1000);
    expect(frameQueue.size).toBe(0);

    container.writes.length = 0;
    container.setHeight(4000);
    runFrames(1200);
    expect(container.writes).toEqual([]);
  });

  it('stops pinning as soon as the reader scrolls', async () => {
    const container = createContainer(680);
    container.setHeight(3000);
    await openSession(container);
    runFrames(48);

    container.element.dispatchEvent(new Event('touchstart'));
    container.writes.length = 0;
    container.setHeight(5000);
    runFrames(300);

    expect(container.writes).toEqual([]);
  });

  it('still anchors a session whose rows arrive after it was selected', async () => {
    const { useChatSessionState } = await import('@/modules/chat/hooks/useChatSessionState');
    const bySession = new Map<string, NormalizedMessage[]>([[SESSION_ID, [buildMessage(0), buildMessage(1)]]]);
    const store = createStore({ messages: [], bySession });
    const hook = renderHook(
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
          sessionStore: store as never,
        }),
      { initialProps: { session: { id: SESSION_ID } as ProjectSession } },
    );
    const container = createContainer(680);
    container.setHeight(3000);
    (hook.result.current.scrollContainerRef as { current: HTMLDivElement | null }).current = container.element;
    await act(async () => {});
    runFrames(1000);

    // Switch to a session whose rows are not in the store yet: the first
    // commit renders an empty transcript before any load has started.
    const OTHER = 'session-b';
    act(() => {
      hook.rerender({ session: { id: OTHER } as ProjectSession });
    });
    await act(async () => {});
    expect(hook.result.current.chatMessages).toHaveLength(0);

    // The rows land; the transcript must open at its newest message.
    bySession.set(OTHER, [buildMessage(0), buildMessage(1), buildMessage(2)]);
    container.writes.length = 0;
    container.setHeight(6000);
    act(() => {
      hook.rerender({ session: { id: OTHER } as ProjectSession });
    });
    await act(async () => {});
    runFrames(1300, (now) => {
      if (now >= 1150) container.setHeight(7000);
    });

    expect(container.writes).toContain(7000);
  });
});
