import { randomUUID } from 'node:crypto';

import { sessionsDb } from '@/modules/database/index.js';
import { ChatSessionWriter } from '@/modules/websocket/services/chat-session-writer.service.js';
import { broadcastSessionUpserted } from '@/modules/websocket/services/session-upsert-broadcast.service.js';
import type {
  ChatRunEvent,
  LLMProvider,
  NormalizedMessage,
  RealtimeClientConnection,
  TextDeltaEvent,
} from '@/shared/types.js';

type ChatRunStatus = 'running' | 'completed';

/**
 * One live (or recently finished) provider run for a single app session.
 *
 * State notes — why each mutable field is essential:
 * - `providerSessionId`: the provider-native id captured mid-run. The abort
 *   handler needs it to address the provider runtime, and the DB mapping is
 *   written from it so history/resume work after the run.
 * - `status`: drives `chat_subscribed.isProcessing`, prevents double sends
 *   into the same session, and guards the synthetic-complete fallback in the
 *   chat handler (only emitted when a runtime died without completing).
 * - `lastSeq` / `events`: the per-run event log. Every live event gets a
 *   monotonically increasing `seq` and is buffered so a reconnecting client
 *   can replay exactly the events it missed via `chat.subscribe`.
 * - `unfinishedText`: the rows being written, each as one delta that says all
 *   of it so far. A tab that joins now gets these instead of every piece; the
 *   complete row takes the place of its entry.
 */
type ChatRun = {
  id: string;
  appSessionId: string;
  provider: LLMProvider;
  providerSessionId: string | null;
  status: ChatRunStatus;
  lastSeq: number;
  events: NormalizedMessage[];
  unfinishedText: Map<string, TextDeltaEvent>;
  writer: ChatSessionWriter;
  startedAt: number;
  completedAt: number | null;
};

/**
 * How long a completed run stays available for replay. Covers the window
 * between a run finishing and the client refreshing history over REST (for
 * example when the browser tab was asleep while the run completed).
 */
const COMPLETED_RUN_RETENTION_MS = 5 * 60 * 1000;

/**
 * Upper bound on buffered events per run so a very long tool-heavy run cannot
 * grow memory unbounded. When exceeded, the oldest events are dropped —
 * a reconnecting client whose `lastSeq` predates the buffer falls back to a
 * REST history refresh, which is always the authoritative source.
 */
const MAX_BUFFERED_EVENTS_PER_RUN = 5000;

/**
 * Active and recently-completed runs keyed by app session id.
 *
 * This map is the single in-memory source of truth for "is something running
 * for this session" — the chat websocket handler, abort path, and subscribe
 * path all consult it instead of asking each provider runtime individually.
 */
const runs = new Map<string, ChatRun>();
// An obsolete eviction callback would retain its entire replay buffer for five minutes.
const evictionTimers = new Map<string, ReturnType<typeof setTimeout>>();

function forgetRun(sessionId: string): void {
  const timer = evictionTimers.get(sessionId);
  if (timer !== undefined) {
    clearTimeout(timer);
    evictionTimers.delete(sessionId);
  }
  runs.delete(sessionId);
}

// Handoffs block sends without pretending to be an interruptible model run.
const sessionLocks = new Set<string>();

/**
 * The sessions each open tab shows, as its last `chat.subscribe` named them.
 *
 * A run streams to the tab that asked for it. One that no open tab asked for —
 * a scheduled message, a sub-agent's report, a follow-up sent after the page
 * was reloaded — streams to the tabs listed here, which otherwise would show a
 * busy session with nothing coming in until the turn ended.
 */
const shownSessions = new Map<RealtimeClientConnection, ReadonlySet<string>>();

// Installed by the server, so standalone gateways need no monitoring database.
let onCompleted: ((id: string) => Promise<void>) | undefined;

export type PreparedRunInjection = {
  extraMcpServers?: Record<string, {
    command: string;
    args: string[];
    env?: Record<string, string>;
  }>;
  extraEnv?: Record<string, string>;
  orchestratorAutoAllow?: boolean;
  browserUseAutoAllow?: boolean;
};

