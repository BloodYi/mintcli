import { useCallback, useLayoutEffect, useRef, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import type {
  QuotaAutoContinueController,
  QuotaAutoContinueSnapshotSummary,
  QuotaAutoContinueState,
} from '@/shared/types';

/**
 * Used by ChatInterface, QuotaAutoContinueControl, and QuotaAutoContinueBanner to load,
 * subscribe to, and mutate a session's persistent cross-window quota auto-continue state.
 */
export function useQuotaAutoContinue(
  sessionId: string | null,
  activeConnectionId?: string | null,
  draftKey?: string,
): QuotaAutoContinueController {
  const { subscribe } = useWebSocket();
  // Keep the choice local until the server admits this draft's first message.
  const [draftEnabled, setDraftEnabled] = useState(false);
  // Holds the persisted server state for the current session so the toggle, banner, and popover stay in sync.
  const [state, setState] = useState<QuotaAutoContinueState | null>(null);
  // Holds the latest 5h/weekly quota snapshot for the locked/active account to display countdowns and remaining %.
  const [quota, setQuota] = useState<QuotaAutoContinueSnapshotSummary | null>(null);
  // The request owns its spinner even when a WebSocket update supersedes its HTTP payload.
  const [pendingAction, setPendingAction] = useState<{ request: number; checking: boolean } | null>(null);
  // Keep the quota spinner separate so a refresh and an action can finish in either order.
  const [pendingRefresh, setPendingRefresh] = useState<number | null>(null);
  // Captures the last API error message so the user gets immediate inline feedback on failure.
  const [error, setError] = useState<string | null>(null);

  // Never show the previous conversation's controls while waiting for the new account or session.
  const [scope, setScope] = useState({ sessionId, activeConnectionId, draftKey });
  if (scope.sessionId !== sessionId || scope.activeConnectionId !== activeConnectionId || scope.draftKey !== draftKey) {
    setScope({ sessionId, activeConnectionId, draftKey });
    setDraftEnabled(false);
    setState(null);
    setQuota(null);
    setPendingAction(null);
    setPendingRefresh(null);
    setError(null);
  }

  // New reads can supersede other reads, but cannot invalidate an action still being saved.
  const readRef = useRef(0);
  const revisionRef = useRef(0);

  const load = useCallback(async (refresh = false) => {
    if (!sessionId) return;
    const getQuotaAutoContinue = api.scheduledMessages?.getQuotaAutoContinue;
    if (typeof getQuotaAutoContinue !== 'function') return;
    const request = ++readRef.current;
    const revision = revisionRef.current;
    if (refresh) setPendingRefresh(request);
    try {
      const res = await getQuotaAutoContinue(sessionId, {
        refresh,
        connectionId: activeConnectionId ?? undefined,
      });
      const json = await readApiJson<{
        data?: {
          state?: QuotaAutoContinueState | null;
          quota?: QuotaAutoContinueSnapshotSummary | null;
        };
      }>(res);
      if (request !== readRef.current || revision !== revisionRef.current) return;
      const nextState = json.data?.state ?? null;
      setState(nextState);
      setQuota(json.data?.quota ?? nextState?.lastQuota ?? null);
      setError(null);
    } catch (err) {
      if (refresh && request === readRef.current && revision === revisionRef.current) {
        setError(err instanceof Error ? err.message : '额度刷新失败');
      }
    } finally {
      if (refresh) setPendingRefresh(current => current === request ? null : current);
    }
  }, [activeConnectionId, sessionId]);

  useLayoutEffect(() => {
    // Invalidate any outstanding mutation before its response can paint in the new scope.
    revisionRef.current += 1;
    void load(false);
  }, [load]);

  useLayoutEffect(() => {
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
        setQuota(nextState?.lastQuota ?? null);
        setError(null);
      }
    });
  }, [load, sessionId, subscribe]);

  const mutate = useCallback(async (body: {
    action: 'enable' | 'disable' | 'check_now' | 'dismiss';
    resetAt?: string;
    customPrompt?: string;
    waitForNextReset?: boolean;
  }) => {
    if (!sessionId) {
      setDraftEnabled(body.action === 'enable');
      return;
    }
    const request = ++revisionRef.current;
    setPendingAction({ request, checking: body.action === 'check_now' });
    setError(null);
    try {
      const res = await api.scheduledMessages.updateQuotaAutoContinue(sessionId, {
        ...body,
        ...(body.action === 'enable' && activeConnectionId ? { connectionId: activeConnectionId } : {}),
      });
      const json = await readApiJson<{ data?: { state?: QuotaAutoContinueState | null } }>(res);
      if (request === revisionRef.current) {
        // A read begun during this action may still have the pre-action snapshot.
        revisionRef.current += 1;
        const nextState = json.data?.state ?? null;
        setState(nextState);
        setQuota(nextState?.lastQuota ?? null);
      }
    } catch (err) {
      if (request === revisionRef.current) {
        setError(err instanceof Error ? err.message : '操作失败');
      }
    } finally {
      setPendingAction(current => current?.request === request ? null : current);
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
    draftEnabled,
    state,
    quota: quota ?? state?.lastQuota ?? null,
    // When the server confirms the check is running, the banner only offers Stop.
    busy: pendingAction !== null && !(pendingAction.checking && state?.status === 'resuming'),
    refreshingQuota: pendingRefresh !== null,
    error,
    enable,
    disable,
    checkNow,
    dismiss,
    refreshQuota,
  };
}
