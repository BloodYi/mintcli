import assert from 'node:assert/strict';

import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, it, vi } from 'vitest';

import QuotaAutoContinueBanner from '@/modules/chat/composer/QuotaAutoContinueBanner';
import QuotaAutoContinueControl from '@/modules/chat/composer/QuotaAutoContinueControl';
import { useQuotaAutoContinue } from '@/modules/chat/hooks/useQuotaAutoContinue';
import UsageLimitRecoveryBar from '@/modules/chat/transcript/UsageLimitRecoveryBar';
import { detectUsageLimitError } from '@/modules/chat/utils/usageLimitRecovery';
import type * as SharedApi from '@/shared/api';
import type { QuotaAutoContinueSnapshotSummary, QuotaAutoContinueState } from '@/shared/types';

const wsListeners = new Set<(frame: unknown) => void>();

vi.mock('@/shared/context/WebSocketContext', () => ({
  useWebSocket: () => ({
    subscribe: (listener: (frame: unknown) => void) => {
      wsListeners.add(listener);
      return () => {
        wsListeners.delete(listener);
      };
    },
  }),
}));

const apiMocks = vi.hoisted(() => ({
  getQuotaAutoContinue: vi.fn(),
  updateQuotaAutoContinue: vi.fn(),
  usageLimitRecoveryState: vi.fn(),
  usageLimitRecoveryAction: vi.fn(),
  cancel: vi.fn(),
}));

vi.mock('@/shared/api', async (importOriginal) => ({
  readApiJson: (await importOriginal<typeof SharedApi>()).readApiJson,
  api: {
    scheduledMessages: apiMocks,
  },
}));

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeState(overrides: Partial<QuotaAutoContinueState> = {}): QuotaAutoContinueState {
  return {
    sessionId: 'sess-1',
    userId: 1,
    provider: 'antigravity',
    connectionId: 'antigravity:acc-1',
    enabled: true,
    status: 'armed',
    blockingWindow: null,
    nextResumeAt: null,
    resumeCount: 0,
    consecutiveNormalContinues: 0,
    consecutiveCheckRetries: 0,
    customPrompt: null,
    lastQuota: null,
    lastNote: '已开启自动进行 · 锁定当前账号',
    lastError: null,
    createdAt: '2026-12-29T10:00:00.000Z',
    updatedAt: '2026-12-29T10:00:00.000Z',
    ...overrides,
  };
}

function Harness({ sessionId = 'sess-1', draftKey }: { sessionId?: string | null; draftKey?: string }) {
  const controller = useQuotaAutoContinue(sessionId, 'antigravity:acc-1', draftKey);
  return (
    <div>
      <QuotaAutoContinueBanner controller={controller} />
      <QuotaAutoContinueControl
        sessionId={sessionId}
        isLoading={false}
        controller={controller}
      />
    </div>
  );
}

afterEach(() => {
  cleanup();
  wsListeners.clear();
  vi.clearAllMocks();
});