export type ChatTurnLifecycleHooks = {
  onPrepareRun?: (input: {
    sessionId: string;
    provider: LLMProvider;
    userId: string | number | null;
    permissionMode?: string;
    projectPath?: string;
    connectionId?: string;
  }) => PreparedRunInjection | null | undefined;
  onTurnStart?: (input: {
    sessionId: string;
    provider: LLMProvider;
    userId: number | null;
    command: string;
    projectPath?: string;
    isApiConnection?: boolean;
    connectionId?: string;
    /** A new draft opted in to quota recovery on the accepted first send. */
    enableQuotaAutoContinue?: boolean;
  }) => Promise<unknown> | unknown;
  onTokenBudget?: (input: {
    sessionId: string;
    provider: LLMProvider;
    tokenBudget: Record<string, unknown>;
  }) => void;
  onTurnEnd?: (input: {
    sessionId: string;
    provider: LLMProvider;
    startToken?: unknown;
    aborted?: boolean;
    /** A quota refusal can precede both delivery and creation of a provider transcript. */
    undeliveredPrompt?: NormalizedMessage;
  }) => Promise<void> | void;
  onAbortSession?: (sessionId: string) => Promise<void> | void;
  onPermissionEvent?: (input: {
    sessionId: string;
    provider: LLMProvider;
    kind: 'permission_request' | 'permission_resolved' | 'permission_cancelled';
    requestId: string;
    toolName?: string;
    input?: unknown;
    reason?: string;
  }) => void;
};

let turnHooks: ChatTurnLifecycleHooks | undefined;

/**
 * Answers whether a completed run must stay registered a while longer. Set by
 * the composition root to the provider runtimes' background-work check: a
 * session whose turn ended but whose agents, workflows or commands are still
 * running keeps sending live events through this run's writer, and a tab that
 * subscribes meanwhile needs the run to attach to.
 */
let retainCompletedRun: (appSessionId: string) => boolean = () => false;

/**
 * Schedules one run's eviction. The timer is bound to the run it was armed
 * for: a later run can take the session's slot while this one's retention —
 * re-armed for as long as the guard holds — is still pending, and firing on
 * the slot alone would evict that newer run early.
 */
function evictRunLater(run: ChatRun): void {
  const timer = setTimeout(() => {
    if (runs.get(run.appSessionId) !== run || run.status !== 'completed') {
      return;
    }
    evictionTimers.delete(run.appSessionId);
    if (retainCompletedRun(run.appSessionId)) {
      evictRunLater(run);
      return;
    }
    runs.delete(run.appSessionId);
  }, COMPLETED_RUN_RETENTION_MS);

  // Never keep the process alive just to evict a buffered run.
  evictionTimers.set(run.appSessionId, timer);
  timer.unref?.();
}

/**
 * Decorates one outbound live event for a run and records it in the event log.
 *
 * Responsibilities:
 * 1. Remap `sessionId` (and `actualSessionId` on `complete`) to the stable
 *    app session id — provider-native ids never leave the backend.
 * 2. Assign the next `seq` so clients can detect/replay gaps.
 * 3. Buffer the event for `chat.subscribe` replay.
 * 4. Flip the run to `completed` when the terminal `complete` event passes by.
 */
function decorateAndRecordEvent(run: ChatRun, message: ChatRunEvent): ChatRunEvent | null {
  // Exactly-one-complete contract: when a run is aborted the chat handler
  // emits the terminal `complete` immediately, but the killed runtime may
  // still emit its own `complete` from its exit handler moments later.
  // Whichever arrives first wins; the duplicate is dropped here.
  if (message.kind === 'complete' && run.status === 'completed') {
    return null;
  }

  run.lastSeq += 1;

  if (message.kind === 'text_delta') {
    const piece: TextDeltaEvent = { ...message, sessionId: run.appSessionId, runId: run.id, seq: run.lastSeq };
    const kept = run.unfinishedText.get(piece.rowId)?.content.slice(0, piece.offset) ?? '';
    run.unfinishedText.set(piece.rowId, { ...piece, offset: 0, content: kept + piece.content });
    return piece;
  }

  const outbound: NormalizedMessage = {
    ...message,
    sessionId: run.appSessionId,
    runId: run.id,
    seq: run.lastSeq,
  };

  if (message.kind === 'status' && message.text === 'token_budget' && message.tokenBudget && typeof message.tokenBudget === 'object') {
    try {
      turnHooks?.onTokenBudget?.({
        sessionId: run.appSessionId,
        provider: run.provider,
        tokenBudget: message.tokenBudget as Record<string, unknown>,
      });
    } catch {
      // Telemetry hooks must never interrupt live streaming.
    }
  }

  if (
    (message.kind === 'permission_request'
      || message.kind === 'permission_resolved'
      || message.kind === 'permission_cancelled')
    && typeof message.requestId === 'string'
  ) {
    try {
      turnHooks?.onPermissionEvent?.({
        sessionId: run.appSessionId,
        provider: run.provider,
        kind: message.kind,
        requestId: message.requestId,
        toolName: typeof message.toolName === 'string' ? message.toolName : undefined,
        input: message.input,
        reason: typeof message.reason === 'string' ? message.reason : undefined,
      });
    } catch {
      // Permission notification hooks must never interrupt live streaming.
    }
  }

  if (message.kind === 'complete') {
    // The provider may report its own id here; the frontend only ever knows
    // the app id, so the "actual" id is by definition the app id as well.
    outbound.actualSessionId = run.appSessionId;
    run.status = 'completed';
    run.completedAt = Date.now();
    // The duplicate-complete guard above also applies to the usage checkpoint.
    void onCompleted?.(run.appSessionId).catch(error => console.warn('[Usage] Checkpoint failed', error));
    evictRunLater(run);
  }

  const replacedId = outbound.replacesRowId ?? outbound.id;
  run.unfinishedText.delete(replacedId);
  // A command that keeps printing is reported again and again, each time with
  // all of its output. Only the last report is worth keeping.
  const earlier = replacedId
    ? run.events.findIndex((event) => event.id === replacedId && event.kind === outbound.kind)
    : -1;
  if (earlier !== -1) {
    run.events.splice(earlier, 1);
  }
  run.events.push(outbound);
  if (run.events.length > MAX_BUFFERED_EVENTS_PER_RUN) {
    run.events.splice(0, run.events.length - MAX_BUFFERED_EVENTS_PER_RUN);
  }

  return outbound;
}

