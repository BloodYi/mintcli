/**
 * Session-keyed message store.
 *
 * Holds per-session state in a Map keyed by sessionId.
 * Session switch = change activeSessionId pointer. No clearing. Old data stays.
 * WebSocket handler = store.appendRealtime(msg.sessionId, msg). One line.
 * No localStorage for messages. Backend JSONL is the source of truth.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { api } from '@/shared/api';
import { wasSentAhead } from '@/shared/sentAhead';
import { CHAT_TRANSPORT_RESUMED, SESSION_MESSAGES_PAGE_SIZE } from '@/shared/constants';
import type { LLMProvider, NormalizedMessage, TextDeltaEvent } from '@/shared/types';
import { keepMessageKey } from '@/modules/chat/utils/messageKeys';
import { removeOptimisticUserEchoes } from '@/modules/chat/utils/sessionMessageReconciliation';
import {
  hasReachedCachedTailTimeBoundary,
  mergeLatestServerPage,
  mergeOlderServerPage,
  planLatestPageBridge,
  resolveLatestPagePagination,
} from '@/modules/chat/utils/sessionMessagePagination';
import type { SessionMessagesRequestOptions } from '@/modules/chat/utils/sessionMessagePagination';

// ─── NormalizedMessage (mirrors server/adapters/types.js) ────────────────────


// ─── Per-session slot ────────────────────────────────────────────────────────

export type SessionStatus = 'idle' | 'loading' | 'streaming' | 'error';

export type SessionSlot = {
  serverMessages: NormalizedMessage[];
  realtimeMessages: NormalizedMessage[];
  merged: NormalizedMessage[];
  /** @internal Cache-invalidation refs for computeMerged */
  _lastServerRef: NormalizedMessage[];
  _lastRealtimeRef: NormalizedMessage[];
  /**
   * @internal Serializes history reads for this session so an older-page
   * request calculates its offset after any latest-page refresh completes.
   */
  _historyMutationQueue: Promise<void>;
  status: SessionStatus;
  fetchedAt: number;
  total: number;
  hasMore: boolean;
  offset: number;
  tokenUsage: unknown;
  /** The opening page was asked for at startup, before this tab subscribed to the session's live events. */
  sentAhead?: boolean;
};

const EMPTY: NormalizedMessage[] = [];
const SESSION_HISTORY_REQUEST_TIMEOUT_MS = 30_000;

function createEmptySlot(): SessionSlot {
  return {
    serverMessages: EMPTY,
    realtimeMessages: EMPTY,
    merged: EMPTY,
    _lastServerRef: EMPTY,
    _lastRealtimeRef: EMPTY,
    status: 'idle',
    fetchedAt: 0,
    total: 0,
    hasMore: false,
    offset: 0,
    // `undefined` means "no page has reported usage for this session yet", and
    // every consumer distinguishes that from a reported `null`. Initialising it
    // to `null` made the two indistinguishable, so a provider whose history
    // payload carries no usage looked like one reporting zero — and every
    // history refresh overwrote the value fetched from the token-usage
    // endpoint with it.
    tokenUsage: undefined,
    _historyMutationQueue: Promise.resolve(),
  };
}

type SessionHistoryPage = {
  messages: NormalizedMessage[];
  total: number;
  hasMore: boolean;
  tokenUsage?: unknown;
  sentAhead: boolean;
};

function enqueueHistoryMutation<T>(
  slot: SessionSlot,
  operation: () => Promise<T>,
): Promise<T> {
  const result = slot._historyMutationQueue.then(operation);
  slot._historyMutationQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

async function requestSessionHistoryPage(
  sessionId: string,
  options: SessionMessagesRequestOptions,
  signal?: AbortSignal,
  timeoutMs = SESSION_HISTORY_REQUEST_TIMEOUT_MS,
): Promise<SessionHistoryPage> {
  // Keep the slot's position in the mutation queue, but discard the old
  // transport after suspension. Even a hung body reader must release the queue.
  for (let attempt = 0; ; attempt++) {
    if (signal?.aborted) throw signal.reason;
    const controller = new AbortController();
    const cancel = () => controller.abort();
    let resumed = false;
    const restart = () => { resumed = true; cancel(); };
    const timer = setTimeout(cancel, timeoutMs);
    signal?.addEventListener('abort', cancel, { once: true });
    window.addEventListener(CHAT_TRANSPORT_RESUMED, restart, { once: true });
    try {
      const cancelled = new Promise<never>((_, reject) => {
        controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
      });
      return await Promise.race([readHistoryPage(sessionId, options, controller.signal), cancelled]);
    } catch (error) {
      if (!resumed || signal?.aborted || attempt > 0) throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      window.removeEventListener(CHAT_TRANSPORT_RESUMED, restart);
    }
  }
}

async function readHistoryPage(
  sessionId: string,
  options: SessionMessagesRequestOptions,
  signal: AbortSignal,
): Promise<SessionHistoryPage> {
  const response = await api.providers.sessionMessages(sessionId, options, { signal });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);

  const body = await response.json();
  const data = body?.data ?? body;
  if (!Array.isArray(data?.messages)) throw new Error('Invalid session history response');
  const messages: NormalizedMessage[] = data.messages;

  return {
    messages,
    total: typeof data.total === 'number' ? data.total : messages.length,
    hasMore: Boolean(data.hasMore),
    sentAhead: wasSentAhead(response),
    ...(
      data && typeof data === 'object' && 'tokenUsage' in data
        ? { tokenUsage: data.tokenUsage }
        : {}
    ),
  };
}

