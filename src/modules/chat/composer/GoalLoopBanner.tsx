import { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle2, Pause, Play, Target, X } from 'lucide-react';

import { api } from '@/shared/api';
import { useWebSocket } from '@/shared/context/WebSocketContext';

export type SessionGoalState = {
  sessionId: string;
  criteria: string;
  status: 'active' | 'paused' | 'completed' | 'failed';
  iteration: number;
  maxIterations: number;
  lastNote: string | null;
};

type GoalLoopBannerProps = {
  sessionId: string | null;
};

export default function GoalLoopBanner({ sessionId }: GoalLoopBannerProps) {
  const { subscribe } = useWebSocket();
  const [goal, setGoal] = useState<SessionGoalState | null>(null);
  const [busy, setBusy] = useState(false);

  // Ignore responses overtaken by a newer request or WebSocket update.
  const revision = useRef(0);
  const load = useCallback(async () => {
    if (!sessionId) {
      setGoal(null);
      return;
    }
    const request = ++revision.current;
    try {
      const res = await api.goals.get(sessionId);
      if (res.ok) {
        const json = (await res.json()) as { data?: { goal?: SessionGoalState | null } };
        if (request === revision.current) setGoal(json.data?.goal ?? null);
      }
    } catch {
      // Ignore in tests/offline.
    }
  }, [sessionId]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!sessionId) return undefined;
    return subscribe((raw: unknown) => {
      if (!raw || typeof raw !== 'object') return;
      const frame = raw as { kind?: string; sessionId?: string; goal?: SessionGoalState | null };
      if (frame.kind === 'session_goal_updated' && frame.sessionId === sessionId) {
        revision.current += 1;
        setGoal(frame.goal ?? null);
      }
    });
  }, [sessionId, subscribe]);

  if (!goal || !sessionId) return null;

  const act = async (action: 'pause' | 'resume' | 'clear') => {
    setBusy(true);
    const request = ++revision.current;
    try {
      const res = await api.goals.update(sessionId, { action });
      if (res.ok) {
        const json = (await res.json()) as { data?: { goal?: SessionGoalState | null } };
        if (request === revision.current) setGoal(json.data?.goal ?? null);
      }
    } catch {
      if (request === revision.current) void load();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mx-auto mb-2 flex max-w-[var(--mint-chat-max-width,54.25rem)] flex-wrap items-center justify-between gap-2 rounded-xl border border-indigo-500/30 bg-indigo-500/[0.06] px-3 py-1.5 text-xs">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        {goal.status === 'completed' ? (
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
        ) : (
          <Target className={`h-3.5 w-3.5 shrink-0 ${goal.status === 'active' ? 'text-indigo-500' : 'text-amber-500'}`} />
        )}
        <span className="shrink-0 rounded bg-indigo-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-700 dark:text-indigo-300">
          /goal · {goal.status === 'active' ? '持续推进' : goal.status === 'paused' ? '已暂停' : goal.status === 'failed' ? '失败' : '已达成'}
        </span>
        <span className="min-w-0 flex-1 truncate font-medium text-foreground" title={goal.criteria}>
          {goal.criteria}
        </span>
        <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
          {goal.iteration}/{goal.maxIterations}
        </span>
      </div>

      <div className="flex shrink-0 items-center gap-1">
        {goal.status === 'active' ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => void act('pause')}
            className="inline-flex items-center gap-1 rounded border border-border bg-background px-2 py-0.5 text-[11px] hover:bg-accent"
          >
            <Pause className="h-3 w-3" />
            暂停
          </button>
        ) : goal.status === 'paused' ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => void act('resume')}
            className="inline-flex items-center gap-1 rounded border border-border bg-background px-2 py-0.5 text-[11px] hover:bg-accent"
          >
            <Play className="h-3 w-3" />
            继续
          </button>
        ) : null}
        <button
          type="button"
          disabled={busy}
          onClick={() => void act('clear')}
          title="清除目标循环"
          aria-label="清除目标循环"
          className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
}
