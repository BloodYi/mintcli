import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { useHostResources } from '@/shared/hooks/useHostResources';

const request = vi.hoisted(() => vi.fn());
vi.mock('@/shared/api', () => ({ api: { system: { hostResources: request } } }));

const response = () => Response.json({ data: { hostname: 'test', topProcesses: [{ pid: 12 }] } });
beforeEach(() => {
  request.mockReset().mockImplementation(async () => response());
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('shares a summary, requests the processes only when opened and drops them when the panel closes', async () => {
  const sidebar = renderHook(() => useHostResources());
  const button = renderHook((open: boolean) => useHostResources({ includeProcesses: open }), { initialProps: false });
  await waitFor(() => expect(sidebar.result.current.snapshot?.hostname).toBe('test'));
  expect(request.mock.calls.map(call => call[1])).toEqual([true]);
  expect(sidebar.result.current.snapshot?.topProcesses).toEqual([]);
  button.rerender(true);
  await waitFor(() => expect(button.result.current.snapshot?.topProcesses).toHaveLength(1));
  expect(request.mock.calls.map(call => call[1])).toEqual([true, false]);
  button.rerender(false);
  expect(sidebar.result.current.snapshot?.topProcesses).toEqual([]);
  button.unmount();
  sidebar.unmount();
  const next = renderHook(() => useHostResources());
  expect(next.result.current.snapshot).toBeNull();
  await waitFor(() => expect(next.result.current.snapshot?.hostname).toBe('test'));
});

it('does no work while hidden, resumes immediately and cancels polling on teardown', async () => {
  vi.useFakeTimers();
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  const hook = renderHook(() => useHostResources());
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(request).not.toHaveBeenCalled();
  hidden.mockReturnValue(false);
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  expect(request).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
  expect(request).toHaveBeenCalledTimes(2);
  hook.unmount();
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(request).toHaveBeenCalledTimes(2);
});

it('a slower summary cannot erase the detailed response on opening', async () => {
  let finish = (_value: Response) => {};
  request.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
  const hook = renderHook((open: boolean) => useHostResources({ includeProcesses: open }), { initialProps: false });
  hook.rerender(true);
  expect(request.mock.calls[0][0].signal.aborted).toBe(true);
  await waitFor(() => expect(hook.result.current.snapshot?.topProcesses).toHaveLength(1));
  await act(async () => { finish(response()); });
  expect(hook.result.current.snapshot?.topProcesses).toHaveLength(1);
});