/**
 * Compute merged messages: server + realtime, deduped by id and adjacent
 * assistant echo (same trimmed text), so finalized stream rows do not stack
 * on top of the persisted copy before realtime is cleared.
 */
function readMessageTime(m: NormalizedMessage): number | null {
  const time = Date.parse(m.timestamp);
  return Number.isFinite(time) ? time : null;
}

// A browser-generated row follows the rows already on screen even if the
// device clock trails the provider. Keep provider timestamps untouched.
function afterVisibleTail(timestamp: string, previous?: NormalizedMessage): string {
  if (!previous) return timestamp;
  return Date.parse(timestamp) < Date.parse(previous.timestamp) ? previous.timestamp : timestamp;
}

function compareMessagesChronologically(a: NormalizedMessage, b: NormalizedMessage): number {
  const timeA = readMessageTime(a) ?? 0;
  const timeB = readMessageTime(b) ?? 0;
  if (timeA !== timeB) {
    return timeA - timeB;
  }
  return 0;
}

/**
 * The time a row sorts by, which is its own except for one case.
 *
 * The optimistic echo of an edited message is the row whose clock cannot be
 * trusted against the rows around it. Providers that rewind by branching —
 * Codex has no way to resume a transcript partway, so an edit copies the kept
 * history into a new one — write the copy with the timestamps of the copy. So
 * every turn that survived the cut comes back from the next refresh stamped a
 * moment *after* the replacement was typed, and the message the user just sent
 * jumps to the top of the conversation.
 *
 * A replacement is by definition the newest thing in the conversation, so it
 * is sorted as such instead of by what the clock said when it was typed.
 */
function readSortTime(message: NormalizedMessage, replacementFloor: number): number {
  const time = readMessageTime(message) ?? 0;
  return message.replacesAnchorId ? Math.max(time, replacementFloor) : time;
}

/**
 * Count how many user turns precede `message` in a chronologically merged view
 * of server + realtime rows. Used to match a realtime row to the correct turn
 * on disk when several turns share identical assistant text.
 */
function getUserTurnOrdinalBefore(
  message: NormalizedMessage,
  chronologicalMessages: NormalizedMessage[],
): number {
  const messageTime = readMessageTime(message);
  let userCount = 0;

  for (const candidate of chronologicalMessages) {
    if (candidate.id === message.id) {
      break;
    }

    const candidateTime = readMessageTime(candidate);
    if (
      messageTime !== null
      && candidateTime !== null
      && candidateTime > messageTime
    ) {
      break;
    }

    if (candidate.kind === 'text' && candidate.role === 'user') {
      userCount++;
    }
  }

  return Math.max(0, userCount - 1);
}

function findServerTurnRangeByOrdinal(
  serverMessages: NormalizedMessage[],
  turnOrdinal: number,
): { start: number; end: number } | null {
  let userCount = -1;
  let start = -1;

  for (let index = 0; index < serverMessages.length; index++) {
    const message = serverMessages[index];
    if (message.kind === 'text' && message.role === 'user') {
      userCount++;
      if (userCount === turnOrdinal) {
        start = index;
        break;
      }
    }
  }

  if (start < 0) {
    return null;
  }

  let end = serverMessages.length;
  for (let index = start + 1; index < serverMessages.length; index++) {
    if (serverMessages[index].kind === 'text' && serverMessages[index].role === 'user') {
      end = index;
      break;
    }
  }

  return { start, end };
}

/**
 * The saved copy of a live reply, or of the beginning of one that was cut off,
 * where the two have different ids. Looked for only in the turn the live row
 * belongs to, because two turns may well have the same answer.
 */
function findSavedCopyInSameTurn(
  message: NormalizedMessage,
  serverMessages: NormalizedMessage[],
  chronologicalMessages: NormalizedMessage[],
): NormalizedMessage | undefined {
  const liveText = (message.content || '').trim();
  if (!liveText) {
    return undefined;
  }

  const turnOrdinal = getUserTurnOrdinalBefore(message, chronologicalMessages);
  const turnRange = findServerTurnRangeByOrdinal(serverMessages, turnOrdinal);
  if (!turnRange) {
    return undefined;
  }

  return serverMessages
    .slice(turnRange.start + 1, turnRange.end)
    .find((serverMessage) => {
      const isSameKind = message.kind === 'thinking'
        ? serverMessage.kind === 'thinking'
        : serverMessage.kind === 'text' && serverMessage.role === 'assistant';
      const savedText = (serverMessage.content || '').trim();
      return isSameKind && (message.isCutOff ? savedText.startsWith(liveText) : savedText === liveText);
    });
}

/**
 * After `finalizeStreaming`, the client holds a synthetic assistant `text` row
 * while the sessions API soon returns the same reply with a different id.
 * Those sit back-to-back in merged order and look like duplicate bubbles until
 * A persisted-tail refresh reconciles realtime. Collapse same-text assistant rows and
 * stream_placeholder → text when content matches.
 */
