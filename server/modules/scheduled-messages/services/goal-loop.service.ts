import type Database from 'better-sqlite3';

import { getConnection } from '@/modules/database/index.js';
import { providerRuntimeService, sessionsService } from '@/modules/providers/index.js';
import {
  chatRunRegistry,
  connectedClients,
  lastTurnSettings,
  queueOrRunDetachedChatTurn,
  WS_OPEN_STATE,
} from '@/modules/websocket/index.js';
import type { NormalizedMessage } from '@/shared/types.js';

export type SessionGoalStatus = 'active' | 'paused' | 'completed' | 'failed';

export type SessionGoalRecord = {
  sessionId: string;
  criteria: string;
  status: SessionGoalStatus;
  iteration: number;
  maxIterations: number;
  userId: string | number | null;
  lastNote: string | null;
  createdAt: string;
  updatedAt: string;
};

export type ParsedGoalCommand =
  | { action: 'set'; criteria: string; maxIterations?: number }
  | { action: 'pause' }
  | { action: 'resume' }
  | { action: 'clear' }
  | { action: 'status' };

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS session_goals (
  session_id TEXT PRIMARY KEY,
  criteria TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  iteration INTEGER NOT NULL DEFAULT 0,
  max_iterations INTEGER NOT NULL DEFAULT 8,
  user_id TEXT,
  last_note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

const initializedDbs = new WeakSet<Database.Database>();
const memoryGoals = new Map<string, SessionGoalRecord>();
const GOAL_MET_PATTERN = /\[GOAL_MET\]|\bGOAL_ACHIEVED\b/i;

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

function broadcastGoalUpdated(sessionId: string, goal: SessionGoalRecord | null): void {
  const serialized = JSON.stringify({
    kind: 'session_goal_updated',
    sessionId,
    goal,
    timestamp: new Date().toISOString(),
  });
  connectedClients.forEach((client) => {
    if (client.readyState === WS_OPEN_STATE) {
      try {
        client.send(serialized);
      } catch {
        // ignore broken socket
      }
    }
  });
}

export function parseGoalSlashCommand(text: string): ParsedGoalCommand | null {
  const trimmed = text.trim();
  if (!/^\/goal(?:\s|$)/i.test(trimmed)) {
    return null;
  }
  const rest = trimmed.replace(/^\/goal\s*/i, '').trim();
  if (!rest || rest.toLowerCase() === 'status') {
    return { action: 'status' };
  }
  const lower = rest.toLowerCase();
  if (lower === 'pause') return { action: 'pause' };
  if (lower === 'resume') return { action: 'resume' };
  if (lower === 'clear' || lower === 'stop' || lower === 'cancel') return { action: 'clear' };

  const maxMatch = /^--max[=\s]+(\d+)\s+([\s\S]+)$/i.exec(rest);
  if (maxMatch) {
    return {
      action: 'set',
      maxIterations: Math.min(25, Math.max(1, Number.parseInt(maxMatch[1], 10))),
      criteria: maxMatch[2].trim(),
    };
  }
  return { action: 'set', criteria: rest };
}

function extractLatestAssistantText(messages: readonly NormalizedMessage[]): string {
  let start = 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') {
      start = i + 1;
      break;
    }
  }
  const texts: string[] = [];
  let streamed = '';
  for (const msg of messages.slice(start)) {
    if (msg.kind === 'text' && msg.role === 'assistant' && typeof msg.content === 'string') {
      texts.push(msg.content);
    } else if (msg.kind === 'stream_delta' && typeof msg.delta === 'string') {
      streamed += msg.delta;
    }
  }
  return texts.join('\n').trim() || streamed.trim();
}

