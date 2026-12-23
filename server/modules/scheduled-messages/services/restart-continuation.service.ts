import type Database from 'better-sqlite3';

import { appConfigDb, getConnection, sessionsDb } from '@/modules/database/index.js';
import { providerRuntimeService } from '@/modules/providers/index.js';
import { secretRequestsService } from '@/modules/secrets/index.js';
import {
  chatRunRegistry,
  connectedClients,
  lastTurnSettings,
  queueOrRunDetachedChatTurn,
  WS_OPEN_STATE,
} from '@/modules/websocket/index.js';
import type { LLMProvider } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

import { usageLimitRecoveryService } from './usage-limit-recovery.service.js';

export type RestartContinuationConfig = {
  enabled: boolean;
  maxResumesInWindow: number;
  windowMinutes: number;
  maxInterruptedAgeMinutes: number;
  startupDelayMs: number;
};

export type InterruptedRunStatus = 'running' | 'interrupted' | 'resumed' | 'completed' | 'aborted' | 'skipped';

export type InterruptedRunRecord = {
  sessionId: string;
  provider: LLMProvider;
  userId: number | null;
  projectPath: string | null;
  lastCommandPreview: string;
  status: InterruptedRunStatus;
  autoResumeCount: number;
  lastResumeAt: string | null;
  reason: string | null;
  startedAt: string;
  updatedAt: string;
};

const CONFIG_KEY = 'restart_continuation_config';

