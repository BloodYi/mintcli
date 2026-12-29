import { notifyRunFailed } from '@/modules/notifications/index.js';
import { getConnection, sessionsDb, scheduledMessagesDb, sessionDraftsDb } from '@/modules/database/index.js';
import type { QueuedSessionMessageRecord, ScheduledMessageRow } from '@/modules/database/index.js';
import { announceScheduledMessagesChanged } from '@/modules/scheduled-messages/services/scheduled-messages.service.js';
import { idleCompactionService } from '@/modules/scheduled-messages/services/idle-compaction.service.js';
import { quotaAutoContinueService } from '@/modules/scheduled-messages/services/quota-auto-continue.service.js';
import { restartContinuationService } from '@/modules/scheduled-messages/services/restart-continuation.service.js';
import { chatRunRegistry, runDetachedChatTurn } from '@/modules/websocket/index.js';
import type { ProviderRuntimeGateway } from '@/modules/websocket/index.js';
import { readQueuedChatMessage } from '@/shared/utils.js';

/**
 * How often due messages are looked for.
 *
 * A minute is the granularity the composer offers, and a claim is indexed on
 * `(status, scheduled_for)`, so the poll is one cheap query. Anything finer
 * would buy precision nobody asked for.
 */
const POLL_INTERVAL_MS = 30_000;

let pollTimer: ReturnType<typeof setInterval> | null = null;
// The runtime the poll sends through; null while it is not running.
let polledRuntime: ProviderRuntimeGateway | null = null;
const MAX_SESSIONS = 4;
const running = new Set<string>();
// Only retry before a provider run has started. A new queue value starts a fresh allowance.
const unavailable = new Map<string, { token: string; attempts: number }>();