/**
 * Records the provider-native session id for a run and persists the
 * app-id-to-provider-id mapping so history fetches and future resumes can
 * address the provider transcript.
 *
 * Called from the gateway writer when the runtime either calls
 * `setSessionId(...)` or emits its `session_created` event — whichever
 * happens first wins; later calls with the same id are no-ops.
 */
function recordProviderSessionId(run: ChatRun, providerSessionId: string): void {
  if (!providerSessionId || run.providerSessionId === providerSessionId) {
    return;
  }

  run.providerSessionId = providerSessionId;

  try {
    sessionsDb.assignProviderSessionId(run.appSessionId, providerSessionId);
    void broadcastSessionUpserted(run.appSessionId).catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[ChatRunRegistry] Failed to broadcast canonical session mapping', {
        appSessionId: run.appSessionId,
        providerSessionId,
        error: message,
      });
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('[ChatRunRegistry] Failed to persist provider session id mapping', {
      appSessionId: run.appSessionId,
      providerSessionId,
      error: message,
    });
  }
}

/**
 * Registry of live provider runs keyed by the stable app session id.
 *
 * The registry is what makes the websocket protocol provider-independent:
 * every run gets a `ChatSessionWriter` that remaps provider-native session
 * ids to the app id, assigns `seq` numbers, and buffers events for replay —
 * regardless of which provider runtime produced them.
 */
