import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import type { ChatMessage } from '@/shared/types';
import {
  extractChatBrowserContext,
  type ChatBrowserTranscriptContext,
} from '@/modules/browser-use/browserToolUtils';
import { closeFloatingBrowserPreview } from '@/modules/browser-use/floatingPreviewStore';
import type {
  BrowserInteractPayload,
  BrowserUseSession,
  BrowserUseWsEvent,
  ChatBrowserWidgetMode,
} from '@/modules/browser-use/types';

type UseChatBrowserSessionOptions = {
  chatSessionId: string | null;
  messages: ChatMessage[];
  isProcessing: boolean;
};

export type UseChatBrowserSessionResult = {
  transcriptContext: ChatBrowserTranscriptContext;
  sessions: BrowserUseSession[];
  activeSession: BrowserUseSession | null;
  mode: ChatBrowserWidgetMode;
  setMode: (next: ChatBrowserWidgetMode) => void;
  openBox: (targetBrowserSessionId?: string | null, expanded?: boolean) => void;
  selectSession: (browserSessionId: string) => void;
  toggleControl: () => Promise<void>;
  interact: (payload: BrowserInteractPayload) => Promise<void>;
  refreshSnapshot: () => Promise<void>;
  stopSession: () => Promise<void>;
  startSession: (url?: string) => Promise<void>;
  isBusy: boolean;
  error: string | null;
  clearError: () => void;
  hasAnyBrowserPresence: boolean;
};

/**
 * Tracks live Browser-Use sessions associated with the active chat conversation
 * (via MCP chatSessionId binding, tool-call transcript extraction, and realtime
 * WebSocket updates) so the in-chat Dot/Muse mini browser widget auto-opens when
 * the conversation invokes a browser and offers direct interactive control.
 */
