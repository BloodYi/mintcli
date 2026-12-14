import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, test, vi } from 'vitest';

/**
 * The running-sessions poll is what a refreshed page or a second tab learns a
 * session's background work from. Its task entries must reach the activity
 * map whole — including the `nested` flag that tells a task the session's own
 * turn launched from one its agents launched for themselves — or the pill
 * counts an agent's backgrounded command as a second task of the session's.
 */

const runningSessions = vi.fn();

vi.mock('@/shared/api', () => ({
  api: { runningSessions: () => runningSessions() },
}));

beforeEach(() => {
  vi.resetModules();
  runningSessions.mockReset();
});

test('the poll carries each task through whole, nested flag included', async () => {
  runningSessions.mockResolvedValue({
    ok: true,
    json: async () => ({
      data: {
        sessions: [{
          sessionId: 'held-session',
          provider: 'claude',
          startedAt: 1_700_000_000_000,
          lastSeq: 0,
          background: true,
          canInterrupt: false,
          tasks: [
            { taskId: 'w1', toolUseId: 'toolu_wf', taskType: 'local_workflow', description: 'one agent that waits', workflowName: 'probe', startedAt: 1_700_000_000_000 },
            { taskId: 'b1', toolUseId: 'toolu_inner', taskType: 'local_bash', description: 'Sleep for 60 seconds', startedAt: 1_700_000_001_000, nested: true },
          ],
        }],
      },
    }),
  });

  const { SessionProtectionProvider, useProcessingSessions } = await import('@/shared/context/SessionProtectionContext');
  const wrapper = ({ children }: { children: React.ReactNode }) =>
    React.createElement(SessionProtectionProvider, null, children);
  const { result } = renderHook(() => useProcessingSessions(), { wrapper });

  await waitFor(() => assert.ok(result.current.get('held-session')));
  const activity = result.current.get('held-session');
  assert.equal(activity?.background, true);
  assert.deepEqual(activity?.tasks?.map((task) => [task.taskId, task.nested ?? false]), [['w1', false], ['b1', true]]);
});

test('one task entry in a shape the client does not read hides only itself', async () => {
  // A newer server may list a task kind this client never learned; the
  // session's other work must still show.
  runningSessions.mockResolvedValue({
    ok: true,
    json: async () => ({
      data: {
        sessions: [{
          sessionId: 'held-session',
          provider: 'claude',
          startedAt: 1_700_000_000_000,
          lastSeq: 0,
          background: true,
          canInterrupt: false,
          tasks: [
            { taskId: 'w1', toolUseId: 'toolu_wf', taskType: 'local_workflow', description: 'one agent that waits', startedAt: 1_700_000_000_000 },
            { taskId: 'x1', toolUseId: 'toolu_x', taskType: 'remote_agent', description: 'Unreadable', startedAt: 'yesterday' },
          ],
        }],
      },
    }),
  });

  const { SessionProtectionProvider, useProcessingSessions } = await import('@/shared/context/SessionProtectionContext');
  const wrapper = ({ children }: { children: React.ReactNode }) =>
    React.createElement(SessionProtectionProvider, null, children);
  const { result } = renderHook(() => useProcessingSessions(), { wrapper });

  await waitFor(() => assert.ok(result.current.get('held-session')));
  assert.deepEqual(result.current.get('held-session')?.tasks?.map((task) => task.taskId), ['w1']);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function mountPoll(hidden = false) {
  const { SessionProtectionProvider, useProcessingSessions } = await import('@/shared/context/SessionProtectionContext');
  vi.useFakeTimers();
  const visibility = vi.spyOn(document, 'hidden', 'get').mockReturnValue(hidden);
  const wrapper = ({ children }: { children: React.ReactNode }) =>
    React.createElement(React.StrictMode, null, React.createElement(SessionProtectionProvider, null, children));
  const hook = renderHook(() => useProcessingSessions(), { wrapper });
  await advance(0);
  return {
    ...hook,
    setHidden(value: boolean) {
      visibility.mockReturnValue(value);
      document.dispatchEvent(new Event('visibilitychange'));
    },
  };
}

async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

test('StrictMode and slow JSON stay single-flight across hide and resume, dropping stale data', async () => {
  let finish!: (value: unknown) => void;
  const body = new Promise((resolve) => { finish = resolve; });
  runningSessions.mockResolvedValueOnce({ ok: true, json: () => body })
    .mockResolvedValue({ ok: true, json: async () => ({ data: { sessions: [{ sessionId: 'fresh' }] } }) });
  const hook = await mountPoll();
  await advance(16000);
  hook.setHidden(true);
  await advance(10000);
  hook.setHidden(false);
  await advance(6000);
  assert.equal(runningSessions.mock.calls.length, 1);
  finish({ data: { sessions: [{ sessionId: 'old' }] } });
  await advance(0);
  assert.deepEqual([...hook.result.current.keys()], ['fresh']);
  assert.equal(runningSessions.mock.calls.length, 2);
  await advance(4999);
  assert.equal(runningSessions.mock.calls.length, 2);
  await advance(1);
  assert.equal(runningSessions.mock.calls.length, 3);
  hook.setHidden(true);
  await advance(15000);
  assert.equal(runningSessions.mock.calls.length, 3);
});

test('hidden mount waits for visibility, retries errors and ignores a late response after unmount', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  let finish!: (value: unknown) => void;
  const response = new Promise((resolve) => { finish = resolve; });
  runningSessions.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ ok: false })
    .mockReturnValueOnce(response);
  const hook = await mountPoll(true);
  await advance(10000);
  assert.equal(runningSessions.mock.calls.length, 0);
  hook.setHidden(false);
  await advance(0);
  assert.equal(runningSessions.mock.calls.length, 1);
  await advance(10000);
  assert.equal(runningSessions.mock.calls.length, 3);
  hook.unmount();
  const json = vi.fn();
  finish({ ok: true, json });
  await advance(0);
  hook.setHidden(false);
  await advance(10000);
  assert.equal(json.mock.calls.length, 0);
  assert.equal(runningSessions.mock.calls.length, 3);
});

test('malformed poll results preserve running sessions until a valid empty list arrives', async () => {
  let payload: unknown = { data: { sessions: [{ sessionId: 'running' }] } };
  runningSessions.mockResolvedValue({ ok: true, json: async () => payload });
  const hook = await mountPoll();
  assert.ok(hook.result.current.has('running'));

  for (const invalid of [{ data: {} }, { data: { sessions: {} } }, { data: { sessions: null } }, null]) {
    payload = invalid;
    await advance(5000);
    assert.ok(hook.result.current.has('running'));
  }

  payload = { data: { sessions: [] } };
  await advance(5000);
  assert.equal(hook.result.current.size, 0);
});
