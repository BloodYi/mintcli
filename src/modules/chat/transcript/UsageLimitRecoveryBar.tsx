import { useCallback, useEffect, useState } from 'react';
import { BellOff, CheckCircle2, Clock, Loader2, Play, X } from 'lucide-react';

import { api } from '@/shared/api';
import { extractApiErrorMessage, type ApiErrorPayload } from '@/shared/apiError';
import { formatCountdownUntil } from '@/modules/chat/utils/usageLimitRecovery';

type UsageLimitRecoveryBarProps = {
  sessionId: string | null;
  detectedResetAt: Date | null;
  failedAtMs?: number;
  runKey?: string;
};

type RecoveryStatus = {
  pendingResumeId: string | null;
  pendingResumeAt: string | null;
  snoozedUntil: string | null;
  suggestedResetAt: string | null;
};

const QUICK_PRESETS = [
  { label: '+15m', minutes: 15 },
  { label: '+1h', minutes: 60 },
  { label: '+5h', minutes: 300 },
];

export default function UsageLimitRecoveryBar({
  sessionId,
  detectedResetAt,
  failedAtMs,
  runKey,
}: UsageLimitRecoveryBarProps) {
  const [status, setStatus] = useState<RecoveryStatus>({
    pendingResumeId: null,
    pendingResumeAt: null,
    snoozedUntil: null,
    suggestedResetAt: null,
  });
  const [selectedResetIso, setSelectedResetIso] = useState<string>(() => (
    detectedResetAt && detectedResetAt.getTime() > Date.now()
      ? detectedResetAt.toISOString()
      : ''
  ));
  const [busyMode, setBusyMode] = useState<'auto_resume' | 'snooze' | 'clear' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const loadState = useCallback(async () => {
    if (!sessionId) return;
    try {
      const response = await api.scheduledMessages.usageLimitRecoveryState(sessionId);
      if (!response.ok) return;
      const payload = (await response.json()) as {
        data?: {
          pendingResume?: { id: string; scheduledFor: string } | null;
          snooze?: { snoozedUntil: string } | null;
          suggestedResetAt?: string | null;
        };
      };
      const data = payload?.data;
      if (!data) return;
      setStatus({
        pendingResumeId: data.pendingResume?.id ?? null,
        pendingResumeAt: data.pendingResume?.scheduledFor ?? null,
        snoozedUntil: data.snooze?.snoozedUntil ?? null,
        suggestedResetAt: data.suggestedResetAt ?? null,
      });
      if (!selectedResetIso && data.suggestedResetAt && Date.parse(data.suggestedResetAt) > Date.now()) {
        setSelectedResetIso(data.suggestedResetAt);
      }
    } catch {
      // Non-critical lookup; manual presets still work.
    }
  }, [selectedResetIso, sessionId]);

  useEffect(() => {
    void loadState();
  }, [loadState]);

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  if (!sessionId) return null;

  const effectiveResetIso =
    selectedResetIso
    || (detectedResetAt && detectedResetAt.getTime() > nowMs ? detectedResetAt.toISOString() : '')
    || (status.suggestedResetAt && Date.parse(status.suggestedResetAt) > nowMs ? status.suggestedResetAt : '');

  const effectiveResetMs = effectiveResetIso ? Date.parse(effectiveResetIso) : Number.NaN;
  const hasFutureReset = Number.isFinite(effectiveResetMs) && effectiveResetMs > nowMs;

  const handleAction = async (mode: 'auto_resume' | 'snooze') => {
    const targetIso = hasFutureReset
      ? new Date(effectiveResetMs).toISOString()
      : new Date(Date.now() + 60 * 60_000).toISOString();
    setBusyMode(mode);
    setError(null);
    try {
      const res = await api.scheduledMessages.usageLimitRecoveryAction({
        sessionId,
        mode,
        resetAt: targetIso,
        runKey,
        failedAtMs,
      });
      if (!res.ok) {
        const errPayload = (await res.json().catch(() => null)) as ApiErrorPayload | null;
        throw new Error(extractApiErrorMessage(errPayload, `HTTP ${res.status}`));
      }
      await loadState();
    } catch (err) {
      setError(err instanceof Error ? err.message : '操作失败');
    } finally {
      setBusyMode(null);
    }
  };

  const handleCancelResume = async () => {
    if (!status.pendingResumeId) return;
    setBusyMode('clear');
    setError(null);
    try {
      await api.scheduledMessages.cancel(status.pendingResumeId);
      await loadState();
    } catch (err) {
      setError(err instanceof Error ? err.message : '取消失败');
    } finally {
      setBusyMode(null);
    }
  };

  const handleClearSnooze = async () => {
    setBusyMode('clear');
    setError(null);
    try {
      await api.scheduledMessages.usageLimitRecoveryAction({
        sessionId,
        mode: 'clear_snooze',
      });
      await loadState();
    } catch (err) {
      setError(err instanceof Error ? err.message : '取消静默失败');
    } finally {
      setBusyMode(null);
    }
  };

  return (
    <div className="mt-2.5 rounded-xl border border-amber-500/30 bg-amber-500/5 px-3 py-2.5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-medium text-amber-800 dark:text-amber-300">
          <Clock className="h-3.5 w-3.5 shrink-0" />
          <span>
            {hasFutureReset
              ? `预计 ${new Date(effectiveResetMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} 重置（约 ${formatCountdownUntil(effectiveResetMs, nowMs)}后）`
              : '检测到额度/速率受限，可预约重置后自动续跑'}
          </span>
        </div>

        {!status.pendingResumeId && !status.snoozedUntil && !hasFutureReset && (
          <div className="flex items-center gap-1">
            {QUICK_PRESETS.map((preset) => (
              <button
                key={preset.label}
                type="button"
                onClick={() => setSelectedResetIso(new Date(Date.now() + preset.minutes * 60_000).toISOString())}
                className="rounded-md border border-border/70 bg-background px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                {preset.label}
              </button>
            ))}
          </div>
        )}
      </div>

      {status.pendingResumeId ? (
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-emerald-500/10 px-2.5 py-1.5 text-emerald-700 dark:text-emerald-300">
          <span className="inline-flex items-center gap-1.5">
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
            已预约在 {status.pendingResumeAt ? new Date(status.pendingResumeAt).toLocaleString() : '重置后'} 自动继续
          </span>
          <button
            type="button"
            disabled={busyMode !== null}
            onClick={() => void handleCancelResume()}
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] hover:bg-emerald-500/20 disabled:opacity-50"
          >
            <X className="h-3 w-3" />
            取消预约
          </button>
        </div>
      ) : status.snoozedUntil ? (
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-muted/60 px-2.5 py-1.5 text-muted-foreground">
          <span className="inline-flex items-center gap-1.5">
            <BellOff className="h-3.5 w-3.5 shrink-0" />
            已静默至 {new Date(status.snoozedUntil).toLocaleString()}
          </span>
          <button
            type="button"
            disabled={busyMode !== null}
            onClick={() => void handleClearSnooze()}
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-foreground hover:bg-muted disabled:opacity-50"
          >
            <X className="h-3 w-3" />
            取消静默
          </button>
        </div>
      ) : (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busyMode !== null}
            onClick={() => void handleAction('auto_resume')}
            className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
          >
            {busyMode === 'auto_resume' ? <Loader2 className="h-3 w-3 animate-spin" /> : <Play className="h-3 w-3" />}
            重置后自动继续
          </button>
          <button
            type="button"
            disabled={busyMode !== null}
            onClick={() => void handleAction('snooze')}
            className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
          >
            {busyMode === 'snooze' ? <Loader2 className="h-3 w-3 animate-spin" /> : <BellOff className="h-3 w-3" />}
            静默至重置
          </button>
        </div>
      )}

      {error && <p className="mt-1.5 text-[11px] text-destructive">{error}</p>}
    </div>
  );
}