export function useChatBrowserSession({
  chatSessionId,
  messages,
  isProcessing,
}: UseChatBrowserSessionOptions): UseChatBrowserSessionResult {
  const { subscribe } = useWebSocket();
  const transcriptContext = useMemo(() => extractChatBrowserContext(messages), [messages]);

  const [sessions, setSessions] = useState<BrowserUseSession[]>([]);
  const [selectedBrowserSessionId, setSelectedBrowserSessionId] = useState<string | null>(null);
  const [mode, setModeState] = useState<ChatBrowserWidgetMode>('hidden');
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const prevChatIdRef = useRef<string | null>(chatSessionId);
  const lastSeenCallCountRef = useRef<number>(transcriptContext.callCount);
  const userDismissedRef = useRef<boolean>(false);
  const refreshTimerRef = useRef<number | null>(null);
  const inFlightRef = useRef<AbortController | null>(null);

  const setMode = useCallback((next: ChatBrowserWidgetMode) => {
    if (next === 'hidden') {
      userDismissedRef.current = true;
    } else {
      userDismissedRef.current = false;
      // Avoid showing two overlapping mini-browsers simultaneously.
      closeFloatingBrowserPreview();
    }
    setModeState(next);
  }, []);

  const fetchSessions = useCallback(async () => {
    inFlightRef.current?.abort();
    const controller = new AbortController();
    inFlightRef.current = controller;
    try {
      const response = await api.browserUse.sessions(controller.signal);
      if (!response.ok) return;
      const json = await readApiJson<{ data?: { sessions?: BrowserUseSession[] } }>(response);
      if (controller.signal.aborted) return;
      const nextList = Array.isArray(json.data?.sessions) ? json.data.sessions : [];
      setSessions(nextList);
    } catch {
      // Ignore transient polling or abort errors.
    } finally {
      if (inFlightRef.current === controller) {
        inFlightRef.current = null;
      }
    }
  }, []);

  const scheduleFetchSessions = useCallback((delayMs = 80) => {
    if (refreshTimerRef.current !== null) {
      window.clearTimeout(refreshTimerRef.current);
    }
    refreshTimerRef.current = window.setTimeout(() => {
      refreshTimerRef.current = null;
      void fetchSessions();
    }, delayMs);
  }, [fetchSessions]);

  // Reset per-conversation UI state when switching chats.
  useEffect(() => {
    if (prevChatIdRef.current !== chatSessionId) {
      prevChatIdRef.current = chatSessionId;
      userDismissedRef.current = false;
      setSelectedBrowserSessionId(null);
      setError(null);
      setModeState('hidden');
      lastSeenCallCountRef.current = transcriptContext.callCount;
    }
  }, [chatSessionId, transcriptContext.callCount]);

  // Find sessions relevant to this conversation:
  // 1) explicitly bound to chatSessionId, or
  // 2) referenced by sessionId inside this chat's tool calls.
  const chatScopedSessions = useMemo(() => {
    const referencedIds = new Set(transcriptContext.sessionIds);
    const matching = sessions.filter((item) => (
      (chatSessionId && item.chatSessionId === chatSessionId)
      || referencedIds.has(item.id)
    ));
    if (matching.length > 0) {
      return matching;
    }
    // If the transcript invoked browser tools without a bound chatSessionId
    // (e.g. legacy static MCP entry before sessionId appeared in toolResult),
    // surface active ready sessions so the user can watch immediately.
    if (transcriptContext.hasBrowserActivity) {
      return sessions.filter((item) => item.status === 'ready');
    }
    return [];
  }, [chatSessionId, sessions, transcriptContext.hasBrowserActivity, transcriptContext.sessionIds]);

  const activeSession = useMemo(() => {
    if (selectedBrowserSessionId) {
      const explicit = chatScopedSessions.find((s) => s.id === selectedBrowserSessionId)
        ?? sessions.find((s) => s.id === selectedBrowserSessionId);
      if (explicit) return explicit;
    }
    for (const id of transcriptContext.sessionIds) {
      const byTranscript = chatScopedSessions.find((s) => s.id === id);
      if (byTranscript) return byTranscript;
    }
    return chatScopedSessions.find((s) => s.status === 'ready') ?? chatScopedSessions[0] ?? null;
  }, [chatScopedSessions, selectedBrowserSessionId, sessions, transcriptContext.sessionIds]);

  const hasAnyBrowserPresence = Boolean(
    transcriptContext.hasBrowserActivity
    || chatScopedSessions.length > 0
    || activeSession,
  );

  // Initial lightweight check when opening a conversation that has browser activity
  // or a chatSessionId that might already own a live browser session.
  useEffect(() => {
    if (!chatSessionId && !transcriptContext.hasBrowserActivity) {
      return;
    }
    void fetchSessions();
  }, [chatSessionId, transcriptContext.hasBrowserActivity, fetchSessions]);

  // Auto-open when a new browser tool call fires in this conversation, or when
  // an active live session is already running for this conversation.
  useEffect(() => {
    const prevCount = lastSeenCallCountRef.current;
    const nextCount = transcriptContext.callCount;
    lastSeenCallCountRef.current = nextCount;

    if (nextCount > prevCount) {
      // Fresh browser call during conversation -> fetch immediately and auto-open box.
      void fetchSessions();
      if (transcriptContext.latestCall?.browserSessionId) {
        setSelectedBrowserSessionId(transcriptContext.latestCall.browserSessionId);
      }
      if (!userDismissedRef.current && mode === 'hidden') {
        closeFloatingBrowserPreview();
        setModeState('compact');
      }
      return;
    }

    if (mode === 'hidden' && !userDismissedRef.current) {
      const hasLiveSession = chatScopedSessions.some((s) => s.status === 'ready');
      if (hasLiveSession) {
        closeFloatingBrowserPreview();
        setModeState('compact');
      } else if (transcriptContext.hasBrowserActivity && transcriptContext.latestCall?.isRunning) {
        closeFloatingBrowserPreview();
        setModeState('compact');
      } else if (transcriptContext.hasBrowserActivity) {
        // Historical transcript that used a browser: show unobtrusive mini pill.
        setModeState('pill');
      }
    }
  }, [
    chatScopedSessions,
    fetchSessions,
    mode,
    transcriptContext.callCount,
    transcriptContext.hasBrowserActivity,
    transcriptContext.latestCall?.browserSessionId,
    transcriptContext.latestCall?.isRunning,
  ]);

  // Subscribe to realtime WebSocket browser updates for instant <100ms responsiveness.
  useEffect(() => {
    return subscribe((rawMessage: unknown) => {
      if (!rawMessage || typeof rawMessage !== 'object') return;
      const frame = rawMessage as BrowserUseWsEvent;
      if (frame.kind !== 'browser_use_session_updated') return;

      const matchesThisChat = Boolean(
        (chatSessionId && frame.chatSessionId === chatSessionId)
        || (frame.browserSessionId && transcriptContext.sessionIds.includes(frame.browserSessionId))
        || (frame.browserSessionId && selectedBrowserSessionId === frame.browserSessionId)
        || (isProcessing && !frame.chatSessionId),
      );
      if (!matchesThisChat && !transcriptContext.hasBrowserActivity) {
        return;
      }

      if (frame.browserSessionId && (frame.eventType === 'created' || frame.eventType === 'busy')) {
        // Optimistically update busyAction so the UI immediately reflects live agent work.
        setSessions((prev) => prev.map((item) => (
          item.id === frame.browserSessionId
            ? {
              ...item,
              busyAction: frame.busyAction ?? item.busyAction,
              url: frame.url ?? item.url,
              title: frame.title ?? item.title,
              controlMode: frame.controlMode ?? item.controlMode,
              status: (frame.status as BrowserUseSession['status']) ?? item.status,
            }
            : item
        )));
        if (matchesThisChat && !userDismissedRef.current && mode === 'hidden') {
          setSelectedBrowserSessionId(frame.browserSessionId);
          closeFloatingBrowserPreview();
          setModeState('compact');
        }
      }

      scheduleFetchSessions(60);
    });
  }, [
    chatSessionId,
    isProcessing,
    mode,
    scheduleFetchSessions,
    selectedBrowserSessionId,
    subscribe,
    transcriptContext.hasBrowserActivity,
    transcriptContext.sessionIds,
  ]);

  // Adaptive background polling while the widget is visible and a session is active.
  useEffect(() => {
    const shouldPoll = mode !== 'hidden' && (
      activeSession?.status === 'ready'
      || transcriptContext.latestCall?.isRunning
    );
    if (!shouldPoll) return undefined;

    const intervalMs = activeSession?.controlMode === 'user'
      ? 900
      : (isProcessing || activeSession?.busyAction)
        ? 1400
        : 3500;

    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') {
        void fetchSessions();
      }
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [
    activeSession?.busyAction,
    activeSession?.controlMode,
    activeSession?.status,
    fetchSessions,
    isProcessing,
    mode,
    transcriptContext.latestCall?.isRunning,
  ]);

  useEffect(() => () => {
    if (refreshTimerRef.current !== null) {
      window.clearTimeout(refreshTimerRef.current);
    }
    inFlightRef.current?.abort();
  }, []);

  const applySessionUpdate = useCallback((updated?: BrowserUseSession | null) => {
    if (!updated) return;
    setSessions((prev) => {
      const idx = prev.findIndex((item) => item.id === updated.id);
      if (idx === -1) return [updated, ...prev];
      const next = [...prev];
      next[idx] = updated;
      return next;
    });
  }, []);

  const openBox = useCallback((targetBrowserSessionId?: string | null, expanded = false) => {
    userDismissedRef.current = false;
    closeFloatingBrowserPreview();
    if (targetBrowserSessionId) {
      setSelectedBrowserSessionId(targetBrowserSessionId);
    }
    setModeState(expanded ? 'expanded' : 'compact');
    void fetchSessions();
  }, [fetchSessions]);

  const selectSession = useCallback((browserSessionId: string) => {
    setSelectedBrowserSessionId(browserSessionId);
  }, []);

  const toggleControl = useCallback(async () => {
    if (!activeSession || activeSession.status !== 'ready') return;
    setIsBusy(true);
    setError(null);
    try {
      const nextControl: 'agent' | 'user' = activeSession.controlMode === 'user' ? 'agent' : 'user';
      const res = await api.browserUse.setControl(activeSession.id, nextControl);
      const json = await readApiJson<{ data?: { session?: BrowserUseSession } }>(res);
      applySessionUpdate(json.data?.session);
    } catch (err) {
      setError(err instanceof Error ? err.message : '切换控制权失败');
    } finally {
      setIsBusy(false);
    }
  }, [activeSession, applySessionUpdate]);

  const interact = useCallback(async (payload: BrowserInteractPayload) => {
    if (!activeSession || activeSession.status !== 'ready') return;
    setIsBusy(true);
    setError(null);
    try {
      const res = await api.browserUse.interact(activeSession.id, payload);
      const json = await readApiJson<{ data?: { session?: BrowserUseSession } }>(res);
      applySessionUpdate(json.data?.session);
    } catch (err) {
      setError(err instanceof Error ? err.message : '浏览器操作失败');
    } finally {
      setIsBusy(false);
    }
  }, [activeSession, applySessionUpdate]);

  const refreshSnapshot = useCallback(async () => {
    if (!activeSession) {
      await fetchSessions();
      return;
    }
    setIsBusy(true);
    setError(null);
    try {
      if (activeSession.status === 'ready') {
        const res = await api.browserUse.refreshSession(activeSession.id);
        const json = await readApiJson<{ data?: { session?: BrowserUseSession } }>(res);
        applySessionUpdate(json.data?.session);
      } else {
        await fetchSessions();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '刷新画面失败');
    } finally {
      setIsBusy(false);
    }
  }, [activeSession, applySessionUpdate, fetchSessions]);

  const stopSession = useCallback(async () => {
    if (!activeSession || activeSession.status !== 'ready') return;
    setIsBusy(true);
    setError(null);
    try {
      const res = await api.browserUse.stopSession(activeSession.id);
      const json = await readApiJson<{ data?: { session?: BrowserUseSession } }>(res);
      applySessionUpdate(json.data?.session);
    } catch (err) {
      setError(err instanceof Error ? err.message : '停止浏览器失败');
    } finally {
      setIsBusy(false);
    }
  }, [activeSession, applySessionUpdate]);

  const startSession = useCallback(async (url?: string) => {
    setIsBusy(true);
    setError(null);
    try {
      const res = await api.browserUse.createSession({
        chatSessionId,
        url: url || activeSession?.url || transcriptContext.latestUrl || undefined,
      });
      const json = await readApiJson<{ data?: { session?: BrowserUseSession } }>(res);
      if (json.data?.session) {
        applySessionUpdate(json.data.session);
        setSelectedBrowserSessionId(json.data.session.id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '启动浏览器失败');
    } finally {
      setIsBusy(false);
    }
  }, [activeSession, applySessionUpdate, chatSessionId, transcriptContext.latestUrl]);

  return {
    transcriptContext,
    sessions: chatScopedSessions,
    activeSession,
    mode,
    setMode,
    openBox,
    selectSession,
    toggleControl,
    interact,
    refreshSnapshot,
    stopSession,
    startSession,
    isBusy,
    error,
    clearError: useCallback(() => setError(null), []),
    hasAnyBrowserPresence,
  };
}
