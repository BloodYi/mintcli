import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';

import type Database from 'better-sqlite3';

import { getConnection } from '@/modules/database/index.js';
import { providerRuntimeService } from '@/modules/providers/index.js';
import {
  connectedClients,
  lastTurnSettings,
  queueOrRunDetachedChatTurn,
  WS_OPEN_STATE,
} from '@/modules/websocket/index.js';
import { AppError } from '@/shared/utils.js';

const execFileAsync = promisify(execFile);

export type PrWatchStatus = 'watching' | 'stopped' | 'completed';

export type PrSnapshot = {
  state: string;
  title: string;
  url: string;
  headRefName?: string;
  mergeable?: string;
  mergeStateStatus?: string;
  failedChecks: string[];
  commentCount: number;
  reviewCount: number;
  changesRequested: boolean;
};

export type PrWatchRecord = {
  id: string;
  sessionId: string;
  projectPath: string;
  prNumber: number;
  prTitle: string;
  prUrl: string;
  status: PrWatchStatus;
  pollIntervalSec: number;
  consecutiveCommentWakes: number;
  maxCommentWakes: number;
  lastState: PrSnapshot | null;
  lastEventSummary: string | null;
  lastCheckedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type PrSummaryItem = {
  number: number;
  title: string;
  url: string;
  state: string;
  headRefName: string;
  baseRefName: string;
  isDraft: boolean;
  mergeable: string;
  reviewDecision: string;
  updatedAt: string;
};

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS github_pr_watches (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  project_path TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  pr_title TEXT NOT NULL,
  pr_url TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'watching',
  poll_interval_sec INTEGER NOT NULL DEFAULT 120,
  consecutive_comment_wakes INTEGER NOT NULL DEFAULT 0,
  max_comment_wakes INTEGER NOT NULL DEFAULT 10,
  last_state_json TEXT,
  last_event_summary TEXT,
  last_checked_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_github_pr_watches_status ON github_pr_watches(status);
CREATE INDEX IF NOT EXISTS idx_github_pr_watches_project ON github_pr_watches(project_path);
`;

const initializedDbs = new WeakSet<Database.Database>();
const memoryWatches = new Map<string, PrWatchRecord>();
let pollTimer: ReturnType<typeof setInterval> | null = null;
let pollInProgress = false;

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

function broadcastWatchUpdate(watch: PrWatchRecord): void {
  const serialized = JSON.stringify({
    kind: 'github_pr_watch_updated',
    watch,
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

function rowToRecord(row: Record<string, unknown>): PrWatchRecord {
  let lastState: PrSnapshot | null = null;
  if (typeof row.last_state_json === 'string' && row.last_state_json) {
    try {
      lastState = JSON.parse(row.last_state_json) as PrSnapshot;
    } catch {
      lastState = null;
    }
  }
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    projectPath: String(row.project_path),
    prNumber: Number(row.pr_number),
    prTitle: String(row.pr_title),
    prUrl: String(row.pr_url),
    status: String(row.status) as PrWatchStatus,
    pollIntervalSec: Number(row.poll_interval_sec ?? 120),
    consecutiveCommentWakes: Number(row.consecutive_comment_wakes ?? 0),
    maxCommentWakes: Number(row.max_comment_wakes ?? 10),
    lastState,
    lastEventSummary: row.last_event_summary != null ? String(row.last_event_summary) : null,
    lastCheckedAt: row.last_checked_at != null ? String(row.last_checked_at) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function saveWatch(record: PrWatchRecord): PrWatchRecord {
  const db = openDb();
  if (!db) {
    memoryWatches.set(record.id, record);
    broadcastWatchUpdate(record);
    return record;
  }
  db.prepare(`
    INSERT INTO github_pr_watches (
      id, session_id, project_path, pr_number, pr_title, pr_url, status,
      poll_interval_sec, consecutive_comment_wakes, max_comment_wakes,
      last_state_json, last_event_summary, last_checked_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      pr_title = excluded.pr_title,
      pr_url = excluded.pr_url,
      status = excluded.status,
      poll_interval_sec = excluded.poll_interval_sec,
      consecutive_comment_wakes = excluded.consecutive_comment_wakes,
      max_comment_wakes = excluded.max_comment_wakes,
      last_state_json = excluded.last_state_json,
      last_event_summary = excluded.last_event_summary,
      last_checked_at = excluded.last_checked_at,
      updated_at = excluded.updated_at
  `).run(
    record.id,
    record.sessionId,
    record.projectPath,
    record.prNumber,
    record.prTitle,
    record.prUrl,
    record.status,
    record.pollIntervalSec,
    record.consecutiveCommentWakes,
    record.maxCommentWakes,
    record.lastState ? JSON.stringify(record.lastState) : null,
    record.lastEventSummary,
    record.lastCheckedAt,
    record.createdAt,
    record.updatedAt,
  );
  broadcastWatchUpdate(record);
  return record;
}

/**
 * Pure state-diffing evaluator for Babysit PR: determines whether a PR watch
 * should stop (merged/closed/comment loop limit) or wake the linked agent session.
 */
export function evaluatePrWatchDelta(
  prev: PrSnapshot | null,
  next: PrSnapshot,
  consecutiveCommentWakes: number,
  maxCommentWakes: number,
): {
  shouldStop: boolean;
  stopReason?: string;
  shouldWake: boolean;
  commentOnlyWake: boolean;
  reasons: string[];
} {
  const upperState = (next.state || '').toUpperCase();
  if (upperState === 'MERGED' || upperState === 'CLOSED') {
    return {
      shouldStop: true,
      stopReason: `PR is now ${upperState}. Watch completed automatically.`,
      shouldWake: false,
      commentOnlyWake: false,
      reasons: [],
    };
  }

  const reasons: string[] = [];
  let hasActionableNonComment = false;

  const prevFailed = new Set(prev?.failedChecks ?? []);
  const newlyFailed = next.failedChecks.filter((name) => !prevFailed.has(name));
  if (newlyFailed.length > 0) {
    reasons.push(`CI checks failed: ${newlyFailed.join(', ')}`);
    hasActionableNonComment = true;
  }

  const prevConflict = prev?.mergeable === 'CONFLICTING' || prev?.mergeStateStatus === 'DIRTY';
  const nextConflict = next.mergeable === 'CONFLICTING' || next.mergeStateStatus === 'DIRTY';
  if (nextConflict && !prevConflict) {
    reasons.push('PR has merge conflicts with the base branch.');
    hasActionableNonComment = true;
  }

  const newComments = prev ? Math.max(0, next.commentCount - prev.commentCount) : 0;
  const newReviews = prev ? Math.max(0, next.reviewCount - prev.reviewCount) : 0;
  if (newComments > 0 || newReviews > 0) {
    reasons.push(`New PR activity: ${newComments} comment(s), ${newReviews} review(s).`);
  }
  if (next.changesRequested && !prev?.changesRequested) {
    reasons.push('A reviewer requested changes on the PR.');
  }

  if (reasons.length === 0) {
    return { shouldStop: false, shouldWake: false, commentOnlyWake: false, reasons: [] };
  }

  const commentOnlyWake = !hasActionableNonComment;
  if (commentOnlyWake && consecutiveCommentWakes >= maxCommentWakes) {
    return {
      shouldStop: true,
      stopReason: `Reached max consecutive comment wakes (${maxCommentWakes}). Stopped watch to prevent loops.`,
      shouldWake: false,
      commentOnlyWake: true,
      reasons,
    };
  }

  return {
    shouldStop: false,
    shouldWake: true,
    commentOnlyWake,
    reasons,
  };
}

export async function listRepoPullRequests(projectPath: string): Promise<PrSummaryItem[]> {
  try {
    const { stdout } = await execFileAsync(
      'gh',
      [
        'pr',
        'list',
        '--limit',
        '25',
        '--state',
        'open',
        '--json',
        'number,title,url,state,headRefName,baseRefName,isDraft,mergeable,reviewDecision,updatedAt',
      ],
      { cwd: projectPath, timeout: 15_000, maxBuffer: 2 * 1024 * 1024 },
    );
    const parsed = JSON.parse(stdout || '[]');
    return Array.isArray(parsed) ? (parsed as PrSummaryItem[]) : [];
  } catch (error) {
    throw new AppError(
      `Failed to list GitHub PRs via gh CLI: ${error instanceof Error ? error.message : String(error)}`,
      { code: 'GH_PR_LIST_FAILED', statusCode: 400 },
    );
  }
}

export async function inspectPullRequestState(projectPath: string, prNumber: number): Promise<PrSnapshot> {
  const { stdout } = await execFileAsync(
    'gh',
    [
      'pr',
      'view',
      String(prNumber),
      '--json',
      'state,title,url,headRefName,mergeable,mergeStateStatus,statusCheckRollup,comments,reviews,reviewDecision',
    ],
    { cwd: projectPath, timeout: 15_000, maxBuffer: 2 * 1024 * 1024 },
  );
  const raw = JSON.parse(stdout || '{}') as Record<string, unknown>;
  const rollup = Array.isArray(raw.statusCheckRollup) ? (raw.statusCheckRollup as Array<Record<string, unknown>>) : [];
  const failedChecks = rollup
    .filter((item) => {
      const conclusion = String(item.conclusion || item.state || '').toUpperCase();
      return ['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED'].includes(conclusion);
    })
    .map((item) => String(item.name || item.context || 'check'));

  const comments = Array.isArray(raw.comments) ? raw.comments : [];
  const reviews = Array.isArray(raw.reviews) ? raw.reviews : [];

  return {
    state: String(raw.state || 'OPEN'),
    title: String(raw.title || `PR #${prNumber}`),
    url: String(raw.url || ''),
    headRefName: typeof raw.headRefName === 'string' ? raw.headRefName : undefined,
    mergeable: typeof raw.mergeable === 'string' ? raw.mergeable : undefined,
    mergeStateStatus: typeof raw.mergeStateStatus === 'string' ? raw.mergeStateStatus : undefined,
    failedChecks,
    commentCount: comments.length,
    reviewCount: reviews.length,
    changesRequested: String(raw.reviewDecision || '').toUpperCase() === 'CHANGES_REQUESTED',
  };
}

export const prWatchService = {
  listWatches(projectPath?: string): PrWatchRecord[] {
    const db = openDb();
    if (!db) {
      const all = Array.from(memoryWatches.values());
      return projectPath ? all.filter((w) => w.projectPath === projectPath) : all;
    }
    const rows = projectPath
      ? (db
          .prepare('SELECT * FROM github_pr_watches WHERE project_path = ? ORDER BY updated_at DESC LIMIT 50')
          .all(projectPath) as Array<Record<string, unknown>>)
      : (db
          .prepare('SELECT * FROM github_pr_watches ORDER BY updated_at DESC LIMIT 100')
          .all() as Array<Record<string, unknown>>);
    return rows.map(rowToRecord);
  },

  async startWatch(input: {
    sessionId: string;
    projectPath: string;
    prNumber: number;
    pollIntervalSec?: number;
    maxCommentWakes?: number;
  }): Promise<PrWatchRecord> {
    if (!input.sessionId || !input.projectPath || !Number.isInteger(input.prNumber) || input.prNumber <= 0) {
      throw new AppError('sessionId, projectPath, and valid prNumber are required.', {
        code: 'PR_WATCH_INVALID_INPUT',
        statusCode: 400,
      });
    }
    const snapshot = await inspectPullRequestState(input.projectPath, input.prNumber);
    const now = new Date().toISOString();
    const record: PrWatchRecord = {
      id: randomUUID(),
      sessionId: input.sessionId,
      projectPath: input.projectPath,
      prNumber: input.prNumber,
      prTitle: snapshot.title,
      prUrl: snapshot.url,
      status: snapshot.state.toUpperCase() === 'OPEN' ? 'watching' : 'completed',
      pollIntervalSec: Math.min(900, Math.max(30, Math.round(input.pollIntervalSec ?? 120))),
      consecutiveCommentWakes: 0,
      maxCommentWakes: Math.min(30, Math.max(1, Math.round(input.maxCommentWakes ?? 10))),
      lastState: snapshot,
      lastEventSummary: `Watching PR #${input.prNumber} (${snapshot.failedChecks.length} failing check(s)).`,
      lastCheckedAt: now,
      createdAt: now,
      updatedAt: now,
    };
    return saveWatch(record);
  },

  stopWatch(watchId: string): PrWatchRecord | null {
    const existing = this.listWatches().find((w) => w.id === watchId);
    if (!existing) return null;
    return saveWatch({
      ...existing,
      status: 'stopped',
      lastEventSummary: 'Watch stopped by user.',
      updatedAt: new Date().toISOString(),
    });
  },

  async pollWatch(watchId: string): Promise<PrWatchRecord | null> {
    const watch = this.listWatches().find((w) => w.id === watchId);
    if (!watch || watch.status !== 'watching') {
      return watch ?? null;
    }

    const next = await inspectPullRequestState(watch.projectPath, watch.prNumber);
    const evalResult = evaluatePrWatchDelta(
      watch.lastState,
      next,
      watch.consecutiveCommentWakes,
      watch.maxCommentWakes,
    );
    const now = new Date().toISOString();

    if (evalResult.shouldStop) {
      return saveWatch({
        ...watch,
        prTitle: next.title,
        prUrl: next.url || watch.prUrl,
        status: 'completed',
        lastState: next,
        lastEventSummary: evalResult.stopReason || 'PR watch completed.',
        lastCheckedAt: now,
        updatedAt: now,
      });
    }

    const nextCommentWakes = evalResult.shouldWake
      ? (evalResult.commentOnlyWake ? watch.consecutiveCommentWakes + 1 : 0)
      : watch.consecutiveCommentWakes;

    const updated = saveWatch({
      ...watch,
      prTitle: next.title,
      prUrl: next.url || watch.prUrl,
      consecutiveCommentWakes: nextCommentWakes,
      lastState: next,
      lastEventSummary: evalResult.shouldWake
        ? `Woke agent: ${evalResult.reasons.join(' | ')}`
        : 'Checked PR — no new issues.',
      lastCheckedAt: now,
      updatedAt: now,
    });

    if (evalResult.shouldWake) {
      const prompt = [
        `[PR Watch Alert — PR #${watch.prNumber}: ${next.title}]`,
        `URL: ${next.url}`,
        'Detected updates requiring attention:',
        ...evalResult.reasons.map((r) => `- ${r}`),
        '',
        'Inspect the PR details (`gh pr view` / `gh pr checks`), address the CI failures, conflicts, or review feedback cleanly, run verification, and push if appropriate.',
      ].join('\n');

      void queueOrRunDetachedChatTurn(
        {
          sessionId: watch.sessionId,
          userId: null,
          content: prompt,
          options: {
            ...lastTurnSettings(watch.sessionId, { permissions: false }),
            cwd: watch.projectPath,
            projectPath: watch.projectPath,
          },
        },
        { runtime: providerRuntimeService },
      ).catch((error) => {
        console.warn('[PRWatch] Failed to wake session:', error instanceof Error ? error.message : error);
      });
    }

    return updated;
  },

  async pollAllActive(): Promise<void> {
    if (pollInProgress) return;
    pollInProgress = true;
    try {
      const active = this.listWatches().filter((w) => w.status === 'watching');
      for (const watch of active) {
        const last = watch.lastCheckedAt ? Date.parse(watch.lastCheckedAt) : 0;
        if (Date.now() - last < watch.pollIntervalSec * 1000) {
          continue;
        }
        await this.pollWatch(watch.id).catch(() => undefined);
      }
    } finally {
      pollInProgress = false;
    }
  },

  startPoller(): void {
    if (pollTimer) return;
    pollTimer = setInterval(() => {
      void this.pollAllActive();
    }, 60_000);
    pollTimer.unref?.();
  },

  stopPoller(): void {
    if (!pollTimer) return;
    clearInterval(pollTimer);
    pollTimer = null;
  },

  _resetForTests(): void {
    memoryWatches.clear();
  },
};