function readOptions(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

async function sendClaimedQueuedMessage(
  candidate: QueuedSessionMessageRecord,
  runtime: ProviderRuntimeGateway,
  onClaim: () => void,
): Promise<void> {
  const message = readQueuedChatMessage(candidate.queuedMessage);
  if (!message) {
    sessionDraftsDb.deleteEmptyDraft(candidate.userId, candidate.sessionId);
    return;
  }

  const session = sessionsDb.getSessionById(candidate.sessionId);
  if (!session) return;
  const key = candidate.userId + ':' + candidate.sessionId;
  const available = runtime.hasRuntime(session.provider as Parameters<typeof runtime.hasRuntime>[0]);
  if (!available) {
    const previous = unavailable.get(key);
    const attempts = previous?.token === candidate.claimToken ? previous.attempts + 1 : 1;
    if (attempts <= 3) {
      unavailable.set(key, { token: candidate.claimToken, attempts });
      return;
    }
  }
  unavailable.delete(key);
  const options = { ...message.options, attachments: message.attachments, busyPolicy: 'wait' };
  const row = getConnection()
    .transaction(() => {
      if (!sessionDraftsDb.claimQueuedMessage(candidate)) return null;
      return scheduledMessagesDb.create({
        userId: candidate.userId,
        sessionId: candidate.sessionId,
        content: message.content,
        options,
        scheduledFor: new Date(),
        processing: true,
      });
    })
    .immediate();
  if (!row) return;
  onClaim();
  if (!available) {
    recordFailure(row, '引擎暂不可用，已保留消息。恢复后可重试。');
    sessionDraftsDb.deleteEmptyDraft(candidate.userId, candidate.sessionId);
    return;
  }
  try {
    const result = await runDetachedChatTurn(
      {
        sessionId: candidate.sessionId,
        userId: candidate.userId,
        content: message.content,
        options,
      },
      { runtime },
    );
    if (!result.started) {
      getConnection().transaction(() => {
        sessionDraftsDb.restoreQueuedMessage(candidate);
        scheduledMessagesDb.discardClaim(row.id);
      })();
    } else if (result.error) {
      recordFailure(row, result.error);
    } else {
      scheduledMessagesDb.finish(row.id);
    }
  } catch (error) {
    recordFailure(row, String(error));
  }
  sessionDraftsDb.deleteEmptyDraft(candidate.userId, candidate.sessionId);
}

/**
 * Whether a queued turn has to keep waiting for the session.
 *
 * A turn that ends with background work still going (a backgrounded command,
 * agent or workflow) is marked completed, but its CLI process stays open so
 * that work can report back. A new turn replaces that process and stops the
 * work, which is why the composer asks before an interactive send. A queued
 * turn was promised to go "when this finishes", so it waits for that work too.
 */
function isSessionBusy(sessionId: string, runtime: ProviderRuntimeGateway): boolean {
  return chatRunRegistry.isProcessing(sessionId) || runtime.hasBackgroundWork(sessionId);
}

/** Sends every persisted queued turn whose session is currently idle. */
export async function dispatchQueuedMessages(runtime: ProviderRuntimeGateway): Promise<number> {
  const candidates = sessionDraftsDb.listQueuedMessages();
  const keys = new Set(candidates.map((candidate) => candidate.userId + ':' + candidate.sessionId));
  for (const key of unavailable.keys()) if (!keys.has(key)) unavailable.delete(key);
  let claimed = 0;

  await Promise.all(
    candidates.map(async (candidate) => {
      if (
        running.size >= MAX_SESSIONS ||
        running.has(candidate.sessionId) ||
        isSessionBusy(candidate.sessionId, runtime)
      ) {
        return;
      }

      running.add(candidate.sessionId);
      try {
        await sendClaimedQueuedMessage(candidate, runtime, () => {
          claimed += 1;
        });
      } finally {
        running.delete(candidate.sessionId);
      }
    }),
  );

  return claimed;
}

/**
 * Sends the messages queued behind a turn right after it, not at the next poll.
 *
 * Used by the server's turn-end hook, which runs while the gateway is still
 * settling that turn; follow-ups the gateway holds itself go first.
 */
export function dispatchQueuedMessagesSoon(): void {
  setImmediate(() => {
    if (!polledRuntime) return;
    dispatchQueuedMessages(polledRuntime).catch((error: unknown) => console.error('[ScheduledMessages]', error));
  });
}

/** Records why a claimed message did not go, and shows it on its session's banner. */
function recordFailure(row: ScheduledMessageRow, reason: string): void {
  scheduledMessagesDb.markFailed(row.id, reason);
  const session = sessionsDb.getSessionById(row.session_id);
  try {
    if (session)
      notifyRunFailed({
        userId: row.user_id,
        sessionId: row.session_id,
        provider: session.provider,
        error: '后台任务失败，请在任务中心查看',
        sessionName: null,
      });
  } catch {
    /* The failure record must still reach other open tabs. */
  }
  announceScheduledMessagesChanged(row.session_id);
}

async function sendClaimedMessage(row: ScheduledMessageRow, runtime: ProviderRuntimeGateway): Promise<void> {
  try {
    const { busyPolicy = 'interrupt', ...options } = readOptions(row.options);
    if (busyPolicy !== 'interrupt' && isSessionBusy(row.session_id, runtime)) {
      if (busyPolicy === 'skip') recordFailure(row, '会话忙碌，已跳过');
      else {
        const minutes = typeof busyPolicy === 'number' ? Math.min(1440, Math.max(1, busyPolicy)) : 0.5;
        scheduledMessagesDb.postpone(row.id, new Date(Date.now() + minutes * 60_000));
        announceScheduledMessagesChanged(row.session_id);
      }
      return;
    }
    const result = await runDetachedChatTurn(
      {
        sessionId: row.session_id,
        userId: row.user_id,
        content: row.content,
        options,
        interruptActiveRun: busyPolicy === 'interrupt',
      },
      { runtime },
    );

    // Recorded rather than retried, and recorded whether the run never started
    // (deleted session, unavailable provider) or started and then failed.
    // Silently dropping a message the user scheduled is worse than telling
    // them it did not go.
    if (!result.started || result.error) {
      recordFailure(row, result.error ?? 'The session was unavailable when this was due.');
    } else {
      scheduledMessagesDb.finish(row.id);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    recordFailure(row, message);
  }
}

/**
 * Sends every message whose time has come.
 *
 * Exported so a test can drive one pass without waiting on the timer.
 */
export async function dispatchDueScheduledMessages(
  runtime: ProviderRuntimeGateway,
  now: Date = new Date(),
): Promise<number> {
  const due = scheduledMessagesDb.claimDue(now, MAX_SESSIONS - running.size);
  const sessions = new Set(due.map((row) => row.session_id));
  await Promise.all(
    [...sessions].map(async (sessionId) => {
      running.add(sessionId);
      try {
        announceScheduledMessagesChanged(sessionId);
        for (const row of due.filter((item) => item.session_id === sessionId)) {
          await sendClaimedMessage(row, runtime);
        }
      } finally {
        running.delete(sessionId);
      }
    }),
  );
  return due.length;
}

/**
 * Starts the poll that sends scheduled messages.
 *
 * The schedule lives in the database, so a message stays scheduled across a
 * restart and one that came due while the server was down is sent on the first
 * poll after it comes back, rather than being skipped.
 */
export function initializeScheduledMessageDispatcher(runtime: ProviderRuntimeGateway): void {
  if (pollTimer) {
    return;
  }

  scheduledMessagesDb.recoverInterrupted();
  quotaAutoContinueService.initialize(runtime);
  const poll = () => {
    for (const dispatch of [
      dispatchDueScheduledMessages,
      dispatchQueuedMessages,
      (rt: ProviderRuntimeGateway) => idleCompactionService.dispatchDueIdleCompactions(rt),
      (rt: ProviderRuntimeGateway) => quotaAutoContinueService.sweepDue(rt),
      async () => restartContinuationService.noteActiveRuns(),
    ]) {
      void dispatch(runtime).catch((error: unknown) => console.error('[ScheduledMessages]', error));
    }
  };

  polledRuntime = runtime;
  pollTimer = setInterval(poll, POLL_INTERVAL_MS);
  // Never keep the process alive just to poll for scheduled messages.
  pollTimer.unref?.();

  // Catch up on anything that came due while the server was not running.
  poll();
}

export function closeScheduledMessageDispatcher(): void {
  quotaAutoContinueService.close();
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
    polledRuntime = null;
    unavailable.clear();
  }
}