function dedupeAdjacentAssistantEchoes(merged: NormalizedMessage[]): NormalizedMessage[] {
  // Most transcripts have no echoes. Share the immutable source array until
  // the first actual replacement or removal, preserving raw pagination rows.
  let out: NormalizedMessage[] | undefined;
  for (let index = 1; index < merged.length; index++) {
    const m = merged[index];
    const prev = out ? out[out.length - 1] : merged[index - 1];
    if (m.kind === 'text' && m.role === 'assistant'
      && (prev.kind === 'stream_delta' || (prev.kind === 'text' && prev.role === 'assistant'))) {
      const text = (m.content || '').trim();
      if (text && text === (prev.content || '').trim()) {
        out ??= merged.slice(0, index);
        if (prev.kind === 'stream_delta') out[out.length - 1] = m;
        continue;
      }
    }
    out?.push(m);
  }
  return out ?? merged;
}

// History can capture a step mid-stream. Keep newer live text in that
// same position until persistence catches up, even across a tail refresh.
function preferLiveSnapshot(saved: NormalizedMessage, live: NormalizedMessage): boolean {
  if (!saved.isStreaming || saved.kind !== live.kind) return false;
  if (live.kind !== 'thinking' && !(live.kind === 'text' && live.role === 'assistant')) return false;
  const previous = saved.content ?? '';
  const next = live.content ?? '';
  return !live.isStreaming || (next.length > previous.length && next.startsWith(previous));
}

/**
 * After a server refresh, drop only the realtime rows the persisted transcript
 * already owns. Anything not yet on disk (common right after `complete`, while
 * JSONL indexing lags) stays in `realtimeMessages` so the chat pane never
 * flashes the empty "Continue your conversation" state.
 */
function pruneRealtimeSupersededByServer(
  serverMessages: NormalizedMessage[],
  realtimeMessages: NormalizedMessage[],
): NormalizedMessage[] {
  if (realtimeMessages.length === 0) {
    return realtimeMessages;
  }

  const savedById = new Map(serverMessages.map(message => [message.id, message]));
  const reconciledRealtimeMessages = removeOptimisticUserEchoes(serverMessages, realtimeMessages);

  // All assistant rows in this reconciliation share the same turn order.
  let chronologicalMessages: NormalizedMessage[] | undefined;
  const isSavedReply = (message: NormalizedMessage): boolean => {
    // A prompt that is live and saved under one id is one turn, not two.
    chronologicalMessages ??= [...serverMessages, ...reconciledRealtimeMessages.filter((row) => !savedById.has(row.id))]
      .sort(compareMessagesChronologically);
    const saved = findSavedCopyInSameTurn(message, serverMessages, chronologicalMessages);
    if (saved) keepMessageKey(saved.id, message.id);
    return saved !== undefined;
  };

  // Codex counts its live steps itself, so their ids never match the saved
  // ones and each command stayed on screen twice. Its transcript is written in
  // order: once a reply is in there, so is every step before that reply.
  let lastSavedCodexReply = reconciledRealtimeMessages.length - 1;
  while (lastSavedCodexReply >= 0) {
    const message = reconciledRealtimeMessages[lastSavedCodexReply];
    if (message.provider === 'codex' && message.kind === 'text' && message.role === 'assistant' && isSavedReply(message)) break;
    lastSavedCodexReply -= 1;
  }

  return reconciledRealtimeMessages.filter((message, index) => {
    const saved = savedById.get(message.id);
    if (saved) return preferLiveSnapshot(saved, message);

    if (message.isCutOff || message.kind === 'stream_delta' || message.id === `__streaming_${message.sessionId}`
      || (message.kind === 'text' && message.role === 'assistant')) {
      return !isSavedReply(message);
    }

    if (index < lastSavedCodexReply && message.provider === 'codex'
      && (message.kind === 'tool_use' || message.kind === 'tool_result' || message.kind === 'thinking')) {
      return false;
    }

    if (message.kind === 'text' && message.role === 'user') {
      return true;
    }

    if (message.kind === 'tool_use' && message.toolId) {
      if (serverMessages.some((serverMessage) => serverMessage.kind === 'tool_use' && serverMessage.toolId === message.toolId)) {
        return false;
      }
    }

    return true;
  });
}

function computeMerged(server: NormalizedMessage[], realtime: NormalizedMessage[]): NormalizedMessage[] {
  if (realtime.length === 0) {
    return dedupeAdjacentAssistantEchoes(server);
  }
  if (server.length === 0) {
    return dedupeAdjacentAssistantEchoes(realtime);
  }

  const savedIndex = new Map(server.map((message, index) => [message.id, index]));
  let visible = server;
  const extra = removeOptimisticUserEchoes(server, realtime).filter(message => {
    const index = savedIndex.get(message.id);
    if (index === undefined) return true;
    if (preferLiveSnapshot(server[index], message)) {
      if (visible === server) visible = server.slice();
      visible[index] = message;
    }
    return false;
  });

  if (extra.length === 0) return dedupeAdjacentAssistantEchoes(visible);

  // Interleave by timestamp so live rows stay with their turn instead of
  // piling up at the bottom after every refresh. Sorting is stable and the
  // live rows come second, so a replacement that ties with the newest server
  // row still lands after it.
  const newestServerTime = server.reduce(
    (newest, message) => Math.max(newest, readMessageTime(message) ?? 0),
    0,
  );
  return dedupeAdjacentAssistantEchoes(
    [...visible, ...extra].sort(
      (a, b) => readSortTime(a, newestServerTime) - readSortTime(b, newestServerTime),
    ),
  );
}