export const chatRunRegistry = {
  /** Used by Providers to reserve an idle conversation during an engine handoff.
   * The lock is separate from runs so Stop and scheduled interrupts cannot
   * cancel it. Release with true after committing to discard the old replay.
   */
  tryLockSession(appSessionId: string): ((discardReplay?: boolean) => void) | null {
    if (sessionLocks.has(appSessionId) || runs.get(appSessionId)?.status === 'running') return null;
    sessionLocks.add(appSessionId);
    return (discardReplay = false) => {
      if (discardReplay) forgetRun(appSessionId);
      sessionLocks.delete(appSessionId);
    };
  },
  /** The server registers its usage collector once for interactive and detached runs. */
  setCompletionHandler(handler?: (id: string) => Promise<void>): void {
    onCompleted = handler;
  },

  /** Optional server-installed hooks for turn snapshots and Claude idle compaction. */
  setTurnHooks(hooks?: ChatTurnLifecycleHooks): void {
    turnHooks = hooks;
  },

  getTurnHooks(): ChatTurnLifecycleHooks | undefined {
    return turnHooks;
  },

  /** Installs the check that keeps a completed run registered while its session still has background work. */
  setRetentionGuard(guard: (appSessionId: string) => boolean): void {
    retainCompletedRun = guard;
  },

  /**
   * Starts tracking a run and returns it, or `null` when a run is already in
   * progress for the session (callers must reject the duplicate send).
   */
  startRun(input: {
    appSessionId: string;
    provider: LLMProvider;
    providerSessionId: string | null;
    /**
     * The socket that asked for this run, or `null` for one the server started
     * itself, such as a scheduled message. Tabs already showing the session are
     * attached as well. The writer's event buffer records everything, so a
     * client that subscribes later replays the run from its start.
     */
    connection: RealtimeClientConnection | null;
    userId: string | number | null;
  }): ChatRun | null {
    const existing = runs.get(input.appSessionId);
    if (sessionLocks.has(input.appSessionId) || (existing && existing.status === 'running')) {
      return null;
    }

    const run: ChatRun = {
      id: randomUUID(),
      appSessionId: input.appSessionId,
      provider: input.provider,
      providerSessionId: input.providerSessionId,
      status: 'running',
      lastSeq: 0,
      events: [],
      unfinishedText: new Map(),
      writer: null as unknown as ChatSessionWriter,
      startedAt: Date.now(),
      completedAt: null,
    };

    run.writer = new ChatSessionWriter({
      connection: input.connection,
      userId: input.userId,
      provider: input.provider,
      providerSessionId: input.providerSessionId,
      onProviderSessionId: (providerSessionId) => {
        recordProviderSessionId(run, providerSessionId);
      },
      decorateOutboundEvent: (message) => decorateAndRecordEvent(run, message),
    });

    for (const [connection, sessionIds] of shownSessions) {
      if (sessionIds.has(input.appSessionId)) run.writer.updateWebSocket(connection);
    }

    if (existing) forgetRun(input.appSessionId);
    runs.set(input.appSessionId, run);
    return run;
  },

  /** Records the sessions a tab shows, replacing its earlier ones. None forgets the tab. */
  setShownSessions(connection: RealtimeClientConnection, sessionIds: string[]): void {
    if (sessionIds.length > 0) shownSessions.set(connection, new Set(sessionIds));
    else shownSessions.delete(connection);
  },

  /** The open tabs that show a session. Used by the chat gateway to pass a message sent in one of them on to the others. */
  listTabsShowing(appSessionId: string): RealtimeClientConnection[] {
    return [...shownSessions].flatMap(([connection, sessionIds]) => (sessionIds.has(appSessionId) ? [connection] : []));
  },

  getRun(appSessionId: string): ChatRun | undefined {
    return runs.get(appSessionId);
  },

  isProcessing(appSessionId: string): boolean {
    return runs.get(appSessionId)?.status === 'running';
  },

  listRunningRuns(): Array<{
    sessionId: string;
    provider: LLMProvider;
    startedAt: number;
    lastSeq: number;
  }> {
    return Array.from(runs.values())
      .filter((run) => run.status === 'running')
      .map((run) => ({
        sessionId: run.appSessionId,
        provider: run.provider,
        startedAt: run.startedAt,
        lastSeq: run.lastSeq,
      }));
  },

  /**
   * Adds a websocket connection to a run's live audience.
   *
   * This is the generic replacement for the Claude-only writer reconnect:
   * after a page refresh the new socket subscribes and immediately starts
   * receiving the still-running stream, for every provider.
   *
   * Subscribing does not take the stream away from sockets that were already
   * watching — a session open in two places stays live in both, and the
   * refreshed tab's abandoned socket is dropped when the next event finds it
   * closed. Replay stays per-connection because each client sends its own
   * `lastSeq` with `chat.subscribe`.
   */
  attachConnection(appSessionId: string, connection: RealtimeClientConnection): boolean {
    const run = runs.get(appSessionId);
    if (!run) {
      return false;
    }

    run.writer.updateWebSocket(connection);
    return true;
  },

  /**
   * Returns buffered events after the cursor, or the whole buffer if it names a previous run,
   * with the text that is being written at this moment.
   *
   * An empty array with `run.lastSeq > afterSeq` not covered by the buffer
   * means the buffer was truncated; the client should refresh over REST.
   */
  replayEvents(appSessionId: string, afterSeq: number, runId?: string): ChatRunEvent[] {
    const run = runs.get(appSessionId);
    if (!run) {
      return [];
    }

    const cursor = runId !== undefined && runId !== run.id ? 0 : afterSeq;
    // In order, because a client takes an event that is not newer than the last one for a repeat.
    return [...run.events, ...run.unfinishedText.values()]
      .filter((event) => typeof event.seq === 'number' && event.seq > cursor)
      .sort((left, right) => Number(left.seq) - Number(right.seq));
  },

  /**
   * Emits a synthetic terminal `complete` if (and only if) the run is still
   * marked running. Used when a provider runtime throws or resolves without
   * having produced its own terminal event, and by the abort path.
   */
  completeRun(appSessionId: string, opts: { exitCode: number; aborted?: boolean }): void {
    const run = runs.get(appSessionId);
    if (!run || run.status !== 'running') {
      return;
    }

    run.writer.sendComplete(opts);
  },

  /**
   * Safety-net variant of `completeRun` scoped to one specific run: a no-op
   * unless `run` is still the session's current, running run. A runtime
   * promise can resolve after its own `complete` already streamed AND a new
   * run has replaced it in the registry (a queued message sends within
   * milliseconds of the previous turn ending) — the session-keyed
   * `completeRun` would terminate that newer run.
   */
  completeRunIfCurrent(run: ChatRun, opts: { exitCode: number; aborted?: boolean }): void {
    if (runs.get(run.appSessionId) !== run || run.status !== 'running') {
      return;
    }

    run.writer.sendComplete(opts);
  },

  /**
   * Test-only escape hatch: clears every tracked run.
   */
  clearAll(): void {
    for (const id of runs.keys()) forgetRun(id);
    sessionLocks.clear();
    shownSessions.clear();
  },
};