describe('QuotaAutoContinue frontend flow', () => {
  it('lets a new chat opt in and out locally, without creating a session or leaking into another draft', () => {
    const view = render(<Harness sessionId={null} draftKey="project-a" />);
    const toggle = screen.getByRole('button', { name: /开启自动模式/ });
    assert.equal(toggle.textContent, '自动模式');
    assert.equal(toggle.getAttribute('aria-pressed'), 'false');
    fireEvent.click(toggle);
    assert.equal(toggle.getAttribute('aria-pressed'), 'true');
    assert.match(toggle.title, /首条消息/);
    fireEvent.click(toggle);
    assert.equal(toggle.getAttribute('aria-pressed'), 'false');
    fireEvent.click(toggle);
    view.rerender(<Harness sessionId={null} draftKey="project-b" />);
    assert.equal(toggle.getAttribute('aria-pressed'), 'false');
    view.rerender(<Harness sessionId={null} draftKey="project-a" />);
    assert.equal(toggle.getAttribute('aria-pressed'), 'false');
    assert.equal(apiMocks.getQuotaAutoContinue.mock.calls.length, 0);
    assert.equal(apiMocks.updateQuotaAutoContinue.mock.calls.length, 0);
  });

  it('shows a failed enable even when no session state has been saved yet', async () => {
    apiMocks.getQuotaAutoContinue.mockResolvedValueOnce(jsonResponse({ data: { state: null } }));
    apiMocks.updateQuotaAutoContinue.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { message: '未能绑定当前账号' } }), { status: 409 }),
    );
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: /开启自动模式/ }));
    assert.match((await screen.findByRole('alert')).textContent ?? '', /未能绑定当前账号/);
    assert.equal(screen.getByRole('button', { name: /开启自动模式/ }).hasAttribute('disabled'), false);
  });

  it('keeps the WebSocket result and unlocks both controls when HTTP finishes later', async () => {
    apiMocks.getQuotaAutoContinue.mockImplementation(async () => jsonResponse({ data: { state: null } }));
    let finishEnable!: (response: Response) => void;
    apiMocks.updateQuotaAutoContinue.mockReturnValueOnce(new Promise<Response>(resolve => { finishEnable = resolve; }));
    const { result } = renderHook(() => useQuotaAutoContinue('sess-1'));
    await act(async () => {});

    let enable!: Promise<void>;
    act(() => { enable = result.current.enable(); });
    const notify = (state: QuotaAutoContinueState) => act(() => {
      for (const listener of wsListeners) listener({ kind: 'quota_auto_continue_updated', sessionId: 'sess-1', state });
    });
    const waiting = makeState({ status: 'waiting_reset' });
    notify(waiting);
    assert.equal(result.current.busy, true);
    await act(async () => {
      finishEnable(jsonResponse({ data: { state: makeState() } }));
      await enable;
    });
    assert.equal(result.current.state?.status, 'waiting_reset');
    assert.equal(result.current.busy, false);

    let finishRefresh!: (response: Response) => void;
    apiMocks.getQuotaAutoContinue.mockReturnValueOnce(new Promise<Response>(resolve => { finishRefresh = resolve; }));
    let refresh!: Promise<void>;
    act(() => { refresh = result.current.refreshQuota(); });
    notify(makeState({ enabled: false, status: 'disabled' }));
    assert.equal(result.current.refreshingQuota, true);
    await act(async () => {
      finishRefresh(jsonResponse({ data: { state: waiting } }));
      await refresh;
    });
    assert.equal(result.current.state?.status, 'disabled');
    assert.equal(result.current.refreshingQuota, false);
  });

  it('keeps Stop available during a manual quota check and drops quota for the previous account', async () => {
    const lastQuota = { checkedAt: null, fiveHour: null, weekly: null, exhausted: true, blockingWindow: null, nextResetAt: null };
    const waiting = makeState({ status: 'waiting_reset', lastQuota });
    apiMocks.getQuotaAutoContinue.mockResolvedValueOnce(jsonResponse({ data: { state: waiting } }));
    let finishCheck!: (response: Response) => void;
    const disabled = makeState({ enabled: false, status: 'disabled', connectionId: 'antigravity:acc-2' });
    apiMocks.updateQuotaAutoContinue
      .mockReturnValueOnce(new Promise<Response>(resolve => { finishCheck = resolve; }))
      .mockResolvedValueOnce(jsonResponse({ data: { state: disabled } }));
    const { result } = renderHook(() => useQuotaAutoContinue('sess-1'));
    await waitFor(() => assert.equal(result.current.quota?.exhausted, true));
    let check!: Promise<void>;
    act(() => { check = result.current.checkNow(); });
    assert.equal(result.current.busy, true);
    act(() => {
      for (const listener of wsListeners) listener({
        kind: 'quota_auto_continue_updated',
        sessionId: 'sess-1',
        state: makeState({ status: 'resuming', connectionId: 'antigravity:acc-2' }),
      });
    });
    assert.equal(result.current.quota, null);
    assert.equal(result.current.busy, false);
    await act(async () => result.current.disable());
    await act(async () => {
      finishCheck(jsonResponse({ data: { state: waiting } }));
      await check;
    });
    assert.deepEqual(result.current.state, disabled);
    assert.equal(result.current.quota, null);
  });

  it('ignores a stale reconnect snapshot fetched while disabling without a socket broadcast', async () => {
    let finishRead!: (response: Response) => void;
    let finishAction!: (response: Response) => void;
    apiMocks.getQuotaAutoContinue.mockResolvedValueOnce(jsonResponse({ data: { state: makeState() } }))
      .mockReturnValueOnce(new Promise<Response>(resolve => { finishRead = resolve; }));
    apiMocks.updateQuotaAutoContinue.mockReturnValueOnce(new Promise<Response>(resolve => { finishAction = resolve; }));
    const { result } = renderHook(() => useQuotaAutoContinue('sess-1'));
    await waitFor(() => assert.equal(result.current.state?.enabled, true));

    act(() => {
      void result.current.disable();
      for (const listener of wsListeners) listener({ kind: 'websocket_reconnected' });
    });
    const disabled = makeState({ enabled: false, status: 'disabled' });
    await act(async () => finishAction(jsonResponse({ data: { state: disabled } })));
    await act(async () => finishRead(jsonResponse({ data: { state: makeState() } })));
    assert.deepEqual(result.current.state, disabled);
    assert.equal(result.current.busy, false);
  });

  it('drops the old session’s state and pending actions without unlocking a new action', async () => {
    apiMocks.getQuotaAutoContinue.mockResolvedValueOnce(jsonResponse({ data: { state: makeState() } }))
      .mockImplementation(() => new Promise<Response>(() => {}));
    let finishA!: (response: Response) => void;
    let finishB!: (response: Response) => void;
    apiMocks.updateQuotaAutoContinue
      .mockReturnValueOnce(new Promise<Response>(resolve => { finishA = resolve; }))
      .mockReturnValueOnce(new Promise<Response>(resolve => { finishB = resolve; }));
    const { result, rerender } = renderHook((id: string) => useQuotaAutoContinue(id), { initialProps: 'sess-1' });
    await waitFor(() => assert.equal(result.current.state?.sessionId, 'sess-1'));
    act(() => {
      void result.current.refreshQuota();
      void result.current.disable();
    });
    rerender('sess-2');
    assert.equal(result.current.state, null);
    assert.equal(result.current.busy, false);
    assert.equal(result.current.refreshingQuota, false);
    act(() => { void result.current.enable(); });
    await act(async () => finishA(jsonResponse({ data: { state: makeState() } })));
    assert.equal(result.current.state, null);
    assert.equal(result.current.busy, true);
    await act(async () => finishB(jsonResponse({ data: { state: makeState({ sessionId: 'sess-2' }) } })));
    assert.equal(result.current.busy, false);
    assert.deepEqual(result.current.state, makeState({ sessionId: 'sess-2' }));
  });

  it('enables on single click, opens portaled popover with quota details, and disables cleanly', async () => {
    const futureFiveHour = new Date(Date.now() + 45 * 60_000).toISOString();
    const quotaSummary: QuotaAutoContinueSnapshotSummary = {
      checkedAt: new Date().toISOString(),
      fiveHour: { kind: '5h', label: '5h', remainingPercent: 6, resetsAt: futureFiveHour, exhausted: false },
      weekly: { kind: 'weekly', label: '周额度', remainingPercent: 72, resetsAt: new Date(Date.now() + 3 * 86400_000).toISOString(), exhausted: false },
      exhausted: false,
      blockingWindow: null,
      nextResetAt: null,
    };

    apiMocks.getQuotaAutoContinue.mockResolvedValue(
      jsonResponse({ success: true, data: { state: null, quota: quotaSummary } }),
    );
    apiMocks.updateQuotaAutoContinue.mockImplementation(async (_sid: string, body: { action: string; waitForNextReset?: boolean }) => {
      if (body.action === 'enable' && body.waitForNextReset) {
        return jsonResponse({
          success: true,
          data: {
            state: makeState({
              status: 'waiting_reset',
              blockingWindow: '5h',
              nextResumeAt: futureFiveHour,
              lastQuota: quotaSummary,
            }),
          },
        });
      }
      if (body.action === 'enable') {
        return jsonResponse({ success: true, data: { state: makeState({ lastQuota: quotaSummary }) } });
      }
      return jsonResponse({ success: true, data: { state: makeState({ enabled: false, status: 'disabled' }) } });
    });

    render(<Harness />);
    const toggleBtn = await screen.findByRole('button', { name: /开启自动模式/ });
    fireEvent.click(toggleBtn);

    await waitFor(() => {
      assert.ok(screen.getByText('自动进行中'));
    });
    assert.equal(apiMocks.updateQuotaAutoContinue.mock.calls[0][1].action, 'enable');
    assert.equal(apiMocks.updateQuotaAutoContinue.mock.calls[0][1].connectionId, 'antigravity:acc-1');

    // Open popover when enabled
    fireEvent.click(screen.getByRole('button', { name: /自动进行中/ }));
    const dialog = await screen.findByRole('dialog', { name: '自动进行状态与设置' });
    assert.equal(dialog.parentElement, document.body);
    assert.ok(screen.getByText('剩余 6%'));
    assert.ok(screen.getByText('剩余 72%'));

    // Click "等本次 5h 重置后直接续跑"
    fireEvent.click(screen.getByRole('button', { name: /等本次 5h 重置后直接续跑/ }));
    await waitFor(() => {
      assert.ok(screen.getByText(/等待5h 额度刷新/));
    });

    // Turn off auto-continue
    fireEvent.click(screen.getAllByRole('button', { name: /关闭自动进行/ })[0]);
    await waitFor(() => {
      assert.ok(screen.getByRole('button', { name: /开启自动模式/ }));
    });
  });

  it('reacts to real-time WebSocket quota_auto_continue_updated frames for weekly wait and completion', async () => {
    apiMocks.getQuotaAutoContinue.mockResolvedValue(
      jsonResponse({ success: true, data: { state: null, quota: null } }),
    );
    apiMocks.updateQuotaAutoContinue.mockResolvedValue(
      jsonResponse({ success: true, data: { state: null } }),
    );

    render(<Harness />);
    await screen.findByRole('button', { name: /开启自动模式/ });

    const weeklyReset = new Date(Date.now() + 26 * 3600_000).toISOString();
    act(() => {
      for (const fn of wsListeners) {
        fn({
          kind: 'quota_auto_continue_updated',
          sessionId: 'sess-1',
          state: makeState({
            status: 'waiting_reset',
            blockingWindow: 'weekly',
            nextResumeAt: weeklyReset,
            resumeCount: 2,
          }),
        });
      }
    });

    assert.ok(screen.getByText(/自动进行 · 等待周额度刷新/));
    assert.ok(screen.getByText('已续跑 2 次'));

    act(() => {
      for (const fn of wsListeners) {
        fn({
          kind: 'quota_auto_continue_updated',
          sessionId: 'sess-1',
          state: makeState({
            enabled: false,
            status: 'completed',
            resumeCount: 3,
            lastNote: '任务已完成（共跨周期自动续跑 3 次），自动进行已自动结束',
          }),
        });
      }
    });

    assert.ok(screen.getByText('自动进行已完成'));
    assert.ok(screen.getByText(/共跨周期自动续跑 3 次/));
  });

  it('integrates persistent auto-continue toggle inside UsageLimitRecoveryBar and detects extended error formats', async () => {
    const detected = detectUsageLimitError('5小时额度已用尽（0%，重置时间 2026-12-29T15:00:00Z）');
    assert.equal(detected.isUsageLimit, true);
    assert.equal(detected.resetAt?.toISOString(), '2026-12-29T15:00:00.000Z');
    assert.equal(detectUsageLimitError('Antigravity (agy) 当前账号基础配额已用尽').isUsageLimit, true);

    apiMocks.usageLimitRecoveryState.mockResolvedValue(
      jsonResponse({ success: true, data: { pendingResume: null, snooze: null, suggestedResetAt: null } }),
    );
    apiMocks.getQuotaAutoContinue.mockResolvedValue(
      jsonResponse({ success: true, data: { state: null, quota: null } }),
    );
    const futureReset = new Date(Date.now() + 60 * 60_000);
    apiMocks.updateQuotaAutoContinue.mockResolvedValue(
      jsonResponse({
        success: true,
        data: {
          state: makeState({
            status: 'waiting_reset',
            blockingWindow: '5h',
            nextResumeAt: futureReset.toISOString(),
          }),
        },
      }),
    );

    render(<UsageLimitRecoveryBar sessionId="sess-1" detectedResetAt={futureReset} />);
    const enableBtn = await screen.findByRole('button', { name: /开启自动进行（不换号·跨周期）/ });
    fireEvent.click(enableBtn);

    await waitFor(() => {
      assert.ok(screen.getByText(/已开启持续自动进行（不换号）/));
    });
  });
});