/**
 * Recompute slot.merged only when the input arrays have actually changed
 * (by reference). Returns true if merged was recomputed.
 */
function recomputeMergedIfNeeded(slot: SessionSlot): boolean {
  if (slot.serverMessages === slot._lastServerRef && slot.realtimeMessages === slot._lastRealtimeRef) {
    return false;
  }
  slot._lastServerRef = slot.serverMessages;
  slot._lastRealtimeRef = slot.realtimeMessages;
  slot.merged = computeMerged(slot.serverMessages, slot.realtimeMessages);
  return true;
}

type LatestHistoryRefreshResult = {
  applied: boolean;
  changed: boolean;
  deferred: boolean;
};

type CanRequestHistory = () => boolean;

// Token usage is JSON response data, so compare its serialized value instead
// of treating each freshly parsed response object as a state change.
function hasEquivalentTokenUsage(left: unknown, right: unknown): boolean {
  return Object.is(left, right) || JSON.stringify(left) === JSON.stringify(right);
}

function olderPagePrecedesCachedHistory(
  olderMessages: NormalizedMessage[],
  cachedMessages: NormalizedMessage[],
): boolean {
  const olderNewest = olderMessages[olderMessages.length - 1];
  const cachedOldest = cachedMessages[0];
  if (!olderNewest || !cachedOldest) return true;

  const olderTime = readMessageTime(olderNewest);
  const cachedTime = readMessageTime(cachedOldest);
  return olderTime === null || cachedTime === null || olderTime <= cachedTime;
}

/**
 * Fetches and atomically applies a bounded persisted-tail reconciliation.
 * Every request is finite. Claude/Codex bridge discovery may use more than one
 * bounded chunk because their response `total` omits paginated tool results.
 */
async function refreshLatestSlotFromServer(
  sessionId: string,
  slot: SessionSlot,
  limit: number,
  canRequest: CanRequestHistory = () => true,
): Promise<LatestHistoryRefreshResult> {
  if (!canRequest()) {
    return { applied: false, changed: false, deferred: true };
  }

  const previousServerMessages = slot.serverMessages;
  const previousTotal = slot.total;
  const previousHasMore = slot.hasMore;
  const latestPage = await requestSessionHistoryPage(sessionId, {
    limit,
    offset: 0,
  });

  let nextServerMessages: NormalizedMessage[] | null = null;
  let nextHasMore = previousHasMore;

  // A page with no older rows is the complete authoritative transcript. This
  // also removes cached rows after a provider-side truncation.
  if (!latestPage.hasMore) {
    nextServerMessages = latestPage.messages;
    nextHasMore = false;
  } else if (previousServerMessages.length === 0) {
    nextServerMessages = latestPage.messages;
    nextHasMore = true;
  } else {
    let fetchedWindow = latestPage.messages;
    let oldestFetchedPage = latestPage;
    let bridgeRowsFetched = 0;
    let reachedStartOfHistory = false;
    let mergedPage = mergeLatestServerPage(previousServerMessages, fetchedWindow);

    while (
      mergedPage.overlapLength === 0
      && !hasReachedCachedTailTimeBoundary(previousServerMessages, fetchedWindow)
    ) {
      const bridgeRequest = planLatestPageBridge(
        previousServerMessages,
        latestPage.messages,
        previousTotal,
        latestPage.total,
        bridgeRowsFetched,
      );
      if (!bridgeRequest) break;
      if (!canRequest()) {
        return { applied: false, changed: false, deferred: true };
      }

      const bridgePage = await requestSessionHistoryPage(sessionId, bridgeRequest);
      if (bridgePage.total !== latestPage.total) {
        console.warn(`[SessionStore] History changed while bridging ${sessionId}; retaining cached suffix.`);
        return { applied: false, changed: false, deferred: false };
      }
      if (bridgePage.messages.length === 0) break;

      const bridgeMerge = mergeOlderServerPage(fetchedWindow, bridgePage.messages);
      if (
        bridgeMerge.overlapLength > 0
        || !olderPagePrecedesCachedHistory(bridgePage.messages, fetchedWindow)
      ) {
        console.warn(`[SessionStore] History shifted while bridging ${sessionId}; retaining cached suffix.`);
        return { applied: false, changed: false, deferred: false };
      }

      fetchedWindow = bridgeMerge.messages;
      oldestFetchedPage = bridgePage;
      bridgeRowsFetched += bridgePage.messages.length;
      mergedPage = mergeLatestServerPage(previousServerMessages, fetchedWindow);

      if (!bridgePage.hasMore) {
        reachedStartOfHistory = true;
        break;
      }
    }

    if (reachedStartOfHistory) {
      nextServerMessages = fetchedWindow;
      nextHasMore = false;
    } else if (mergedPage.overlapLength > 0) {
      nextServerMessages = mergedPage.messages;
      nextHasMore = resolveLatestPagePagination(
        previousServerMessages.length,
        nextServerMessages.length,
        previousHasMore,
        oldestFetchedPage.hasMore,
      ).hasMore;
    }
  }

  let changed = false;
  if (
    latestPage.tokenUsage !== undefined
    && !hasEquivalentTokenUsage(latestPage.tokenUsage, slot.tokenUsage)
  ) {
    slot.tokenUsage = latestPage.tokenUsage;
    changed = true;
  }

  if (!nextServerMessages) {
    console.warn(`[SessionStore] Could not bridge latest history for ${sessionId}; retaining cached suffix.`);
    return { applied: false, changed, deferred: false };
  }

  if (slot.status === 'error') slot.status = 'idle';
  slot.serverMessages = nextServerMessages;
  slot.total = latestPage.total;
  slot.offset = nextServerMessages.length;
  slot.hasMore = nextHasMore;
  slot.fetchedAt = Date.now();
  slot.realtimeMessages = pruneRealtimeSupersededByServer(
    slot.serverMessages,
    slot.realtimeMessages,
  );
  recomputeMergedIfNeeded(slot);

  return { applied: true, changed: true, deferred: false };
}

