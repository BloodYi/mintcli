import { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Clock, Loader2, Play, Power, RefreshCw, X } from 'lucide-react';

import type { QuotaAutoContinueController } from '@/shared/types';
import { formatCountdownUntil } from '@/modules/chat/utils/usageLimitRecovery';

type QuotaAutoContinueBannerProps = {
  controller: QuotaAutoContinueController;
};

function formatResumeTime(iso: string | null): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const d = new Date(ts);
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay
    ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleString([], { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/**
 * Used by ChatInterface above the composer to surface live waiting countdowns, resuming activity,
 * pause alerts, and task completion notices for persistent quota auto-continue.
 */
export default function QuotaAutoContinueBanner({ controller }: QuotaAutoContinueBannerProps) {
  const { state, busy, error, enable, disable, checkNow, dismiss } = controller;
  // Drives live countdown ticks while the session is paused waiting for a 5h or weekly quota reset.
  const [nowMs, setNowMs] = useState(() => Date.now());

  const isWaiting = Boolean(state?.enabled && state.status === 'waiting_reset');
  const isResuming = Boolean(state?.enabled && state.status === 'resuming');
  const isCompleted = state?.status === 'completed';
  const isPaused = state?.status === 'paused';

  useEffect(() => {
    if (!isWaiting) return undefined;
    const timer = window.setInterval(() => setNowMs(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, [isWaiting]);

  if (!state || (!isWaiting && !isResuming && !isCompleted && !isPaused)) {
    return error ? <p role="alert" className="mb-2 text-center text-xs text-destructive">{error}</p> : null;
  }

  const blockingLabel = state.blockingWindow === 'weekly'
    ? '周额度'
    : state.blockingWindow === 'cycle'
      ? '周期额度'
      : state.blockingWindow === '5h'
        ? '5h 额度'
        : '额度';

  const resumeMs = state.nextResumeAt ? Date.parse(state.nextResumeAt) : Number.NaN;
  const hasFutureResume = Number.isFinite(resumeMs) && resumeMs > nowMs;

  if (isWaiting) {
    return (
      <div className="mx-auto mb-2 flex max-w-[var(--mint-chat-max-width,54.25rem)] flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/35 bg-amber-500/[0.08] px-3 py-2 text-xs">
        <div className="flex min-w-0 flex-[1_1_18rem] items-center gap-2">
          <Clock className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
          <span className="shrink-0 rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800 dark:text-amber-200">
            自动进行 · 等待{blockingLabel}刷新
          </span>
          <span className="min-w-0 flex-1 truncate text-foreground">
            {hasFutureResume ? (
              <>预计 {formatResumeTime(state.nextResumeAt)} 检测<span className="hidden sm:inline">（约 {formatCountdownUntil(resumeMs, nowMs)}后），额度恢复后用当前账号续跑</span></>
            ) : state.lastNote || '正在等待当前账号额度刷新'}
          </span>
          {state.resumeCount > 0 && (
            <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
              已续跑 {state.resumeCount} 次
            </span>
          )}
        </div>

        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            disabled={busy}
            onClick={() => void checkNow()}
            className="inline-flex items-center gap-1 rounded border border-border bg-background px-2 py-0.5 text-[11px] font-medium text-foreground hover:bg-accent disabled:opacity-50"
          >
            {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Play className="h-3 w-3" />}
            立即检测
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void disable()}
            className="inline-flex items-center gap-1 rounded border border-amber-500/30 bg-background px-2 py-0.5 text-[11px] font-medium text-destructive hover:bg-destructive/10 disabled:opacity-50"
          >
            <Power className="h-3 w-3" />
            关闭自动进行
          </button>
        </div>
        {error && <p className="w-full text-[11px] text-destructive">{error}</p>}
      </div>
    );
  }

  if (isResuming) {
    return (
      <div className="mx-auto mb-2 flex max-w-[var(--mint-chat-max-width,54.25rem)] items-center justify-between gap-2 rounded-xl border border-indigo-500/35 bg-indigo-500/[0.08] px-3 py-2 text-xs">
        <div className="flex min-w-0 flex-1 items-center gap-2 text-indigo-800 dark:text-indigo-200">
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden />
          <span className="truncate font-medium">
            {state.lastNote || '正在检测当前账号额度并自动恢复任务…'}
          </span>
        </div>
        <button
          type="button"
          disabled={busy}
          onClick={() => void disable()}
          className="shrink-0 rounded border border-border bg-background px-2 py-0.5 text-[11px] text-muted-foreground hover:text-foreground disabled:opacity-50"
        >
          关闭
        </button>
      </div>
    );
  }

  if (isCompleted) {
    return (
      <div className="mx-auto mb-2 flex max-w-[var(--mint-chat-max-width,54.25rem)] items-center justify-between gap-2 rounded-xl border border-emerald-500/35 bg-emerald-500/[0.08] px-3 py-2 text-xs">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden />
          <span className="shrink-0 rounded bg-emerald-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-800 dark:text-emerald-200">
            自动进行已完成
          </span>
          <span className="min-w-0 flex-1 truncate text-foreground">
            {state.lastNote || '任务已完成，自动进行已自动停止'}
          </span>
        </div>
        <button
          type="button"
          disabled={busy}
          onClick={() => void dismiss()}
          title="关闭提示"
          aria-label="关闭自动进行完成提示"
          className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
    );
  }

  return (
    <div className="mx-auto mb-2 flex max-w-[var(--mint-chat-max-width,54.25rem)] flex-wrap items-center justify-between gap-2 rounded-xl border border-rose-500/35 bg-rose-500/[0.08] px-3 py-2 text-xs">
      <div className="flex min-w-0 flex-[1_1_16rem] items-center gap-2">
        <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-rose-600 dark:text-rose-400" aria-hidden />
        <span className="shrink-0 rounded bg-rose-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-rose-700 dark:text-rose-300">
          自动进行已暂停
        </span>
        <span className="min-w-0 flex-1 truncate text-foreground" title={state.lastError || state.lastNote || undefined}>
          {state.lastNote || state.lastError || '需要确认后继续'}
        </span>
      </div>
      <div className="ml-auto flex shrink-0 items-center gap-1">
        <button
          type="button"
          disabled={busy}
          onClick={() => void enable()}
          className="inline-flex items-center gap-1 rounded border border-border bg-background px-2 py-0.5 text-[11px] font-medium text-foreground hover:bg-accent disabled:opacity-50"
        >
          <RefreshCw className="h-3 w-3" />
          重新开启
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => void dismiss()}
          title="关闭提示"
          aria-label="关闭自动进行暂停提示"
          className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
}
