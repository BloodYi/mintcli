import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { useChatSessionState } from '@/modules/chat/hooks/useChatSessionState';
import { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import { api } from '@/shared/api';
import { CHAT_TRANSPORT_RESUMED } from '@/shared/constants';
import type { Project, ProjectSession } from '@/shared/types';

vi.mock('@/shared/api', () => ({
  api: {
    providers: {
      sessionMessages: vi.fn(),
      sessionTokenUsage: async () => ({ ok: false }),
    },
  },
}));

const history = vi.mocked(api.providers.sessionMessages);
const project = { projectId: 'project' } as Project;
const page = (count: number) => Response.json({
  data: {
    messages: Array.from({ length: count }, (_, index) => ({
      id: String(index), kind: 'text', role: 'assistant', provider: 'claude',
      timestamp: new Date(index * 1000).toISOString(), content: 'reply ' + index,
    })),
    total: 130,
    hasMore: true,
  },
});

function openSession() {
  const resetStreamingState = vi.fn();
  return renderHook(({ id, update }) => useChatSessionState({
    isActive: true,
    selectedProject: project,
    selectedSession: { id } as ProjectSession,
    sessionStore: useSessionStore(),
    externalMessageUpdate: update,
    ws: null,
    sendMessage: vi.fn(),
    resetStreamingState,
    statusCheckSentAtRef: { current: new Map() },
    lastSeqRef: { current: new Map() },
  }), { initialProps: { id: 'a', update: 7 } });
}

afterEach(() => {
  history.mockReset();
  vi.restoreAllMocks();
});

it('opens a completed conversation in one batch and consumes each sidebar update once', async () => {
  history.mockImplementation(async () => page(100));
  const { result, rerender } = openSession();
  await act(async () => {});
  expect(history).toHaveBeenCalledTimes(1);
  expect(history.mock.calls[0][1]).toEqual({ limit: 100, offset: 0 });
  expect(result.current.visibleMessages).toHaveLength(100);
  await act(async () => rerender({ id: 'a', update: 8 }));
  await act(async () => rerender({ id: 'b', update: 8 }));
  expect(history.mock.calls.map(([id]) => id)).toEqual(['a', 'a', 'b']);
});

it('falls back to a small page, then lets the reader retry after both reads fail', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  history.mockResolvedValueOnce(new Response(null, { status: 502 }))
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(page(100));
  const { result } = openSession();
  await act(async () => {});
  expect(history.mock.calls.map(([, options]) => options?.limit)).toEqual([100, 20]);
  expect(result.current.sessionLoadFailed).toBe(true);
  expect(result.current.isLoadingSessionMessages).toBe(false);
  await act(async () => result.current.retrySessionMessages());
  expect(result.current.sessionLoadFailed).toBe(false);
  expect(result.current.visibleMessages).toHaveLength(100);
});

it('does not retry a failed page after switching conversations', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  let finish!: (response: Response) => void;
  history.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(page(20));
  const { result, rerender } = openSession();
  await act(async () => {});
  await act(async () => rerender({ id: 'b', update: 7 }));
  await act(async () => finish(new Response(null, { status: 503 })));
  expect(history).toHaveBeenCalledTimes(2);
  expect(result.current.visibleMessages).toHaveLength(20);
  expect(result.current.sessionLoadFailed).toBe(false);
});

it('cancels the abandoned read so a quick return does not wait for its timeout', async () => {
  history.mockImplementationOnce((_id, _page, options) => new Promise<Response>((_, reject) => {
    options?.signal?.addEventListener('abort', () => reject(new Error('cancelled')));
  })).mockImplementation(async () => page(100));
  const { result, rerender } = openSession();
  await act(async () => {});
  await act(async () => rerender({ id: 'b', update: 7 }));
  await act(async () => rerender({ id: 'a', update: 7 }));
  expect(history.mock.calls[0][2]?.signal?.aborted).toBe(true);
  expect(history.mock.calls.map(([id]) => id)).toEqual(['a', 'b', 'a']);
  expect(result.current.visibleMessages).toHaveLength(100);
  expect(result.current.isLoadingSessionMessages).toBe(false);
});

