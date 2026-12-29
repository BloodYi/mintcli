import { useCallback, useEffect, useRef, useState } from 'react';

import { api } from '@/shared/api';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import type {
  QuotaAutoContinueSnapshotSummary,
  QuotaAutoContinueState,
} from '@/shared/types';

export type QuotaAutoContinueController = {
  state: QuotaAutoContinueState | null;
  quota: QuotaAutoContinueSnapshotSummary | null;
  busy: boolean;
  refreshingQuota: boolean;
  error: string | null;
  enable: (options?: { resetAt?: string; customPrompt?: string; waitForNextReset?: boolean }) => Promise<void>;
  disable: () => Promise<void>;
  checkNow: () => Promise<void>;
  dismiss: () => Promise<void>;
  refreshQuota: () => Promise<void>;
};

/**
 * Used by ChatInterface, QuotaAutoContinueControl, and QuotaAutoContinueBanner to load,
 * subscribe to, and mutate a session's persistent cross-window quota auto-continue state.
 */
export function useQuotaAutoContinue(
  sessionId: string | null,
  activeConnectionId?: string | null,
): QuotaAutoContinueController {
  const { subscribe } = useWebSocket();
  // Holds the persisted server state for the current session so the toggle, banner, and popover stay in sync.
  const [state, setState] = useState<QuotaAutoContinueState | null>(null);
  // Holds the latest 5h/weekly quota snapshot for the locked/active account to display countdowns and remaining %.
  const [quota, setQuota] = useState<QuotaAutoContinueSnapshotSummary | null>(null);
  // Prevents duplicate enable/disable/check requests while an action mutation is in flight.
  const [busy, setBusy] = useState(false);
  // Tracks explicit live quota refreshes inside the popover without disabling unrelated controls.
  const [refreshingQuota, setRefreshingQuota] = useState(false);
  // Captures the last API error message so the user gets immediate inline feedback on failure.
  const [error, setError] = useState<string | null>(null);

  const revisionRef = useRef(0);

  const load = useCallback(async (refresh = false) => {
    const request = ++revisionRef.current;
    if (!sessionId) {
      await Promise.resolve();
      if (request === revisionRef.current) {
        setState(null);
        setQuota(null);
        setError(null);
      }
      return;
    }
    const getQuotaAutoContinue = api.scheduledMessages?.getQuotaAutoContinue;
    if (typeof getQuotaAutoContinue !== 'function') return;
    if (refresh) setRefreshingQuota(true);
    try {
      const res = await getQuotaAutoContinue(sessionId, {
        refresh,
        connectionId: activeConnectionId ?? undefined,
      });
      if (!res.ok) return;
      const json = (await res.json()) as {
        data?: {
          state?: QuotaAutoContinueState | null;
          quota?: QuotaAutoContinueSnapshotSummary | null;
        };
      };
      if (request !== revisionRef.current) return;
      const nextState = json.data?.state ?? null;
      setState(nextState);
      setQuota(json.data?.quota ?? nextState?.lastQuota ?? null);
      setError(null);
    } catch {
      // Non-critical lookup in offline/test environments.
    } finally {
      if (refresh && request === revisionRef.current) {
        setRefreshingQuota(false);
      }
    }
  }, [activeConnectionId, sessionId]);

  useEffect(() => {
    void load(false);
  }, [load]);

  useEffect(() => {
    if (!sessionId) return undefined;
    return subscribe((raw: unknown) => {
      if (!raw || typeof raw !== 'object') return;
      const frame = raw as {
        kind?: string;
        sessionId?: string;
        state?: QuotaAutoContinueState | null;
      };
      if (frame.kind === 'websocket_reconnected') {
        void load(false);
        return;
      }
      if (frame.kind === 'quota_auto_continue_updated' && frame.sessionId === sessionId) {
        revisionRef.current += 1;
        const nextState = frame.state ?? null;
        setState(nextState);
        if (nextState?.lastQuota) {
          setQuota(nextState.lastQuota);
        }
      }
    });
  }, [load, sessionId, subscribe]);

  const mutate = useCallback(async (body: {
    action: 'enable' | 'disable' | 'check_now' | 'dismiss';
    resetAt?: string;
    customPrompt?: string;
    waitForNextReset?: boolean;
  }) => {
    if (!sessionId) return;
    setBusy(true);
    setError(null);
    const request = ++revisionRef.current;
    try {
      const res = await api.scheduledMessages.updateQuotaAutoContinue(sessionId, {
        ...body,
        ...(body.action === 'enable' && activeConnectionId ? { connectionId: activeConnectionId } : {}),
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => null)) as { error?: string; message?: string } | null;
        throw new Error(errBody?.error || errBody?.message || `HTTP ${res.status}`);
      }
      const json = (await res.json()) as { data?: { state?: QuotaAutoContinueState | null } };
      if (request === revisionRef.current) {
        const nextState = json.data?.state ?? null;
        setState(nextState);
        if (nextState?.lastQuota) {
          setQuota(nextState.lastQuota);
        }
      }
    } catch (err) {
      if (request === revisionRef.current) {
        setError(err instanceof Error ? err.message : '操作失败');
      }
    } finally {
      if (request === revisionRef.current) {
        setBusy(false);
      }
    }
  }, [activeConnectionId, sessionId]);

  const enable = useCallback(
    (options?: { resetAt?: string; customPrompt?: string; waitForNextReset?: boolean }) =>
      mutate({ action: 'enable', ...options }),
    [mutate],
  );
  const disable = useCallback(() => mutate({ action: 'disable' }), [mutate]);
  const checkNow = useCallback(() => mutate({ action: 'check_now' }), [mutate]);
  const dismiss = useCallback(() => mutate({ action: 'dismiss' }), [mutate]);
  const refreshQuota = useCallback(() => load(true), [load]);

  return {
    state,
    quota: quota ?? state?.lastQuota ?? null,
    busy,
    refreshingQuota,
    error,
    enable,
    disable,
    checkNow,
    dismiss,
    refreshQuota,
  };
}