// ─── Stale threshold ─────────────────────────────────────────────────────────

const STALE_THRESHOLD_MS = 30_000;

const MAX_REALTIME_MESSAGES = 500;

// ─── Hook ────────────────────────────────────────────────────────────────────

export function useSessionStore() {
  const storeRef = useRef(new Map<string, SessionSlot>());
  const activeSessionIdRef = useRef<string | null>(null);
  // Bump to force re-render — only when the active session's data changes.
  // Session ids are stable for the whole conversation lifetime (the backend
  // allocates them before the first send), so slots are keyed directly with
  // no alias/redirect indirection.
  const [, setTick] = useState(0);
  const notify = useCallback((sessionId: string) => {
    if (sessionId === activeSessionIdRef.current) {
      setTick(n => n + 1);
    }
  }, []);

  const setActiveSession = useCallback((sessionId: string | null) => {
    activeSessionIdRef.current = sessionId;
  }, []);

  const getSlot = useCallback((sessionId: string): SessionSlot => {
    const store = storeRef.current;
    if (!store.has(sessionId)) {
      store.set(sessionId, createEmptySlot());
    }
    return store.get(sessionId)!;
  }, []);

  /**
   * Fetch messages from the provider sessions endpoint and populate serverMessages.
   *
   * Provider and project metadata are resolved server-side from `sessionId`.
   * The endpoint returns the standard `{ success, data }` envelope.
   */
  const fetchFromServer = useCallback(async (
    sessionId: string,
    opts: {
      limit?: number | null;
      offset?: number;
      signal?: AbortSignal;
      timeoutMs?: number;
      canRequest?: CanRequestHistory;
    } = {},
  ) => {
    const slot = getSlot(sessionId);
    slot.status = 'loading';
    notify(sessionId);

    return enqueueHistoryMutation(slot, async () => {
      const { canRequest = () => true, signal, timeoutMs, ...requestOptions } = opts;
      if (signal?.aborted || !canRequest()) {
        slot.status = 'idle';
        notify(sessionId);
        return null;
      }

      try {
        const data = await requestSessionHistoryPage(sessionId, requestOptions, signal, timeoutMs);
        if (signal?.aborted) {
          slot.status = 'idle';
          notify(sessionId);
          return null;
        }
        slot.sentAhead = data.sentAhead;
        slot.serverMessages = data.messages;
        slot.total = data.total;
        slot.hasMore = data.hasMore;
        slot.offset = (requestOptions.offset ?? 0) + data.messages.length;
        slot.fetchedAt = Date.now();
        slot.status = 'idle';
        slot.realtimeMessages = pruneRealtimeSupersededByServer(
          slot.serverMessages,
          slot.realtimeMessages,
        );
        recomputeMergedIfNeeded(slot);
        if (data.tokenUsage !== undefined) {
          slot.tokenUsage = data.tokenUsage;
        }

        notify(sessionId);
        return slot;
      } catch (error) {
        if (signal?.aborted) {
          slot.status = 'idle';
          notify(sessionId);
          return null;
        }
        console.error(`[SessionStore] fetch failed for ${sessionId}:`, error);
        slot.status = 'error';
        notify(sessionId);
        return slot;
      }
    });
  }, [getSlot, notify]);

  /**
   * Load older (paginated) messages and prepend to serverMessages.
   */
  const fetchMore = useCallback(async (
    sessionId: string,
    opts: {
      limit?: number;
      beforePrepend?: () => void;
      canRequest?: CanRequestHistory;
    } = {},
  ) => {
    const slot = getSlot(sessionId);
    return enqueueHistoryMutation(slot, async () => {
      let prependedCount = 0;
      let changed = false;
      const canRequest = opts.canRequest ?? (() => true);
      if (!slot.hasMore || !canRequest()) return { slot, prependedCount };

      try {
        // A tail-relative offset can shift while JSONL is still growing. One
        // bounded latest-page reconciliation realigns the cache, after which
        // the older-page request is retried once with the new raw-row offset.
        for (let attempt = 0; attempt < 2 && slot.hasMore; attempt++) {
          if (!canRequest()) break;

          const cachedMessages = slot.serverMessages;
          const expectedTotal = slot.total;
          const data = await requestSessionHistoryPage(sessionId, {
            limit: opts.limit ?? SESSION_MESSAGES_PAGE_SIZE,
            offset: slot.offset,
          });
          if (!canRequest()) break;
          const olderMerge = mergeOlderServerPage(cachedMessages, data.messages);
          const shiftedWhileFetching = (
            data.total !== expectedTotal
            || olderMerge.overlapLength > 0
            || (attempt === 0 && !olderPagePrecedesCachedHistory(data.messages, cachedMessages))
          );

          if (shiftedWhileFetching) {
            if (attempt > 0 || !canRequest()) break;
            const latestResult = await refreshLatestSlotFromServer(
              sessionId,
              slot,
              SESSION_MESSAGES_PAGE_SIZE,
              canRequest,
            );
            changed = changed || latestResult.changed;
            if (!latestResult.applied) break;
            continue;
          }

          if (olderMerge.prependedCount && canRequest()) opts.beforePrepend?.();
          slot.serverMessages = olderMerge.messages;
          slot.hasMore = data.hasMore;
          slot.total = data.total;
          slot.offset = slot.serverMessages.length;
          prependedCount = olderMerge.prependedCount;
          if (data.tokenUsage !== undefined) {
            slot.tokenUsage = data.tokenUsage;
          }
          recomputeMergedIfNeeded(slot);
          changed = true;
          break;
        }

        if (changed) notify(sessionId);
        return { slot, prependedCount };
      } catch (error) {
        console.error(`[SessionStore] fetchMore failed for ${sessionId}:`, error);
        if (changed) notify(sessionId);
        return { slot, prependedCount };
      }
    });
  }, [getSlot, notify]);

  /**
   * Append a realtime (WebSocket) message to the correct session slot.
   * This works regardless of which session is actively viewed.
   */
  /**
   * Drops the message carrying `anchorId` and everything after it.
   *
   * Sent when an already-sent message is edited: the replacement streams in
   * from the provider, so the rows it supersedes have to go first or the
   * transcript shows the question twice. Runs on every subscribed client, not
   * just the one that made the edit.
   */
  const truncateAt = useCallback((sessionId: string, anchorId: string) => {
    const slot = storeRef.current.get(sessionId);
    if (!slot) return;

    const cutIndex = slot.serverMessages.findIndex(
      (message) => message.transcriptAnchorId === anchorId,
    );
    if (cutIndex < 0) return;

    slot.serverMessages = slot.serverMessages.slice(0, cutIndex);
    // Anything already streamed belonged to the turn being replaced — except
    // the replacement itself. The client that made the edit appends its
    // optimistic echo before the server acknowledges, so clearing live rows
    // outright took the message the user had just sent with it, and it only
    // came back when the run finished and the transcript was re-read.
    // Only the last one: a send that was refused leaves its echo behind, so a
    // second attempt at the same message would otherwise survive the cut
    // alongside the abandoned first and show the user both.
    const replacements = slot.realtimeMessages.filter(
      (message) => message.replacesAnchorId === anchorId,
    );
    slot.realtimeMessages = replacements.length > 0
      // Stamped here because this is the only place that knows how much of the
      // conversation survived, which is what tells the echo apart from the
      // turns it now sits after.
      ? [{ ...replacements[replacements.length - 1], replacesAfterRowCount: cutIndex }]
      : EMPTY;
    // `total` counts what the server would serve; it is about to be re-fetched
    // anyway, but leaving it high makes the pager offer pages that do not exist.
    slot.total = slot.serverMessages.length;
    slot.offset = slot.serverMessages.length;
    recomputeMergedIfNeeded(slot);
    notify(sessionId);
  }, [notify]);

  const appendRealtime = useCallback((sessionId: string, msg: NormalizedMessage) => {
    const slot = getSlot(sessionId);
    let normalizedMessage =
      msg.sessionId === sessionId
        ? msg
        : { ...msg, sessionId };
    const isUser = normalizedMessage.kind === 'text' && normalizedMessage.role === 'user';
    const isPromptEcho = isUser && !normalizedMessage.transcriptAnchorId
      && normalizedMessage.id.startsWith('local_');
    // The server echoes the prompts it sends itself, stamped with its own clock.
    const isOptimisticUser = isPromptEcho && normalizedMessage.seq === undefined;
    const isConfirmedAgyUser = isUser && normalizedMessage.provider === 'antigravity'
      && Boolean(normalizedMessage.transcriptAnchorId);
    // Native snapshots and replayed events replace the same logical row.
    const existingIndex = slot.realtimeMessages.findIndex((message) => message.id === normalizedMessage.id
      || message.id === normalizedMessage.replacesRowId
      || (isConfirmedAgyUser && message.id === `local_${normalizedMessage.id}`));
    if (normalizedMessage.replacesRowId && existingIndex >= 0) {
      keepMessageKey(normalizedMessage.id, slot.realtimeMessages[existingIndex].id);
    }
    if (isPromptEcho) {
      const confirmedId = normalizedMessage.id.slice('local_'.length);
      // A new chat can defer the optimistic insert until after the live or saved acknowledgement.
      if (slot.realtimeMessages.some((message) => message.id === confirmedId)
        || slot.serverMessages.some((message) => message.id === confirmedId)) {
        return;
      }
    }
    if (isOptimisticUser) {
      normalizedMessage = {
        ...normalizedMessage,
        timestamp: afterVisibleTail(normalizedMessage.timestamp, slot.merged[slot.merged.length - 1]),
      };
      // Providers such as Codex assign their own user IDs. Only a new history row can
      // retire the echo by matching its content in that case.
      if (!normalizedMessage.replacesAnchorId) {
        for (let index = slot.serverMessages.length - 1; index >= 0; index--) {
          const saved = slot.serverMessages[index];
          if (saved.kind === 'text' && saved.role === 'user') {
            normalizedMessage = {
              ...normalizedMessage,
              afterServerMessage: { id: saved.id, timestamp: saved.timestamp },
            };
            break;
          }
        }
      }
    }
    let updated = existingIndex < 0 ? [...slot.realtimeMessages, normalizedMessage]
      : slot.realtimeMessages.map((message, index) => index === existingIndex ? normalizedMessage : message);
    if (isConfirmedAgyUser && slot.serverMessages.length === 0
      && slot.realtimeMessages[existingIndex]?.id !== normalizedMessage.id) {
      // A live follow-up reply can reach another tab before the bridge acknowledges the user row.
      updated.splice(existingIndex < 0 ? updated.length - 1 : existingIndex, 1);
      const laterIndex = updated.findIndex(
        (message) => compareMessagesChronologically(normalizedMessage, message) < 0,
      );
      updated.splice(laterIndex < 0 ? updated.length : laterIndex, 0, normalizedMessage);
    }
    if (updated.length > MAX_REALTIME_MESSAGES) {
      updated = updated.slice(-MAX_REALTIME_MESSAGES);
    }
    slot.realtimeMessages = updated;
    recomputeMergedIfNeeded(slot);
    notify(sessionId);
  }, [getSlot, notify]);

  /**
   * Adds a piece to a reply or a thought that is still being written. The first
   * piece makes the row, and the complete row takes its place at the end.
   */
  const appendTextDelta = useCallback((sessionId: string, delta: TextDeltaEvent) => {
    const slot = getSlot(sessionId);
    const isRow = (message: NormalizedMessage) => message.id === delta.rowId;
    // The history may know the row too, where a provider saves it while writing.
    const row = slot.realtimeMessages.find(isRow) ?? slot.serverMessages.find(isRow);
    const written = row?.content ?? '';
    if (delta.offset > written.length) {
      // This page joined in the middle, so the beginning is missing. The
      // complete row brings it.
      return;
    }

    appendRealtime(sessionId, {
      id: delta.rowId,
      sessionId,
      provider: delta.provider,
      timestamp: row?.timestamp ?? delta.timestamp,
      kind: delta.rowKind,
      ...(delta.rowKind === 'text' ? { role: 'assistant' as const } : {}),
      content: written.slice(0, delta.offset) + delta.content,
      isStreaming: true,
      model: delta.model,
      parentToolUseId: delta.parentToolUseId,
    });
  }, [appendRealtime, getSlot]);

  /**
   * Refreshes only the persisted tail and stitches it onto the contiguous
   * cached suffix. Large turns request a small offset bridge rather than the
   * whole transcript, and the final state is applied atomically.
   */
  const refreshLatestFromServer = useCallback(async (
    sessionId: string,
    opts: {
      limit?: number;
      canRequest?: CanRequestHistory;
    } = {},
  ) => {
    const slot = getSlot(sessionId);

    return enqueueHistoryMutation(slot, async () => {
      try {
        const result = await refreshLatestSlotFromServer(
          sessionId,
          slot,
          opts.limit ?? SESSION_MESSAGES_PAGE_SIZE,
          opts.canRequest,
        );
        if (result.changed) notify(sessionId);
        return { slot, ...result };
      } catch (error) {
        console.error(`[SessionStore] latest refresh failed for ${sessionId}:`, error);
        return { slot, applied: false, changed: false, deferred: false };
      }
    });
  }, [getSlot, notify]);

  /**
   * Check if a session's data is stale (>30s old).
   */
  const isStale = useCallback((sessionId: string) => {
    const slot = storeRef.current.get(sessionId);
    if (!slot) return true;
    return Date.now() - slot.fetchedAt > STALE_THRESHOLD_MS;
  }, []);

  /**
   * Update or create a streaming message (accumulated text so far).
   * Uses a well-known ID so subsequent calls replace the same message.
   */
  const updateStreaming = useCallback((sessionId: string, accumulatedText: string, msgProvider: LLMProvider) => {
    const slot = getSlot(sessionId);
    const streamId = `__streaming_${sessionId}`;
    const idx = slot.realtimeMessages.findIndex(m => m.id === streamId);
    const msg: NormalizedMessage = {
      id: streamId,
      sessionId,
      timestamp: idx >= 0 ? slot.realtimeMessages[idx].timestamp : afterVisibleTail(new Date().toISOString(), slot.merged[slot.merged.length - 1]),
      provider: msgProvider,
      kind: 'stream_delta',
      content: accumulatedText,
    };
    if (idx >= 0) {
      slot.realtimeMessages = [...slot.realtimeMessages];
      slot.realtimeMessages[idx] = msg;
    } else {
      slot.realtimeMessages = [...slot.realtimeMessages, msg];
    }
    recomputeMergedIfNeeded(slot);
    notify(sessionId);
  }, [getSlot, notify]);

  // Buffer only unpainted deltas. Navigation flushes them without ending a run.
  const pendingStreams = useRef(new Map<string, { text: string; provider: LLMProvider; timer: number }>());
  useEffect(() => {
    const pending = pendingStreams.current;
    return () => {
      for (const stream of pending.values()) window.clearTimeout(stream.timer);
      pending.clear();
    };
  }, []);

  const flushStream = useCallback((sessionId: string) => {
    const stream = pendingStreams.current.get(sessionId);
    if (!stream) return;
    window.clearTimeout(stream.timer);
    pendingStreams.current.delete(sessionId);
    const previous = getSlot(sessionId).realtimeMessages.find(row => row.id === `__streaming_${sessionId}`);
    updateStreaming(sessionId, (previous?.content ?? '') + stream.text, stream.provider);
  }, [getSlot, updateStreaming]);

  const flushStreams = useCallback(() => {
    for (const sessionId of pendingStreams.current.keys()) flushStream(sessionId);
  }, [flushStream]);

  const queueStreamDelta = useCallback((sessionId: string, text: string, provider: LLMProvider) => {
    const pending = pendingStreams.current.get(sessionId);
    if (pending) {
      pending.text += text;
      return;
    }
    pendingStreams.current.set(sessionId, {
      text, provider, timer: window.setTimeout(() => flushStream(sessionId), 100),
    });
  }, [flushStream]);

  /**
   * Finalize streaming: convert the streaming message to a regular text message.
   * The well-known streaming ID is replaced with a unique text message ID.
   * Called when the session's run is over, so a row that is still being written
   * by then never will be finished: what is there stays, unless it is saved.
   */
  const finalizeStreaming = useCallback((sessionId: string) => {
    flushStream(sessionId);
    const slot = storeRef.current.get(sessionId);
    if (!slot) return;
    if (slot.realtimeMessages.some((message) => message.isStreaming)) {
      slot.realtimeMessages = pruneRealtimeSupersededByServer(
        slot.serverMessages,
        slot.realtimeMessages.map((message) => (
          message.isStreaming ? { ...message, isStreaming: undefined, isCutOff: true } : message
        )),
      );
      recomputeMergedIfNeeded(slot);
      notify(sessionId);
    }
    const streamId = `__streaming_${sessionId}`;
    const idx = slot.realtimeMessages.findIndex(m => m.id === streamId);
    if (idx >= 0) {
      const stream = slot.realtimeMessages[idx];
      slot.realtimeMessages = [...slot.realtimeMessages];
      slot.realtimeMessages[idx] = {
        ...stream,
        id: `text_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        kind: 'text',
        role: 'assistant',
      };
      recomputeMergedIfNeeded(slot);
      notify(sessionId);
    }
  }, [flushStream, notify]);

  /**
   * Get merged messages for a session (for rendering).
   */
  const getMessages = useCallback((sessionId: string): NormalizedMessage[] => {
    return storeRef.current.get(sessionId)?.merged ?? EMPTY;
  }, []);

  /**
   * Get session slot (for status, pagination info, etc.).
   */
  const getSessionSlot = useCallback((sessionId: string): SessionSlot | undefined => {
    return storeRef.current.get(sessionId);
  }, []);

  const resetAndFetchFromServer = useCallback(async (
    sessionId: string,
    opts: {
      limit?: number | null;
      offset?: number;
      canRequest?: CanRequestHistory;
    } = {},
  ) => {
    const slot = getSlot(sessionId);
    slot.status = 'loading';
    notify(sessionId);

    return enqueueHistoryMutation(slot, async () => {
      const { canRequest = () => true, ...requestOptions } = opts;
      if (!canRequest()) {
        slot.status = 'idle';
        notify(sessionId);
        return null;
      }

      try {
        const data = await requestSessionHistoryPage(sessionId, requestOptions);
        slot.serverMessages = data.messages;
        slot.realtimeMessages = EMPTY;
        slot.total = data.total;
        slot.hasMore = data.hasMore;
        slot.offset = (requestOptions.offset ?? 0) + data.messages.length;
        slot.fetchedAt = Date.now();
        slot.status = 'idle';
        recomputeMergedIfNeeded(slot);
        if (data.tokenUsage !== undefined) {
          slot.tokenUsage = data.tokenUsage;
        }

        notify(sessionId);
        return slot;
      } catch (error) {
        console.error(`[SessionStore] reset fetch failed for ${sessionId}:`, error);
        slot.status = 'error';
        notify(sessionId);
        return slot;
      }
    });
  }, [getSlot, notify]);

  return useMemo(() => ({
    fetchFromServer,
    resetAndFetchFromServer,
    fetchMore,
    appendRealtime,
    appendTextDelta,
    truncateAt,
    refreshLatestFromServer,
    setActiveSession,
    isStale,
    updateStreaming,
    queueStreamDelta,
    flushStreams,
    finalizeStreaming,
    getMessages,
    getSessionSlot,
  }), [
    fetchFromServer, resetAndFetchFromServer, fetchMore, appendRealtime, appendTextDelta, truncateAt, refreshLatestFromServer,
    setActiveSession, isStale, updateStreaming, queueStreamDelta, flushStreams, finalizeStreaming,
    getMessages, getSessionSlot,
  ]);
}

/** Full store API returned by useSessionStore; chat hooks take it as a parameter. */
export type SessionStore = ReturnType<typeof useSessionStore>;