it('recovers from a malformed opening response without treating it as an empty chat', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  history.mockResolvedValueOnce(Response.json({ data: {} })).mockResolvedValueOnce(page(20));
  const { result } = openSession();
  await act(async () => {});
  expect(history).toHaveBeenCalledTimes(2);
  expect(result.current.sessionLoadFailed).toBe(false);
  expect(result.current.visibleMessages).toHaveLength(20);
  expect(result.current.hasMoreMessages).toBe(true);
});

it('restarts a frozen body read on resume and ignores its late response', async () => {
  let finish!: (value: unknown) => void;
  history.mockResolvedValueOnce({
    ok: true, json: () => new Promise(resolve => { finish = resolve; }),
  } as Response).mockResolvedValueOnce(page(100));
  const { result } = openSession();
  await act(async () => {});
  await act(async () => { window.dispatchEvent(new Event(CHAT_TRANSPORT_RESUMED)); });
  expect(history.mock.calls[0][2]?.signal?.aborted).toBe(true);
  expect(result.current.visibleMessages).toHaveLength(100);
  await act(async () => finish(await page(1).json()));
  expect(result.current.visibleMessages).toHaveLength(100);
  expect(history).toHaveBeenCalledTimes(2);
});

it('recovers a failed opening read when connectivity returns', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  history.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(page(100));
  const { result } = openSession();
  await act(async () => {});
  expect(result.current.sessionLoadFailed).toBe(true);
  await act(async () => { window.dispatchEvent(new Event(CHAT_TRANSPORT_RESUMED)); });
  expect(result.current.visibleMessages).toHaveLength(100);
  expect(result.current.sessionLoadFailed).toBe(false);
});

it('reuses a fresh session and cancels the intervening read even with equal row counts', async () => {
  history.mockResolvedValueOnce(page(100)).mockImplementationOnce((_id, _page, options) =>
    new Promise<Response>((_, reject) => {
      options?.signal?.addEventListener('abort', () => reject(new Error('cancelled')));
    }));
  const { result, rerender } = openSession();
  await act(async () => {});
  await act(async () => rerender({ id: 'b', update: 7 }));
  await act(async () => rerender({ id: 'a', update: 7 }));
  expect(history.mock.calls.map(([id]) => id)).toEqual(['a', 'b']);
  expect(history.mock.calls[1][2]?.signal?.aborted).toBe(true);
  expect(result.current.visibleMessages).toHaveLength(100);
  expect(result.current.totalMessages).toBe(130);
  expect(result.current.hasMoreMessages).toBe(true);
  expect(result.current.isLoadingSessionMessages).toBe(false);
});

it('refreshes only the tail of a stale conversation without blocking cached messages', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100000);
  let finish!: (response: Response) => void;
  history.mockResolvedValueOnce(page(100)).mockResolvedValueOnce(page(100))
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const { result, rerender } = openSession();
  await act(async () => {});
  await act(async () => rerender({ id: 'b', update: 7 }));
  clock.mockReturnValue(140000);
  await act(async () => rerender({ id: 'a', update: 7 }));
  expect(history.mock.calls.map(([, options]) => options?.limit)).toEqual([100, 100, 20]);
  expect(result.current.isLoadingSessionMessages).toBe(false);
  expect(result.current.visibleMessages).toHaveLength(100);
  await act(async () => finish(Response.json({ data: { messages: [], total: 0, hasMore: false } })));
  expect(result.current.visibleMessages).toHaveLength(0);
});

it('releases a stalled first batch for a small retry without waiting for the normal timeout', async () => {
  vi.useFakeTimers();
  try {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    history.mockImplementationOnce(() => new Promise<Response>(() => {})).mockResolvedValueOnce(page(20));
    const { result, unmount } = openSession();
    await act(async () => {});
    await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
    expect(history.mock.calls[0][2]?.signal?.aborted).toBe(true);
    expect(history.mock.calls.map(([, options]) => options?.limit)).toEqual([100, 20]);
    expect(result.current.visibleMessages).toHaveLength(20);
    expect(result.current.isLoadingSessionMessages).toBe(false);
    unmount();
  } finally {
    vi.useRealTimers();
  }
});
