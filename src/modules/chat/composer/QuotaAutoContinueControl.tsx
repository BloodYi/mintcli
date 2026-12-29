import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Clock, Loader2, Play, Power, RefreshCw, ShieldCheck, X } from 'lucide-react';

import { useComposerMenuAnchor } from '@/modules/chat/hooks/useComposerMenuAnchor';
import {
  useQuotaAutoContinue,
  type QuotaAutoContinueController,
} from '@/modules/chat/hooks/useQuotaAutoContinue';
import { formatCountdownUntil } from '@/modules/chat/utils/usageLimitRecovery';
import type { QuotaAutoContinueWindowSummary } from '@/shared/types';

type QuotaAutoContinueControlProps = {
  sessionId?: string | null;
  activeConnectionId?: string | null;
  isLoading?: boolean;
  /** Shared session controller lifted by ChatInterface so the button and banner never double-fetch. */
  controller?: QuotaAutoContinueController;
};

function formatCompactRemaining(targetMs: number, nowMs: number): string {
  const diff = targetMs - nowMs;
  if (diff <= 0) return '即将刷新';
  const totalMin = Math.ceil(diff / 60_000);
  if (totalMin < 60) return `${totalMin}m`;
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  if (hours < 24) return mins ? `${hours}h${mins}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours ? `${days}d${remHours}h` : `${days}d`;
}

function formatClock(iso: string | null): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const target = new Date(ts);
  const sameDay = target.toDateString() === new Date().toDateString();
  if (sameDay) {
    return target.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  return target.toLocaleString([], { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function QuotaWindowRow({ label, win, nowMs }: { label: string; win: QuotaAutoContinueWindowSummary | null; nowMs: number }) {
  if (!win) return null;
  const resetMs = win.resetsAt ? Date.parse(win.resetsAt) : Number.NaN;
  const hasFutureReset = Number.isFinite(resetMs) && resetMs > nowMs;
  const pct = win.remainingPercent;
  return (
    <div className="flex items-center justify-between gap-2 rounded-lg bg-muted/40 px-2.5 py-1.5 text-[11px]">
      <span className="font-medium text-foreground">{label}</span>
      <div className="flex items-center gap-2 text-right">
        {pct !== null && (
          <span
            className={`font-mono font-semibold tabular-nums ${
              pct <= 0
                ? 'text-red-600 dark:text-red-400'
                : pct <= 15
                  ? 'text-amber-600 dark:text-amber-400'
                  : 'text-emerald-600 dark:text-emerald-400'
            }`}
          >
            剩余 {pct}%
          </span>
        )}
        {hasFutureReset && (
          <span className="text-[10px] text-muted-foreground">
            {formatClock(win.resetsAt)} 重置（{formatCountdownUntil(resetMs, nowMs)}后）
          </span>
        )}
      </div>
    </div>
  );
}

/**
 * Used by ChatComposer to offer a one-click "自动进行" toggle that keeps the current account
 * without switching, pauses when 5h/weekly quota runs out, and resumes immediately on reset
 * across cycles until the task finishes or the user turns it off.
 */
export default function QuotaAutoContinueControl({
  sessionId,
  activeConnectionId,
  isLoading = false,
  controller,
}: QuotaAutoContinueControlProps) {
  // Fallback hook keeps the component self-contained when rendered directly in isolated tests.
  const fallbackController = useQuotaAutoContinue(controller ? null : (sessionId ?? null), activeConnectionId);
  const ctrl = controller ?? fallbackController;

  // Controls visibility of the portaled details/actions popover when inspecting or turning off auto-continue.
  const [open, setOpen] = useState(false);
  // Advances periodically while waiting or open so reset countdowns stay fresh without polling the server.
  const [nowMs, setNowMs] = useState(() => Date.now());

  const close = useCallback(() => setOpen(false), []);
  const { triggerRef, menuRef, anchor, updateAnchor } = useComposerMenuAnchor(open, close, 340);

  const state = ctrl.state;
  const quota = ctrl.quota;
  const isEnabled = Boolean(state?.enabled);
  const isWaiting = isEnabled && state?.status === 'waiting_reset';
  const isResuming = isEnabled && state?.status === 'resuming';

  useEffect(() => {
    if (!open && !isWaiting) return undefined;
    const timer = window.setInterval(() => setNowMs(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, [isWaiting, open]);

  if (!sessionId) return null;

  const nextResumeMs = state?.nextResumeAt ? Date.parse(state.nextResumeAt) : Number.NaN;
  const hasFutureResume = Number.isFinite(nextResumeMs) && nextResumeMs > nowMs;
  const blockingLabel = state?.blockingWindow === 'weekly'
    ? '周额'
    : state?.blockingWindow === 'cycle'
      ? '周期'
      : '5h';

  const fiveHourResetMs = quota?.fiveHour?.resetsAt ? Date.parse(quota.fiveHour.resetsAt) : Number.NaN;
  const canWaitForUpcomingFiveHourReset = isEnabled
    && state?.status === 'armed'
    && !isLoading
    && Number.isFinite(fiveHourResetMs)
    && fiveHourResetMs > nowMs;

  const handlePrimaryClick = () => {
    if (!isEnabled) {
      void ctrl.enable();
      return;
    }
    const next = !open;
    updateAnchor();
    if (next) {
      setNowMs(Date.now());
    }
    setOpen(next);
    if (next) {
      void ctrl.refreshQuota();
    }
  };

  let buttonClass =
    'border-border/70 bg-muted/40 text-muted-foreground hover:bg-muted hover:text-foreground';
  let labelText = '自动进行';
  let tooltip = '开启自动进行：不换号，5h/周额度耗尽后停下等待刷新并立刻续跑，直到任务完成或手动关闭';

  if (isResuming) {
    buttonClass = 'border-indigo-500/40 bg-indigo-500/15 text-indigo-700 dark:text-indigo-300';
    labelText = '恢复中…';
    tooltip = '正在检测额度并恢复任务';
  } else if (isWaiting) {
    buttonClass = 'border-amber-500/40 bg-amber-500/15 text-amber-700 hover:bg-amber-500/20 dark:text-amber-300';
    labelText = hasFutureResume
      ? `等${blockingLabel} ${formatCompactRemaining(nextResumeMs, nowMs)}`
      : `等${blockingLabel}刷新`;
    tooltip = state?.lastNote || '等待额度刷新后自动继续任务（点击查看详情或关闭）';
  } else if (isEnabled) {
    buttonClass = 'border-emerald-500/40 bg-emerald-500/15 text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300';
    labelText = '自动进行中';
    tooltip = state?.lastNote || '已开启自动进行：额度用尽后将自动等待刷新并继续任务（点击查看详情或关闭）';
  }

  return (
    <div className="relative inline-flex shrink-0 items-center">
      <button
        ref={triggerRef}
        type="button"
        disabled={ctrl.busy}
        aria-pressed={isEnabled}
        aria-expanded={isEnabled ? open : undefined}
        aria-label={isEnabled ? `${labelText}（点击管理自动进行）` : '开启自动进行'}
        title={tooltip}
        onClick={handlePrimaryClick}
        className={`inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border px-2 text-xs font-medium transition-colors disabled:opacity-50 ${buttonClass}`}
      >
        {ctrl.busy || isResuming ? (
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden />
        ) : isWaiting ? (
          <Clock className="h-3.5 w-3.5 shrink-0" aria-hidden />
        ) : (
          <RefreshCw className={`h-3.5 w-3.5 shrink-0 ${isEnabled ? 'text-emerald-600 dark:text-emerald-400' : ''}`} aria-hidden />
        )}
        <span className="whitespace-nowrap">{labelText}</span>
      </button>

      {open && isEnabled && anchor && typeof document !== 'undefined' && createPortal(
        <div
          ref={menuRef}
          role="dialog"
          aria-label="自动进行状态与设置"
          data-escape-layer
          style={{
            right: anchor.right,
            bottom: anchor.bottom,
            width: anchor.maxWidth,
            maxHeight: anchor.maxHeight,
          }}
          className="fixed z-[100] overflow-y-auto overscroll-contain rounded-xl border border-border bg-popover p-3 text-xs text-popover-foreground shadow-xl"
        >
          <div className="mb-2 flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 font-semibold text-foreground">
              <ShieldCheck className="h-4 w-4 text-emerald-500" aria-hidden />
              <span>跨额度自动进行</span>
              <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                isWaiting
                  ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                  : isResuming
                    ? 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-300'
                    : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
              }`}>
                {isWaiting ? `等待${blockingLabel}刷新` : isResuming ? '正在恢复' : '监控中'}
              </span>
            </div>
            <div className="flex items-center gap-1">
              <button
                type="button"
                disabled={ctrl.refreshingQuota}
                onClick={() => void ctrl.refreshQuota()}
                title="刷新当前账号额度"
                aria-label="刷新当前账号额度"
                className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${ctrl.refreshingQuota ? 'animate-spin' : ''}`} />
              </button>
              <button
                type="button"
                onClick={close}
                aria-label="关闭弹窗"
                className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          <p className="mb-2.5 text-[11px] leading-relaxed text-muted-foreground">
            锁定当前账号（不换号）：5h 或周额度耗尽后会自动停下，额度恢复后立刻继续任务；下个周期再耗尽会继续循环等待，直到任务完成或手动关闭。
          </p>

          {(quota?.fiveHour || quota?.weekly) && (
            <div className="mb-2.5 flex flex-col gap-1.5">
              <QuotaWindowRow label="5h 额度" win={quota.fiveHour} nowMs={nowMs} />
              <QuotaWindowRow label="周额度" win={quota.weekly} nowMs={nowMs} />
            </div>
          )}

          {isWaiting && state?.nextResumeAt && (
            <div className="mb-2.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-[11px] text-amber-800 dark:text-amber-200">
              预计 <span className="font-semibold">{formatClock(state.nextResumeAt)}</span>
              {hasFutureResume ? `（约 ${formatCountdownUntil(nextResumeMs, nowMs)}后）` : '（即将检测）'}
              自动检测并立刻恢复任务
            </div>
          )}

          <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
            <span>已跨周期自动续跑：{state?.resumeCount ?? 0} 次</span>
            {state?.connectionId && (
              <span className="max-w-[160px] truncate font-mono text-[10px]" title={state.connectionId}>
                锁定：{state.connectionId}
              </span>
            )}
          </div>

          {state?.lastNote && (
            <p className="mb-2.5 rounded-md bg-muted/50 px-2 py-1.5 text-[11px] text-foreground">
              {state.lastNote}
            </p>
          )}

          {ctrl.error && (
            <p className="mb-2 text-[11px] text-destructive">{ctrl.error}</p>
          )}

          <div className="flex flex-wrap items-center justify-end gap-1.5">
            {isWaiting && (
              <button
                type="button"
                disabled={ctrl.busy}
                onClick={() => void ctrl.checkNow()}
                className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2.5 py-1 text-[11px] font-medium text-foreground hover:bg-muted disabled:opacity-50"
              >
                <Play className="h-3 w-3" />
                立即检测并续跑
              </button>
            )}

            {canWaitForUpcomingFiveHourReset && (
              <button
                type="button"
                disabled={ctrl.busy}
                onClick={() => void ctrl.enable({ waitForNextReset: true })}
                className="inline-flex items-center gap-1 rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-1 text-[11px] font-medium text-amber-800 hover:bg-amber-500/20 disabled:opacity-50 dark:text-amber-300"
              >
                <Clock className="h-3 w-3" />
                等本次 5h 重置后直接续跑
              </button>
            )}

            <button
              type="button"
              disabled={ctrl.busy}
              onClick={() => {
                void ctrl.disable();
                setOpen(false);
              }}
              className="inline-flex items-center gap-1 rounded-md bg-destructive/10 px-2.5 py-1 text-[11px] font-medium text-destructive hover:bg-destructive/20 disabled:opacity-50"
            >
              <Power className="h-3 w-3" />
              关闭自动进行
            </button>
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
