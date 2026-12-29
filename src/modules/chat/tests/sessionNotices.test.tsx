import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { test, vi } from 'vitest';

import { useChatRealtimeHandlers } from '@/modules/chat/hooks/useChatRealtimeHandlers';
import { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import type { ProjectSession, ServerEvent } from '@/shared/types';

/**
 * The server announces goals, secret requests, compactions, guest proposals and
 * continued turns with the session's id, for the cards around the transcript.
 * They are not transcript rows and have no row id: stored as one, they made the
 * next merge throw, and the open conversation showed nothing new until a reload.
 */

const SESSION_ID = 'viewed-session';

const renderChat = () => {
  let listener: (event: ServerEvent) => void = () => {};
  const { result } = renderHook(() => {
    const sessionStore = useSessionStore();
    useChatRealtimeHandlers({
      isActive: true,
      subscribe: (fn) => {
        listener = fn;
        return () => {};
      },
      provider: 'claude',
      selectedSession: { id: SESSION_ID } as ProjectSession,
      currentSessionId: SESSION_ID,
      setTokenBudget: vi.fn(),
      pendingPermissionRequests: [],
      setPendingPermissionRequests: vi.fn(),
      lastSeqRef: { current: new Map() },
      statusCheckSentAtRef: { current: new Map() },
      requestLatestMessages: vi.fn(),
      sessionStore,
    });
    return sessionStore;
  });

  return {
    receive: (event: Record<string, unknown>) => act(() => listener({ sessionId: SESSION_ID, ...event })),
    shown: () => result.current.getMessages(SESSION_ID).map((message) => message.content),
  };
};

const reply = (id: string, content: string) => ({
  id, kind: 'text', role: 'assistant', provider: 'claude', content, timestamp: '2026-12-22T01:00:00.000Z',
});

test.each([
  ['session_goal_updated', { goal: { status: 'active' } }],
  ['secret_request_created', { request: { id: 'secret-1' } }],
  ['secret_request_resolved', { requestId: 'secret-1', status: 'submitted' }],
  ['guest_proposal_updated', { proposal: { id: 'proposal-1' } }],
  ['background_compaction_updated', { compaction: { status: 'running' } }],
  ['restart_continuation_updated', { record: { status: 'resumed' } }],
  ['quota_auto_continue_updated', { state: { status: 'waiting_reset', enabled: true } }],
])('replies keep appearing after a %s notice', (kind, fields) => {
  const { receive, shown } = renderChat();
  receive(reply('reply-1', 'before'));
  receive({ kind, timestamp: '2026-12-22T01:00:01.000Z', ...fields });
  receive({ ...reply('reply-2', 'after'), timestamp: '2026-12-22T01:00:02.000Z' });

  assert.deepEqual(shown(), ['before', 'after']);
});