function rowToRecord(row: Record<string, unknown>): SessionGoalRecord {
  return {
    sessionId: String(row.session_id),
    criteria: String(row.criteria),
    status: String(row.status) as SessionGoalStatus,
    iteration: Number(row.iteration ?? 0),
    maxIterations: Number(row.max_iterations ?? 8),
    userId: row.user_id != null ? String(row.user_id) : null,
    lastNote: row.last_note != null ? String(row.last_note) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function upsertGoal(record: SessionGoalRecord): SessionGoalRecord {
  const db = openDb();
  if (!db) {
    memoryGoals.set(record.sessionId, record);
    broadcastGoalUpdated(record.sessionId, record);
    return record;
  }
  db.prepare(`
    INSERT INTO session_goals (
      session_id, criteria, status, iteration, max_iterations, user_id, last_note, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET
      criteria = excluded.criteria,
      status = excluded.status,
      iteration = excluded.iteration,
      max_iterations = excluded.max_iterations,
      user_id = excluded.user_id,
      last_note = excluded.last_note,
      updated_at = excluded.updated_at
  `).run(
    record.sessionId,
    record.criteria,
    record.status,
    record.iteration,
    record.maxIterations,
    record.userId != null ? String(record.userId) : null,
    record.lastNote,
    record.createdAt,
    record.updatedAt,
  );
  broadcastGoalUpdated(record.sessionId, record);
  return record;
}

export const goalLoopService = {
  getGoal(sessionId: string): SessionGoalRecord | null {
    const db = openDb();
    if (!db) {
      return memoryGoals.get(sessionId) ?? null;
    }
    const row = db
      .prepare('SELECT * FROM session_goals WHERE session_id = ? LIMIT 1')
      .get(sessionId) as Record<string, unknown> | undefined;
    return row ? rowToRecord(row) : null;
  },

  setGoal(input: {
    sessionId: string;
    criteria: string;
    maxIterations?: number;
    userId?: string | number | null;
  }): SessionGoalRecord {
    const now = new Date().toISOString();
    const maxIterations = Number.isFinite(Number(input.maxIterations))
      ? Math.min(25, Math.max(1, Math.round(Number(input.maxIterations))))
      : 8;
    return upsertGoal({
      sessionId: input.sessionId,
      criteria: input.criteria.trim(),
      status: 'active',
      iteration: 0,
      maxIterations,
      userId: input.userId ?? null,
      lastNote: 'Goal active. Include [GOAL_MET] when all acceptance criteria are verified.',
      createdAt: now,
      updatedAt: now,
    });
  },

  pauseGoal(sessionId: string): SessionGoalRecord | null {
    const existing = this.getGoal(sessionId);
    if (!existing) return null;
    return upsertGoal({
      ...existing,
      status: 'paused',
      lastNote: 'Paused by user.',
      updatedAt: new Date().toISOString(),
    });
  },

  resumeGoal(sessionId: string): SessionGoalRecord | null {
    const existing = this.getGoal(sessionId);
    if (!existing) return null;
    return upsertGoal({
      ...existing,
      status: 'active',
      iteration: existing.iteration >= existing.maxIterations ? 0 : existing.iteration,
      lastNote: 'Resumed by user.',
      updatedAt: new Date().toISOString(),
    });
  },

  clearGoal(sessionId: string): boolean {
    const db = openDb();
    if (!db) {
      const existed = memoryGoals.delete(sessionId);
      broadcastGoalUpdated(sessionId, null);
      return existed;
    }
    const info = db.prepare('DELETE FROM session_goals WHERE session_id = ?').run(sessionId);
    broadcastGoalUpdated(sessionId, null);
    return Number(info.changes ?? 0) > 0;
  },

  async onTurnCompleted(sessionId: string): Promise<{ action: 'none' | 'completed' | 'paused_max' | 'continued' }> {
    const goal = this.getGoal(sessionId);
    if (!goal || goal.status !== 'active') {
      return { action: 'none' };
    }

    // Never auto-continue if pending approvals or background work exist.
    if (
      providerRuntimeService.getPendingApprovalsForSession(sessionId).length > 0
      || providerRuntimeService.hasBackgroundWork(sessionId)
    ) {
      return { action: 'none' };
    }

    let latestText = '';
    const run = chatRunRegistry.getRun(sessionId);
    // A stopped or failed turn must never start another automated request.
    if (run?.status === 'running') return { action: 'none' };
    if (run && run.events.length > 0) {
      const terminal = run.events.find(event => event.kind === 'complete');
      if (terminal?.aborted || Number(terminal?.exitCode ?? 0) !== 0 || terminal?.continuing) {
        return { action: 'none' };
      }
      latestText = extractLatestAssistantText(run.events);
    }
    if (!latestText) {
      try {
        const history = await sessionsService.fetchHistory(sessionId, { limit: 20, offset: 0 });
        latestText = extractLatestAssistantText(history.messages);
      } catch {
        latestText = '';
      }
      // A user may have cleared or paused the goal while history loaded.
      const current = this.getGoal(sessionId);
      if (chatRunRegistry.getRun(sessionId) !== run || current?.status !== 'active'
        || current.updatedAt !== goal.updatedAt || current.criteria !== goal.criteria
        || current.iteration !== goal.iteration) return { action: 'none' };
    }

    if (latestText && GOAL_MET_PATTERN.test(latestText)) {
      upsertGoal({
        ...goal,
        status: 'completed',
        lastNote: 'Acceptance criteria satisfied ([GOAL_MET]).',
        updatedAt: new Date().toISOString(),
      });
      return { action: 'completed' };
    }

    const nextIteration = goal.iteration + 1;
    if (nextIteration > goal.maxIterations) {
      upsertGoal({
        ...goal,
        status: 'paused',
        lastNote: `Reached max iterations (${goal.maxIterations}). Use /goal resume or /goal clear.`,
        updatedAt: new Date().toISOString(),
      });
      return { action: 'paused_max' };
    }

    upsertGoal({
      ...goal,
      iteration: nextIteration,
      lastNote: `Auto-advancing iteration ${nextIteration}/${goal.maxIterations} toward goal.`,
      updatedAt: new Date().toISOString(),
    });

    const prompt = [
      `[Goal Loop — Iteration ${nextIteration}/${goal.maxIterations}]`,
      `Acceptance Criteria: ${goal.criteria}`,
      '',
      'Continue working toward the acceptance criteria above, verify your results (e.g. run tests/checks), and only once every criterion is genuinely satisfied, include `[GOAL_MET]` in your final response.',
    ].join('\n');

    void queueOrRunDetachedChatTurn(
      {
        sessionId,
        userId: goal.userId,
        content: prompt,
        options: lastTurnSettings(sessionId, { permissions: true }),
      },
      { runtime: providerRuntimeService },
    ).catch((error) => {
      console.warn('[GoalLoop] Failed to queue continuation turn:', error instanceof Error ? error.message : error);
    });

    return { action: 'continued' };
  },

  _resetForTests(): void {
    memoryGoals.clear();
  },
};