export const DEFAULT_RESTART_CONTINUATION_CONFIG: RestartContinuationConfig = {
  enabled: true,
  maxResumesInWindow: 3,
  windowMinutes: 5,
  maxInterruptedAgeMinutes: 30,
  startupDelayMs: 3_500,
};

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS interrupted_runs (
  session_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  user_id INTEGER,
  project_path TEXT,
  last_command_preview TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'running',
  auto_resume_count INTEGER NOT NULL DEFAULT 0,
  last_resume_at TEXT,
  reason TEXT,
  started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_interrupted_runs_status ON interrupted_runs(status, updated_at DESC);
`;

const initializedDbs = new WeakSet<Database.Database>();
const memoryRuns = new Map<string, InterruptedRunRecord>();
let memoryConfig: RestartContinuationConfig = { ...DEFAULT_RESTART_CONTINUATION_CONFIG };
let startupTimer: ReturnType<typeof setTimeout> | null = null;
let shuttingDown = false;

function shouldUseMemoryOnly(): boolean {
  const isNodeTest =
    process.env.NODE_ENV === 'test'
    || Boolean(process.env.NODE_TEST_CONTEXT)
    || process.execArgv.includes('--test')
    || process.argv.includes('--test');
  return isNodeTest && !process.env.DATABASE_PATH;
}

function openDb(): Database.Database | null {
  if (shouldUseMemoryOnly()) return null;
  try {
    const db = getConnection();
    if (!db.open) return null;
    if (!initializedDbs.has(db)) {
      db.exec(SCHEMA_SQL);
      initializedDbs.add(db);
    }
    return db;
  } catch {
    return null;
  }
}

type InterruptedRunRow = {
  session_id: string;
  provider: string;
  user_id: number | null;
  project_path: string | null;
  last_command_preview: string;
  status: string;
  auto_resume_count: number;
  last_resume_at: string | null;
  reason: string | null;
  started_at: string;
  updated_at: string;
};

function rowToRecord(row: InterruptedRunRow): InterruptedRunRecord {
  return {
    sessionId: row.session_id,
    provider: row.provider as LLMProvider,
    userId: typeof row.user_id === 'number' ? row.user_id : null,
    projectPath: row.project_path ?? null,
    lastCommandPreview: row.last_command_preview ?? '',
    status: (row.status as InterruptedRunStatus) || 'interrupted',
    autoResumeCount: Number(row.auto_resume_count) || 0,
    lastResumeAt: row.last_resume_at ?? null,
    reason: row.reason ?? null,
    startedAt: row.started_at,
    updatedAt: row.updated_at,
  };
}

function normalizeConfig(raw: unknown): RestartContinuationConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_RESTART_CONTINUATION_CONFIG };
  }
  const rec = raw as Record<string, unknown>;
  const clampInt = (v: unknown, fallback: number, min: number, max: number) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
  };
  return {
    enabled: typeof rec.enabled === 'boolean' ? rec.enabled : DEFAULT_RESTART_CONTINUATION_CONFIG.enabled,
    maxResumesInWindow: clampInt(rec.maxResumesInWindow, DEFAULT_RESTART_CONTINUATION_CONFIG.maxResumesInWindow, 1, 10),
    windowMinutes: clampInt(rec.windowMinutes, DEFAULT_RESTART_CONTINUATION_CONFIG.windowMinutes, 1, 60),
    maxInterruptedAgeMinutes: clampInt(rec.maxInterruptedAgeMinutes, DEFAULT_RESTART_CONTINUATION_CONFIG.maxInterruptedAgeMinutes, 5, 240),
    startupDelayMs: clampInt(rec.startupDelayMs, DEFAULT_RESTART_CONTINUATION_CONFIG.startupDelayMs, 0, 30_000),
  };
}

function upsertRecord(record: InterruptedRunRecord): void {
  const db = openDb();
  if (!db) {
    memoryRuns.set(record.sessionId, { ...record });
    return;
  }
  db.prepare(`
    INSERT INTO interrupted_runs (
      session_id, provider, user_id, project_path, last_command_preview,
      status, auto_resume_count, last_resume_at, reason, started_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET
      provider = excluded.provider,
      user_id = excluded.user_id,
      project_path = excluded.project_path,
      last_command_preview = excluded.last_command_preview,
      status = excluded.status,
      auto_resume_count = excluded.auto_resume_count,
      last_resume_at = excluded.last_resume_at,
      reason = excluded.reason,
      started_at = excluded.started_at,
      updated_at = excluded.updated_at
  `).run(
    record.sessionId,
    record.provider,
    record.userId,
    record.projectPath,
    record.lastCommandPreview,
    record.status,
    record.autoResumeCount,
    record.lastResumeAt,
    record.reason,
    record.startedAt,
    record.updatedAt,
  );
}

function getRecord(sessionId: string): InterruptedRunRecord | null {
  const db = openDb();
  if (!db) {
    return memoryRuns.get(sessionId) ?? null;
  }
  const row = db
    .prepare('SELECT * FROM interrupted_runs WHERE session_id = ?')
    .get(sessionId) as InterruptedRunRow | undefined;
  return row ? rowToRecord(row) : null;
}

function listRunningRecords(): InterruptedRunRecord[] {
  const db = openDb();
  if (!db) {
    return Array.from(memoryRuns.values()).filter((item) => item.status === 'running');
  }
  const rows = db
    .prepare(`SELECT * FROM interrupted_runs WHERE status = 'running' ORDER BY updated_at DESC`)
    .all() as InterruptedRunRow[];
  return rows.map(rowToRecord);
}

/** The turn that carries on `record`'s run: the same settings, and the run's start for runtimes that outlive mintcli. */
function continueRun(record: InterruptedRunRecord) {
  return queueOrRunDetachedChatTurn(
    {
      sessionId: record.sessionId,
      userId: record.userId ?? 1,
      content: buildRestartContinuationPrompt(record.lastCommandPreview),
      options: {
        ...lastTurnSettings(record.sessionId, { permissions: true }),
        interruptedRunStartedAt: record.startedAt,
      },
    },
    { runtime: providerRuntimeService },
  );
}

function broadcastEvent(record: InterruptedRunRecord): void {
  const payload = JSON.stringify({
    kind: 'restart_continuation_updated',
    sessionId: record.sessionId,
    record,
    timestamp: new Date().toISOString(),
  });
  connectedClients.forEach((client) => {
    if (client.readyState === WS_OPEN_STATE) {
      try {
        client.send(payload);
      } catch {
        // Non-critical broadcast.
      }
    }
  });
}

export function buildRestartContinuationPrompt(lastCommandPreview?: string): string {
  const contextLine = lastCommandPreview
    ? `\nContext of the interrupted request: "${lastCommandPreview.slice(0, 240)}"`
    : '';
  return [
    '[System notice: The mintcli server restarted while your previous turn was in progress.]',
    'Before redoing any side-effecting commands or edits, inspect the workspace / git status to check what already completed prior to the restart.',
    'Then continue cleanly from where you left off and finish the task.',
    contextLine,
  ].filter(Boolean).join('\n');
}

export function evaluateRestartContinuationCandidate(
  record: InterruptedRunRecord,
  config: RestartContinuationConfig,
  context: {
    nowMs?: number;
    isArchived?: boolean;
    isSnoozed?: boolean;
    hasPendingSecret?: boolean;
  } = {},
): { eligible: boolean; reason?: string } {
  const nowMs = context.nowMs ?? Date.now();
  if (context.isArchived) {
    return { eligible: false, reason: 'Session is archived.' };
  }
  if (context.isSnoozed) {
    return { eligible: false, reason: 'Session is snoozed until usage limit reset.' };
  }
  if (context.hasPendingSecret) {
    return { eligible: false, reason: 'Session is waiting for user secret input.' };
  }
  const updatedMs = Date.parse(record.updatedAt || record.startedAt);
  if (Number.isFinite(updatedMs) && nowMs - updatedMs > config.maxInterruptedAgeMinutes * 60_000) {
    return { eligible: false, reason: 'Interrupted run exceeded maximum age window.' };
  }
  if (record.lastResumeAt) {
    const lastResumeMs = Date.parse(record.lastResumeAt);
    const inWindow = Number.isFinite(lastResumeMs) && (nowMs - lastResumeMs) <= config.windowMinutes * 60_000;
    if (inWindow && record.autoResumeCount >= config.maxResumesInWindow) {
      return {
        eligible: false,
        reason: `Reached auto-resume limit (${config.maxResumesInWindow} in ${config.windowMinutes}m).`,
      };
    }
  }
  return { eligible: true };
}

export const restartContinuationService = {
  getConfig(): RestartContinuationConfig {
    if (shouldUseMemoryOnly()) {
      return { ...memoryConfig };
    }
    try {
      const raw = appConfigDb.get(CONFIG_KEY);
      if (!raw) return { ...DEFAULT_RESTART_CONTINUATION_CONFIG };
      return normalizeConfig(JSON.parse(raw));
    } catch {
      return { ...DEFAULT_RESTART_CONTINUATION_CONFIG };
    }
  },

  updateConfig(patch: Record<string, unknown>): RestartContinuationConfig {
    const merged = normalizeConfig({ ...this.getConfig(), ...patch });
    if (shouldUseMemoryOnly()) {
      memoryConfig = merged;
      return { ...merged };
    }
    appConfigDb.set(CONFIG_KEY, JSON.stringify(merged));
    return merged;
  },

  recordRunStart(input: {
    sessionId: string;
    provider: LLMProvider;
    userId: number | null;
    projectPath?: string;
    command?: string;
  }): void {
    if (!input.sessionId) return;
    const now = new Date().toISOString();
    const existing = getRecord(input.sessionId);
    // A continuation stays the run it carries on: a second restart must find
    // the user's request and the time it started, not the restart notice.
    const continued = existing?.status === 'resumed' ? existing : null;
    const config = this.getConfig();
    const withinWindow = existing?.lastResumeAt
      ? (Date.now() - Date.parse(existing.lastResumeAt)) <= config.windowMinutes * 60_000
      : false;
    const record: InterruptedRunRecord = {
      sessionId: input.sessionId,
      provider: input.provider,
      userId: input.userId,
      projectPath: input.projectPath ?? existing?.projectPath ?? null,
      lastCommandPreview: (continued?.lastCommandPreview || input.command || existing?.lastCommandPreview || '').trim().slice(0, 320),
      status: 'running',
      autoResumeCount: withinWindow ? (existing?.autoResumeCount ?? 0) : 0,
      lastResumeAt: withinWindow ? (existing?.lastResumeAt ?? null) : null,
      reason: null,
      startedAt: continued?.startedAt ?? now,
      updatedAt: now,
    };
    upsertRecord(record);
  },

  /**
   * Records that a session's turn is over. Ignored while the session's next
   * turn is already going, and once the server is stopping: systemd stops the
   * agent processes along with it, which looks like a turn ending.
   */
  recordRunEnd(sessionId: string, aborted = false): void {
    if (shuttingDown || chatRunRegistry.isProcessing(sessionId)) return;
    const existing = getRecord(sessionId);
    if (!existing) return;
    upsertRecord({
      ...existing,
      status: aborted ? 'aborted' : 'completed',
      reason: aborted ? 'Stopped by user.' : null,
      updatedAt: new Date().toISOString(),
    });
  },

  /** Records the user's stop at once, so a turn that is slow to end does not come back after a restart. */
  recordUserStop(sessionId: string): void {
    const existing = getRecord(sessionId);
    if (!existing) return;
    upsertRecord({
      ...existing,
      status: 'aborted',
      reason: 'Stopped by user.',
      updatedAt: new Date().toISOString(),
    });
  },

  /**
   * Notes which turns are still going. Called with every poll and at shutdown,
   * so the age limit counts from when a turn was cut off, not from when it
   * started. A finished turn whose process stays up for background work is not
   * cut off by a restart. A row without a run was left by the last shutdown.
   */
  noteActiveRuns(): void {
    for (const record of listRunningRecords()) {
      const run = chatRunRegistry.getRun(record.sessionId);
      if (run) {
        upsertRecord({ ...record, status: run.status, updatedAt: new Date().toISOString() });
      }
    }
  },

  listRecent(limit = 25): InterruptedRunRecord[] {
    const db = openDb();
    if (!db) {
      return Array.from(memoryRuns.values())
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, limit);
    }
    const rows = db
      .prepare('SELECT * FROM interrupted_runs ORDER BY updated_at DESC LIMIT ?')
      .all(limit) as InterruptedRunRow[];
    return rows.map(rowToRecord);
  },

  listRecoverable(): InterruptedRunRecord[] {
    return this.listRecent(50).filter((item) => item.status === 'interrupted' || item.status === 'running');
  },

  dismiss(sessionId: string): InterruptedRunRecord | null {
    const existing = getRecord(sessionId);
    if (!existing) return null;
    const updated: InterruptedRunRecord = {
      ...existing,
      status: 'skipped',
      reason: 'Dismissed by user.',
      updatedAt: new Date().toISOString(),
    };
    upsertRecord(updated);
    broadcastEvent(updated);
    return updated;
  },

  async manualResume(sessionId: string, userId?: number | null): Promise<InterruptedRunRecord> {
    const existing = getRecord(sessionId);
    const dbSession = sessionsDb.getSessionById(sessionId);
    if (!existing && !dbSession) {
      throw new AppError('Session not found for continuation.', {
        code: 'CONTINUATION_SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }
    const provider = (existing?.provider || dbSession?.provider || 'claude') as LLMProvider;
    const now = new Date().toISOString();
    const record: InterruptedRunRecord = {
      sessionId,
      provider,
      userId: userId ?? existing?.userId ?? null,
      projectPath: existing?.projectPath ?? dbSession?.project_path ?? null,
      lastCommandPreview: existing?.lastCommandPreview ?? '',
      status: 'resumed',
      autoResumeCount: (existing?.autoResumeCount ?? 0) + 1,
      lastResumeAt: now,
      reason: 'Manually resumed after restart.',
      startedAt: existing?.startedAt ?? now,
      updatedAt: now,
    };
    upsertRecord(record);
    broadcastEvent(record);

    await continueRun(record);
    return record;
  },

  async recoverInterruptedAfterStartup(): Promise<{
    scanned: number;
    resumed: string[];
    skipped: Array<{ sessionId: string; reason: string }>;
  }> {
    const config = this.getConfig();
    // A turn that began since this start was not cut off by it. Its record has to
    // stay, or the turn would not be continued after the next restart.
    const candidates = listRunningRecords()
      .filter(({ sessionId }) => !chatRunRegistry.isProcessing(sessionId));

    const resumed: string[] = [];
    const skipped: Array<{ sessionId: string; reason: string }> = [];

    for (const candidate of candidates) {
      const dbSession = sessionsDb.getSessionById(candidate.sessionId);
      const isArchived = Boolean(dbSession?.isArchived);
      const isSnoozed = candidate.userId != null
        ? Boolean(usageLimitRecoveryService.getSessionRecoveryState(candidate.userId, candidate.sessionId).snooze)
        : false;
      const hasPendingSecret = secretRequestsService.listPendingForSession(candidate.sessionId).length > 0;

      if (!config.enabled) {
        const marked: InterruptedRunRecord = {
          ...candidate,
          status: 'interrupted',
          reason: 'Auto-continuation disabled; available for manual resume.',
          updatedAt: new Date().toISOString(),
        };
        upsertRecord(marked);
        broadcastEvent(marked);
        skipped.push({ sessionId: candidate.sessionId, reason: marked.reason! });
        continue;
      }

      const evaluation = evaluateRestartContinuationCandidate(candidate, config, {
        isArchived,
        isSnoozed,
        hasPendingSecret,
      });

      if (!evaluation.eligible) {
        const marked: InterruptedRunRecord = {
          ...candidate,
          status: 'skipped',
          reason: evaluation.reason || 'Skipped by continuation guard.',
          updatedAt: new Date().toISOString(),
        };
        upsertRecord(marked);
        broadcastEvent(marked);
        skipped.push({ sessionId: candidate.sessionId, reason: marked.reason! });
        continue;
      }

      const now = new Date().toISOString();
      const updated: InterruptedRunRecord = {
        ...candidate,
        status: 'resumed',
        autoResumeCount: candidate.autoResumeCount + 1,
        lastResumeAt: now,
        reason: 'Automatically resumed after server restart.',
        updatedAt: now,
      };
      upsertRecord(updated);
      broadcastEvent(updated);
      resumed.push(candidate.sessionId);

      try {
        await continueRun(updated);
      } catch (error) {
        const failed: InterruptedRunRecord = {
          ...updated,
          status: 'interrupted',
          reason: error instanceof Error ? error.message : 'Auto-resume dispatch failed.',
          updatedAt: new Date().toISOString(),
        };
        upsertRecord(failed);
        broadcastEvent(failed);
      }
    }

    return { scanned: candidates.length, resumed, skipped };
  },

  scheduleStartupRecovery(): void {
    if (startupTimer) {
      clearTimeout(startupTimer);
      startupTimer = null;
    }
    const config = this.getConfig();
    startupTimer = setTimeout(() => {
      startupTimer = null;
      void this.recoverInterruptedAfterStartup().catch((error) => {
        console.warn('[RestartContinuation] Startup recovery failed:', error);
      });
    }, config.startupDelayMs);
    startupTimer.unref?.();
  },

  close(): void {
    if (startupTimer) {
      clearTimeout(startupTimer);
      startupTimer = null;
    }
    try {
      this.noteActiveRuns();
    } catch (error) {
      console.warn('[RestartContinuation] Could not note the active runs:', error);
    }
    shuttingDown = true;
  },

  resetForTests(): void {
    this.close();
    shuttingDown = false;
    memoryRuns.clear();
    memoryConfig = { ...DEFAULT_RESTART_CONTINUATION_CONFIG };
  },
};
