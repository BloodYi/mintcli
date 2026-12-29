import assert from 'node:assert/strict';

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, it, vi } from 'vitest';

import QuotaAutoContinueBanner from '@/modules/chat/composer/QuotaAutoContinueBanner';
import QuotaAutoContinueControl from '@/modules/chat/composer/QuotaAutoContinueControl';
import { useQuotaAutoContinue } from '@/modules/chat/hooks/useQuotaAutoContinue';
import UsageLimitRecoveryBar from '@/modules/chat/transcript/UsageLimitRecoveryBar';
import { detectUsageLimitError } from '@/modules/chat/utils/usageLimitRecovery';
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

vi.mock('@/shared/api', () => ({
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

function Harness({ sessionId = 'sess-1' }: { sessionId?: string }) {
  const controller = useQuotaAutoContinue(sessionId, 'antigravity:acc-1');
  return (
    <div>
      <QuotaAutoContinueBanner controller={controller} />
      <QuotaAutoContinueControl
        sessionId={sessionId}
        activeConnectionId="antigravity:acc-1"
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
    const toggleBtn = await screen.findByRole('button', { name: '开启自动进行' });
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
      assert.ok(screen.getByRole('button', { name: '开启自动进行' }));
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
    await screen.findByRole('button', { name: '开启自动进行' });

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
