import {
  agentConnectionsService,
  resolveCanonicalConnectionIdForTurn,
} from '@/modules/agent-connections/index.js';
import {
  accountQuotasDb,
  featureDatabase,
  sessionsDb,
} from '@/modules/database/index.js';
import {
  notifyRunFailed,
  notifyWorkspaceReminder,
} from '@/modules/notifications/index.js';
import {
  providerRuntimeService,
  sessionsService,
} from '@/modules/providers/index.js';
import {
  chatRunRegistry,
  connectedClients,
  lastTurnSettings,
  runDetachedChatTurn,
  WS_OPEN_STATE,
  type ProviderRuntimeGateway,
} from '@/modules/websocket/index.js';
import type { AnyRecord, NormalizedMessage } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

import { scheduledMessagesService } from './scheduled-messages.service.js';
import {
  MAX_FUTURE_RESET_MS,
  parseUsageLimitReset,
  RESET_FIRE_BUFFER_MS,
  usageLimitRecoveryService,
} from './usage-limit-recovery.service.js';

/** Lifecycle state of a session's persistent quota auto-continue watcher. */
export type QuotaAutoContinueStatus =
  | 'armed'
  | 'waiting_reset'
  | 'resuming'
  | 'completed'
  | 'paused'
  | 'disabled';

/** Quota window currently preventing the session from running on its locked account. */
export type QuotaAutoContinueBlockingWindow = '5h' | 'weekly' | 'cycle' | 'unknown';

/** Compact summary of one quota window (5h, weekly, or billing cycle) for UI and scheduling. */
export type QuotaAutoContinueWindowSummary = {
  kind: '5h' | 'weekly' | 'cycle' | 'other';
  label: string;
  remainingPercent: number | null;
  resetsAt: string | null;
  exhausted: boolean;
};

/** Compact snapshot of the locked account's quota state shown in the chat UI. */
export type QuotaAutoContinueSnapshotSummary = {
  checkedAt: string | null;
  fiveHour: QuotaAutoContinueWindowSummary | null;
  weekly: QuotaAutoContinueWindowSummary | null;
  exhausted: boolean;
  blockingWindow: QuotaAutoContinueBlockingWindow | null;
  nextResetAt: string | null;
};

/** Persisted per-session quota auto-continue record exposed over REST and WebSocket. */
export type QuotaAutoContinueState = {
  sessionId: string;
  userId: number | null;
  provider: string;
  /** Canonical account id (`provider:accountId`) locked for this session; never switches accounts. */
  connectionId: string | null;
  enabled: boolean;
  status: QuotaAutoContinueStatus;
  blockingWindow: QuotaAutoContinueBlockingWindow | null;
  nextResumeAt: string | null;
  resumeCount: number;
  consecutiveNormalContinues: number;
  consecutiveCheckRetries: number;
  customPrompt: string | null;
  lastQuota: QuotaAutoContinueSnapshotSummary | null;
  lastNote: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
};

/** Detailed inspection result of an account quota snapshot for auto-continue decisions. */
export type QuotaInspection = {
  known: boolean;
  managed: boolean;
  authExpired: boolean;
  exhausted: boolean;
  blockingWindow: QuotaAutoContinueBlockingWindow | null;
  nextResetAtMs: number | null;
  fiveHour: QuotaAutoContinueWindowSummary | null;
  weekly: QuotaAutoContinueWindowSummary | null;
  windows: QuotaAutoContinueWindowSummary[];
  needsRefresh: boolean;
  checkedAtMs: number | null;
};

/** Parsed outcome of a finished provider run used to distinguish quota stops from task completion. */
export type AutoContinueTurnOutcome = {
  hitUsageLimit: boolean;
  parsedResetAtIso: string | null;
  errorText: string | null;
  hasNonZeroExit: boolean;
  continuing: boolean;
  taskCompletedMarker: boolean;
  taskContinueMarker: boolean;
  taskBlockedMarker: boolean;
  latestAssistantText: string;
};

type QuotaAutoContinueRow = {
  session_id: string;
  user_id: number | null;
  provider: string;
  connection_id: string | null;
  enabled: number;
  status: string;
  blocking_window: string | null;
  next_resume_at: string | null;
  resume_count: number;
  consecutive_normal_continues: number;
  consecutive_check_retries: number;
  custom_prompt: string | null;
  last_quota_json: string | null;
  last_note: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
};

type RunLike = {
  events: readonly NormalizedMessage[];
} | null;

type SessionLike = {
  session_id: string;
  provider: string;
  model?: string | null;
  isArchived?: number;
};

type ServiceDeps = {
  fetchQuota: (connectionId: string, force: boolean, userId?: number) => Promise<AnyRecord | null>;
  getCachedQuota: (connectionId: string) => AnyRecord | null;
  resolveConnectionId: (provider: string, rawConnectionId?: string | null) => Promise<string | null>;
  dispatchTurn: (input: {
    sessionId: string;
    userId: string | number | null;
    content: string;
    options: AnyRecord;
  }) => Promise<{ started: boolean; error: string | null }>;
  getSession: (sessionId: string) => SessionLike | null;
  getLastTurnSettings: (sessionId: string, include: { permissions: boolean }) => AnyRecord;
  fetchHistory: (sessionId: string) => Promise<{ messages: NormalizedMessage[] }>;
  isProcessing: (sessionId: string) => boolean;
  hasBackgroundWork: (sessionId: string) => boolean;
  hasPendingApprovals: (sessionId: string) => boolean;
  now: () => number;
};

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS quota_auto_continue_sessions (
  session_id TEXT PRIMARY KEY,
  user_id INTEGER,
  provider TEXT NOT NULL,
  connection_id TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'armed',
  blocking_window TEXT,
  next_resume_at TEXT,
  resume_count INTEGER NOT NULL DEFAULT 0,
  consecutive_normal_continues INTEGER NOT NULL DEFAULT 0,
  consecutive_check_retries INTEGER NOT NULL DEFAULT 0,
  custom_prompt TEXT,
  last_quota_json TEXT,
  last_note TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_quota_auto_continue_waiting
  ON quota_auto_continue_sessions(enabled, status, next_resume_at);
`;

const QUOTA_PROVIDERS = new Set(['antigravity', 'codex', 'claude', 'cursor']);
/** Max single setTimeout slice so multi-day weekly waits avoid 32-bit timer overflow and clock drift. */
const MAX_TIMER_SLICE_MS = 6 * 60 * 60 * 1000;
/** Timeout guard for live quota reads before falling back to cached state or direct resume. */
const LIVE_QUOTA_TIMEOUT_MS = 18_000;
/** Cap consecutive non-quota `[TASK_CONTINUE]` hops per quota cycle to prevent runaway loops. */
const MAX_CONSECUTIVE_NORMAL_CONTINUES = 10;
/** Cap how long a snapshot with no reset timestamp is trusted as exhausted. */
const MAX_UNTIMED_EXHAUSTED_AGE_MS = 6 * 60 * 60 * 1000;
/** Delays (ms) when a reported reset instant already passed but live quota still reports 0%. */
const ROLLOVER_RETRY_DELAYS_MS = [15_000, 30_000, 60_000, 120_000, 300_000] as const;
/** Delays (ms) when neither error text nor quota API provides a concrete reset timestamp. */
const UNKNOWN_RESET_RETRY_DELAYS_MS = [5 * 60_000, 10 * 60_000, 15 * 60_000] as const;

const TASK_COMPLETED_RE = /\[TASK_COMPLETED\]|\[GOAL_MET\]|\bGOAL_ACHIEVED\b/i;
const TASK_CONTINUE_RE = /\[TASK_CONTINUE\]/i;
const TASK_BLOCKED_RE = /\[TASK_BLOCKED\]/i;

const openDb = featureDatabase('Quota auto-continue', SCHEMA_SQL);
const memoryRecords = new Map<string, QuotaAutoContinueState>();
const sessionTimers = new Map<string, ReturnType<typeof setTimeout>>();
const inFlightResumes = new Set<string>();
let activeRuntime: ProviderRuntimeGateway | null = null;

function isQuotaProvider(provider: string): provider is 'antigravity' | 'codex' | 'claude' | 'cursor' {
  return QUOTA_PROVIDERS.has(provider);
}

function toResetMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value > 1e12 ? Math.round(value) : Math.round(value * 1000);
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value.trim());
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

function toPercent(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) {
    return null;
  }
  return Number(value.toFixed(1));
}

function isFiveHourWindow(win: AnyRecord): boolean {
  const type = String(win.type ?? '').trim().toLowerCase();
  const bucket = String(win.bucket ?? '').trim().toLowerCase();
  const minutes = typeof win.minutes === 'number' && Number.isFinite(win.minutes) ? win.minutes : null;
  return (
    type === 'five_hour'
    || minutes === 300
    || (minutes !== null && minutes > 0 && minutes < 1440)
    || /^five[\s_-]*hour\b|^5\s*小时|^5h\b/.test(bucket)
  );
}

function isWeeklyWindow(win: AnyRecord): boolean {
  const type = String(win.type ?? '').trim().toLowerCase();
  const bucket = String(win.bucket ?? '').trim().toLowerCase();
  const minutes = typeof win.minutes === 'number' && Number.isFinite(win.minutes) ? win.minutes : null;
  return (
    type === 'weekly'
    || (minutes !== null && minutes >= 7200)
    || /^weekly\b|每周|^7\s*天/.test(bucket)
  );
}

function antigravityGroupForModel(model?: string | null): 'gemini' | 'claude_gpt' | 'argon' {
  const clean = (model ?? '').trim().toLowerCase();
  if (!clean || clean === 'default') return 'gemini';
  if (clean.includes('claude') || clean.includes('gpt') || /^(o1|o3|o4)\b/.test(clean)) return 'claude_gpt';
  if (clean.includes('argon')) return 'argon';
  return 'gemini';
}

function selectRelevantWindows(provider: string, rawWindows: AnyRecord[], model?: string | null): AnyRecord[] {
  if (!rawWindows.length) return [];

  if (provider === 'antigravity') {
    const group = antigravityGroupForModel(model);
    const hasModelField = rawWindows.some((win) => Boolean(String(win.model ?? '').trim()));
    if (!hasModelField) {
      return rawWindows.filter((win) => !/argon/i.test(String(win.bucket ?? '')));
    }
    const matches = (win: AnyRecord, target: 'gemini' | 'claude_gpt' | 'argon'): boolean => {
      const m = String(win.model ?? '').trim().toLowerCase();
      const b = String(win.bucket ?? '').trim().toLowerCase();
      const isArgon = m.includes('argon') || b.includes('argon');
      if (target === 'claude_gpt') return m.includes('claude') || m.includes('gpt');
      if (target === 'argon') return isArgon;
      return m.includes('gemini') && !isArgon;
    };
    let filtered = rawWindows.filter((win) => matches(win, group));
    if (!filtered.length && group === 'argon') {
      filtered = rawWindows.filter((win) => matches(win, 'gemini'));
    }
    if (!filtered.length) {
      filtered = rawWindows.filter((win) => !/argon/i.test(`${win.model ?? ''} ${win.bucket ?? ''}`));
    }
    return filtered.length ? filtered : rawWindows;
  }

  if (provider === 'codex') {
    const primary = rawWindows.filter((win) => /^(codex|chatgpt|gpt)$/i.test(String(win.bucket ?? '').trim()));
    if (primary.length) return primary;
    const firstBucket = String(rawWindows[0]?.bucket ?? '').trim().toLowerCase();
    return rawWindows.filter((win) => String(win.bucket ?? '').trim().toLowerCase() === firstBucket);
  }

  if (provider === 'claude') {
    const cleanModel = (model ?? '').trim().toLowerCase();
    return rawWindows.filter((win) => {
      const bucket = String(win.bucket ?? '').trim();
      if (isFiveHourWindow(win)) return true;
      if (!isWeeklyWindow(win)) return true;
      const scopedMatch = /\((.+?)(?:\s+only)?\)/i.exec(bucket);
      if (!scopedMatch || /^all models$/i.test(scopedMatch[1].trim())) return true;
      const scope = scopedMatch[1].trim().toLowerCase();
      return Boolean(cleanModel && cleanModel.includes(scope));
    });
  }

  return rawWindows;
}

/**
 * Pure inspector used by quotaAutoContinueService and unit tests to evaluate whether an account's
 * 5h, weekly, or billing-cycle quota is exhausted and determine the exact next unblock timestamp.
 */
export function inspectQuotaSnapshotForAutoContinue(
  provider: string,
  snapshot: AnyRecord | null | undefined,
  options?: { model?: string | null; nowMs?: number },
): QuotaInspection {
  const nowMs = options?.nowMs ?? Date.now();
  if (!snapshot || typeof snapshot !== 'object') {
    return {
      known: false,
      managed: false,
      authExpired: false,
      exhausted: false,
      blockingWindow: null,
      nextResetAtMs: null,
      fiveHour: null,
      weekly: null,
      windows: [],
      needsRefresh: false,
      checkedAtMs: null,
    };
  }

  const checkedAtMs = typeof snapshot.checkedAt === 'number' && Number.isFinite(snapshot.checkedAt)
    ? snapshot.checkedAt
    : null;
  if (snapshot.status === 'auth_expired' || snapshot.authExpired === true) {
    return {
      known: false,
      managed: false,
      authExpired: true,
      exhausted: false,
      blockingWindow: null,
      nextResetAtMs: null,
      fiveHour: null,
      weekly: null,
      windows: [],
      needsRefresh: false,
      checkedAtMs,
    };
  }
  if (snapshot.status === 'managed' || snapshot.quotaMode === 'managed') {
    return {
      known: true,
      managed: true,
      authExpired: false,
      exhausted: false,
      blockingWindow: null,
      nextResetAtMs: null,
      fiveHour: null,
      weekly: null,
      windows: [],
      needsRefresh: false,
      checkedAtMs,
    };
  }

  const rawWindows = Array.isArray(snapshot.windows)
    ? (snapshot.windows.filter((item): item is AnyRecord => Boolean(item && typeof item === 'object')))
    : [];
  const relevant = selectRelevantWindows(provider, rawWindows, options?.model);
  if (!relevant.length) {
    return {
      known: false,
      managed: false,
      authExpired: false,
      exhausted: false,
      blockingWindow: null,
      nextResetAtMs: null,
      fiveHour: null,
      weekly: null,
      windows: [],
      needsRefresh: false,
      checkedAtMs,
    };
  }

  const snapshotFreshEnough = checkedAtMs === null || nowMs - checkedAtMs <= MAX_UNTIMED_EXHAUSTED_AGE_MS;
  let needsRefresh = false;
  const summaries: QuotaAutoContinueWindowSummary[] = [];
  let fiveHour: QuotaAutoContinueWindowSummary | null = null;
  let weekly: QuotaAutoContinueWindowSummary | null = null;

  const exhaustedEntries: { kind: QuotaAutoContinueBlockingWindow; resetsAtMs: number | null }[] = [];

  for (const win of relevant) {
    const remainingPercent = toPercent(win.remainingPercent);
    const resetsAtMs = toResetMs(win.resetsAt);
    const kind: QuotaAutoContinueWindowSummary['kind'] = isFiveHourWindow(win)
      ? '5h'
      : isWeeklyWindow(win)
        ? 'weekly'
        : provider === 'cursor'
          ? 'cycle'
          : 'other';

    let exhausted = false;
    if (remainingPercent !== null && remainingPercent <= 0) {
      if (resetsAtMs !== null) {
        if (resetsAtMs > nowMs) {
          exhausted = true;
        } else {
          // The reset timestamp already passed; a stale 0% snapshot must be refreshed live.
          needsRefresh = true;
        }
      } else if (snapshotFreshEnough) {
        exhausted = true;
      } else {
        needsRefresh = true;
      }
    }

    const label = kind === '5h'
      ? '5h'
      : kind === 'weekly'
        ? '周额度'
        : String(win.bucket ?? win.type ?? '周期额度').trim() || '周期额度';

    const summary: QuotaAutoContinueWindowSummary = {
      kind,
      label,
      remainingPercent,
      resetsAt: resetsAtMs !== null ? new Date(resetsAtMs).toISOString() : null,
      exhausted,
    };
    summaries.push(summary);

    if (kind === '5h') {
      if (!fiveHour || (summary.remainingPercent !== null && (fiveHour.remainingPercent === null || summary.remainingPercent < fiveHour.remainingPercent))) {
        fiveHour = summary;
      }
    } else if (kind === 'weekly') {
      if (!weekly || (summary.remainingPercent !== null && (weekly.remainingPercent === null || summary.remainingPercent < weekly.remainingPercent))) {
        weekly = summary;
      }
    }

    if (exhausted) {
      const blockingKind: QuotaAutoContinueBlockingWindow = kind === 'other' ? 'unknown' : kind;
      exhaustedEntries.push({ kind: blockingKind, resetsAtMs });
    }
  }

  // Codex explicitly flags `ordinaryUsageAllowed === false` when rate-limited even if rounding differs.
  if (provider === 'codex' && snapshot.ordinaryUsageAllowed === false && exhaustedEntries.length === 0) {
    const activeResetWindows = summaries
      .map((item) => ({
        kind: (item.kind === 'other' ? 'unknown' : item.kind) as QuotaAutoContinueBlockingWindow,
        resetsAtMs: item.resetsAt ? Date.parse(item.resetsAt) : null,
      }))
      .filter((item) => item.resetsAtMs === null || item.resetsAtMs > nowMs);
    if (activeResetWindows.length > 0) {
      const earliestFuture = activeResetWindows
        .filter((item) => item.resetsAtMs !== null)
        .sort((a, b) => (a.resetsAtMs! - b.resetsAtMs!))[0];
      exhaustedEntries.push(earliestFuture ?? { kind: '5h', resetsAtMs: null });
    }
  }

  // When multiple windows are exhausted (e.g. both 5h and weekly), the account stays blocked until
  // the LATEST exhausted window resets so we never wake up into an immediately failing turn.
  let blockingWindow: QuotaAutoContinueBlockingWindow | null = null;
  let nextResetAtMs: number | null = null;

  if (exhaustedEntries.length > 0) {
    const timed = exhaustedEntries.filter((entry) => entry.resetsAtMs !== null && entry.resetsAtMs > nowMs);
    if (timed.length > 0) {
      timed.sort((a, b) => b.resetsAtMs! - a.resetsAtMs!);
      nextResetAtMs = timed[0].resetsAtMs!;
      const weeklyBlocks = timed.some((entry) => entry.kind === 'weekly' && entry.resetsAtMs === nextResetAtMs);
      blockingWindow = weeklyBlocks ? 'weekly' : timed[0].kind;
    } else {
      const hasWeekly = exhaustedEntries.some((entry) => entry.kind === 'weekly');
      const hasFiveHour = exhaustedEntries.some((entry) => entry.kind === '5h');
      blockingWindow = hasWeekly ? 'weekly' : hasFiveHour ? '5h' : exhaustedEntries[0].kind;
    }
  }

  return {
    known: summaries.some((item) => item.remainingPercent !== null || item.resetsAt !== null),
    managed: false,
    authExpired: false,
    exhausted: exhaustedEntries.length > 0,
    blockingWindow,
    nextResetAtMs,
    fiveHour,
    weekly,
    windows: summaries,
    needsRefresh,
    checkedAtMs,
  };
}

function toSnapshotSummary(inspection: QuotaInspection): QuotaAutoContinueSnapshotSummary | null {
  if (!inspection.known && !inspection.fiveHour && !inspection.weekly) return null;
  return {
    checkedAt: inspection.checkedAtMs ? new Date(inspection.checkedAtMs).toISOString() : null,
    fiveHour: inspection.fiveHour,
    weekly: inspection.weekly,
    exhausted: inspection.exhausted,
    blockingWindow: inspection.blockingWindow,
    nextResetAt: inspection.nextResetAtMs ? new Date(inspection.nextResetAtMs).toISOString() : null,
  };
}

/**
 * Pure prompt builder used by quotaAutoContinueService and unit tests when automatically resuming
 * a task after a quota reset or explicit step continuation.
 */
export function buildAutoContinuePrompt(customPrompt?: string | null, resumeCount = 1): string {
  const custom = typeof customPrompt === 'string' ? customPrompt.trim() : '';
  const lines = [
    `[自动进行 · 额度已恢复（第 ${Math.max(1, resumeCount)} 次续跑）]`,
    custom || '当前账号的额度已刷新，请从上次中断的位置继续执行尚未完成的任务，不要中途停下来询问是否继续，直接推进并做好验证。',
    '',
    '完成状态约定：',
    '- 当整项任务已经全部完成且验证通过时，请在回复最后单独一行输出 `[TASK_COMPLETED]`。',
    '- 若仅因单轮步数限制暂停但仍有明确剩余工作，请在回复最后单独一行输出 `[TASK_CONTINUE]`。',
    '- 若遇到必须由用户亲自决策或提供凭证/授权的阻塞，请说明原因并在最后输出 `[TASK_BLOCKED]`。',
  ];
  return lines.join('\n');
}

/**
 * Pure turn-event evaluator used by quotaAutoContinueService and unit tests to distinguish
 * quota exhaustion from clean completion, step continuation, or user-blocked states.
 */
export function evaluateTurnOutcomeForAutoContinue(
  events: readonly NormalizedMessage[],
  nowMs = Date.now(),
): AutoContinueTurnOutcome {
  let lastUserIdx = -1;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i]?.role === 'user') {
      lastUserIdx = i;
      break;
    }
  }
  const relevant = lastUserIdx >= 0 ? events.slice(lastUserIdx + 1) : events;

  const errorParts: string[] = [];
  const assistantParts: string[] = [];
  let streamed = '';
  let hasNonZeroExit = false;
  let continuing = false;

  for (const event of relevant) {
    if (!event) continue;
    if (event.kind === 'error') {
      const text = typeof event.content === 'string'
        ? event.content
        : typeof event.error === 'string'
          ? event.error
          : '';
      if (text.trim()) errorParts.push(text.trim());
    } else if (event.kind === 'text' && event.role === 'assistant' && typeof event.content === 'string') {
      if (event.content.trim()) assistantParts.push(event.content.trim());
    } else if (event.kind === 'stream_delta' && typeof event.delta === 'string') {
      streamed += event.delta;
    } else if ((event.kind as string) === 'text_delta' && typeof event.content === 'string') {
      streamed = event.content;
    } else if (event.kind === 'complete') {
      if (event.continuing === true) continuing = true;
      if (Number(event.exitCode ?? 0) !== 0 || event.success === false) {
        hasNonZeroExit = true;
      }
    }
  }

  const errorText = errorParts.join('\n').trim() || null;
  const latestAssistantText = assistantParts.join('\n').trim() || streamed.trim();
  const combinedForLimit = [errorText, latestAssistantText].filter(Boolean).join('\n');
  const parsedLimit = parseUsageLimitReset(combinedForLimit, nowMs);

  return {
    hitUsageLimit: parsedLimit.isUsageLimit,
    parsedResetAtIso: parsedLimit.resetAtIso,
    errorText,
    hasNonZeroExit,
    continuing,
    taskCompletedMarker: TASK_COMPLETED_RE.test(latestAssistantText),
    taskContinueMarker: TASK_CONTINUE_RE.test(latestAssistantText),
    taskBlockedMarker: TASK_BLOCKED_RE.test(latestAssistantText),
    latestAssistantText,
  };
}

/**
 * Pure retry-delay helper used by quotaAutoContinueService and unit tests when a quota window's
 * rollover lags behind its reported reset instant or when no reset timestamp was reported.
 */
export function computeQuotaRetryDelayMs(consecutiveRetries: number, hasKnownWindowReset: boolean): number {
  const table = hasKnownWindowReset ? ROLLOVER_RETRY_DELAYS_MS : UNKNOWN_RESET_RETRY_DELAYS_MS;
  const index = Math.max(0, Math.min(table.length - 1, Math.floor(consecutiveRetries)));
  return table[index];
}

function blockingWindowLabel(window: QuotaAutoContinueBlockingWindow | null): string {
  if (window === 'weekly') return '周额度';
  if (window === '5h') return '5h 额度';
  if (window === 'cycle') return '周期额度';
  return '额度';
}

function toRuntimeConnectionId(provider: string, canonicalId: string | null): string | undefined {
  if (!canonicalId) return undefined;
  if (canonicalId.startsWith('api:')) return canonicalId;
  const prefix = `${provider}:`;
  return canonicalId.startsWith(prefix) ? canonicalId.slice(prefix.length) : canonicalId;
}

function normalizeCanonicalConnectionId(provider: string, raw?: string | null): string | null {
  if (!raw || !raw.trim()) return null;
  const trimmed = raw.trim();
  if (trimmed.startsWith('api:') || trimmed.includes(':')) return trimmed;
  return `${provider}:${trimmed}`;
}

function parseSnapshotSummary(raw: string | null): QuotaAutoContinueSnapshotSummary | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as QuotaAutoContinueSnapshotSummary) : null;
  } catch {
    return null;
  }
}

function rowToState(row: QuotaAutoContinueRow): QuotaAutoContinueState {
  return {
    sessionId: row.session_id,
    userId: typeof row.user_id === 'number' ? row.user_id : null,
    provider: row.provider,
    connectionId: row.connection_id ?? null,
    enabled: Boolean(row.enabled),
    status: (row.status as QuotaAutoContinueStatus) || 'disabled',
    blockingWindow: (row.blocking_window as QuotaAutoContinueBlockingWindow | null) ?? null,
    nextResumeAt: row.next_resume_at ?? null,
    resumeCount: Number(row.resume_count) || 0,
    consecutiveNormalContinues: Number(row.consecutive_normal_continues) || 0,
    consecutiveCheckRetries: Number(row.consecutive_check_retries) || 0,
    customPrompt: row.custom_prompt ?? null,
    lastQuota: parseSnapshotSummary(row.last_quota_json),
    lastNote: row.last_note ?? null,
    lastError: row.last_error ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function broadcastUpdated(sessionId: string, state: QuotaAutoContinueState | null): void {
  const frame = JSON.stringify({
    kind: 'quota_auto_continue_updated',
    sessionId,
    state,
    timestamp: new Date().toISOString(),
  });
  connectedClients.forEach((client) => {
    if (client.readyState !== WS_OPEN_STATE) return;
    try {
      client.send(frame);
    } catch {
      // Ignore closed/broken sockets.
    }
  });
}

function readState(sessionId: string): QuotaAutoContinueState | null {
  const db = openDb();
  if (!db) {
    const item = memoryRecords.get(sessionId);
    return item ? { ...item } : null;
  }
  const row = db
    .prepare('SELECT * FROM quota_auto_continue_sessions WHERE session_id = ? LIMIT 1')
    .get(sessionId) as QuotaAutoContinueRow | undefined;
  return row ? rowToState(row) : null;
}

function listEnabledWaitingStates(): QuotaAutoContinueState[] {
  const db = openDb();
  if (!db) {
    return Array.from(memoryRecords.values()).filter(
      (item) => item.enabled && (item.status === 'waiting_reset' || item.status === 'resuming'),
    );
  }
  const rows = db
    .prepare(`SELECT * FROM quota_auto_continue_sessions WHERE enabled = 1 AND status IN ('waiting_reset', 'resuming')`)
    .all() as QuotaAutoContinueRow[];
  return rows.map(rowToState);
}

function saveState(state: QuotaAutoContinueState): QuotaAutoContinueState {
  const db = openDb();
  if (!db) {
    memoryRecords.set(state.sessionId, { ...state });
    broadcastUpdated(state.sessionId, state);
    return state;
  }
  db.prepare(`
    INSERT INTO quota_auto_continue_sessions (
      session_id, user_id, provider, connection_id, enabled, status,
      blocking_window, next_resume_at, resume_count, consecutive_normal_continues,
      consecutive_check_retries, custom_prompt, last_quota_json, last_note, last_error,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET
      user_id = excluded.user_id,
      provider = excluded.provider,
      connection_id = excluded.connection_id,
      enabled = excluded.enabled,
      status = excluded.status,
      blocking_window = excluded.blocking_window,
      next_resume_at = excluded.next_resume_at,
      resume_count = excluded.resume_count,
      consecutive_normal_continues = excluded.consecutive_normal_continues,
      consecutive_check_retries = excluded.consecutive_check_retries,
      custom_prompt = excluded.custom_prompt,
      last_quota_json = excluded.last_quota_json,
      last_note = excluded.last_note,
      last_error = excluded.last_error,
      updated_at = excluded.updated_at
  `).run(
    state.sessionId,
    state.userId,
    state.provider,
    state.connectionId,
    state.enabled ? 1 : 0,
    state.status,
    state.blockingWindow,
    state.nextResumeAt,
    state.resumeCount,
    state.consecutiveNormalContinues,
    state.consecutiveCheckRetries,
    state.customPrompt,
    state.lastQuota ? JSON.stringify(state.lastQuota) : null,
    state.lastNote,
    state.lastError,
    state.createdAt,
    state.updatedAt,
  );
  broadcastUpdated(state.sessionId, state);
  return state;
}

function deleteState(sessionId: string): boolean {
  clearSessionTimer(sessionId);
  const db = openDb();
  if (!db) {
    const existed = memoryRecords.delete(sessionId);
    broadcastUpdated(sessionId, null);
    return existed;
  }
  const info = db.prepare('DELETE FROM quota_auto_continue_sessions WHERE session_id = ?').run(sessionId);
  broadcastUpdated(sessionId, null);
  return Number(info.changes ?? 0) > 0;
}

function clearSessionTimer(sessionId: string): void {
  const existing = sessionTimers.get(sessionId);
  if (existing) {
    clearTimeout(existing);
    sessionTimers.delete(sessionId);
  }
}

async function resolveDefaultConnectionId(provider: string, rawConnectionId?: string | null): Promise<string | null> {
  if (!isQuotaProvider(provider)) {
    return normalizeCanonicalConnectionId(provider, rawConnectionId);
  }
  const direct = resolveCanonicalConnectionIdForTurn(provider, rawConnectionId ?? undefined);
  if (direct) return direct;
  if (provider === 'antigravity') {
    try {
      const cat = await agentConnectionsService.catalog('known');
      const current = cat.connections.find((item) => item.provider === 'antigravity' && item.current && item.kind !== 'api');
      if (current?.id) return current.id;
    } catch {
      // Non-fatal fallback when catalog is unavailable.
    }
  }
  return null;
}

function createDefaultDeps(): ServiceDeps {
  return {
    fetchQuota: async (connectionId, force, userId) => {
      if (!connectionId || connectionId.startsWith('api:')) return null;
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          agentConnectionsService.quota(connectionId, force, userId, {
            includeCredits: false,
            bypassSavedCache: force,
          }) as Promise<AnyRecord>,
          new Promise<null>((resolve) => {
            timeoutId = setTimeout(() => resolve(null), LIVE_QUOTA_TIMEOUT_MS);
            timeoutId.unref?.();
          }),
        ]);
      } catch {
        return null;
      } finally {
        if (timeoutId) clearTimeout(timeoutId);
      }
    },
    getCachedQuota: (connectionId) => {
      if (!connectionId || connectionId.startsWith('api:')) return null;
      return accountQuotasDb.get(connectionId) as AnyRecord | null;
    },
    resolveConnectionId: resolveDefaultConnectionId,
    dispatchTurn: async (input) => {
      const runtime = activeRuntime ?? providerRuntimeService;
      return runDetachedChatTurn(
        {
          sessionId: input.sessionId,
          userId: input.userId,
          content: input.content,
          options: input.options,
          interruptActiveRun: false,
        },
        { runtime },
      );
    },
    getSession: (sessionId) => sessionsDb.getSessionById(sessionId) as SessionLike | null,
    getLastTurnSettings: (sessionId, include) => lastTurnSettings(sessionId, include),
    fetchHistory: (sessionId) => sessionsService.fetchHistory(sessionId, { limit: 8, offset: 0 }),
    isProcessing: (sessionId) => chatRunRegistry.isProcessing(sessionId),
    hasBackgroundWork: (sessionId) => (activeRuntime ?? providerRuntimeService).hasBackgroundWork(sessionId),
    hasPendingApprovals: (sessionId) => providerRuntimeService.getPendingApprovalsForSession(sessionId).length > 0,
    now: () => Date.now(),
  };
}

let deps: ServiceDeps = createDefaultDeps();

function cancelDuplicateOneShotResumes(userId: number | null, sessionId: string): void {
  if (userId === null) return;
  try {
    const rows = scheduledMessagesService
      .listForSession(userId, sessionId)
      .filter((row) => row.status === 'pending' && row.options?.kind === 'usage_limit_resume');
    for (const row of rows) {
      try {
        scheduledMessagesService.cancel(userId, row.id);
      } catch {
        // Ignore concurrent cancellation.
      }
    }
    usageLimitRecoveryService.clearSnooze(userId, sessionId);
  } catch {
    // Non-critical deduplication.
  }
}

async function resolveSessionConnection(
  sessionId: string,
  provider: string,
  preferredRaw?: string | null,
): Promise<string | null> {
  const explicit = normalizeCanonicalConnectionId(provider, preferredRaw);
  if (explicit) return explicit;
  const settings = deps.getLastTurnSettings(sessionId, { permissions: false });
  const fromSettings = typeof settings.connectionId === 'string' && settings.connectionId.trim()
    ? settings.connectionId.trim()
    : null;
  if (fromSettings) {
    return normalizeCanonicalConnectionId(provider, fromSettings);
  }
  return deps.resolveConnectionId(provider, null);
}

async function inspectAccountQuota(input: {
  provider: string;
  connectionId: string | null;
  model?: string | null;
  forceLive: boolean;
  userId?: number | null;
}): Promise<QuotaInspection> {
  const nowMs = deps.now();
  if (!input.connectionId || input.connectionId.startsWith('api:') || !isQuotaProvider(input.provider)) {
    return inspectQuotaSnapshotForAutoContinue(input.provider, null, { model: input.model, nowMs });
  }

  let snapshot: AnyRecord | null = null;
  if (input.forceLive) {
    snapshot = await deps.fetchQuota(input.connectionId, true, input.userId ?? undefined);
  }
  if (!snapshot) {
    snapshot = deps.getCachedQuota(input.connectionId);
  }
  const initial = inspectQuotaSnapshotForAutoContinue(input.provider, snapshot, {
    model: input.model,
    nowMs,
  });
  if (!input.forceLive && initial.needsRefresh) {
    const refreshed = await deps.fetchQuota(input.connectionId, true, input.userId ?? undefined);
    if (refreshed) {
      return inspectQuotaSnapshotForAutoContinue(input.provider, refreshed, {
        model: input.model,
        nowMs: deps.now(),
      });
    }
  }
  return initial;
}

function armSessionTimer(sessionId: string, targetIso: string): void {
  clearSessionTimer(sessionId);
  const targetMs = Date.parse(targetIso);
  if (!Number.isFinite(targetMs)) return;

  const scheduleNextSlice = () => {
    const remainingMs = targetMs - deps.now();
    if (remainingMs <= 0) {
      sessionTimers.delete(sessionId);
      void quotaAutoContinueService.handleScheduledWakeup(sessionId).catch((error) => {
        console.error('[QuotaAutoContinue] Wakeup failed:', error);
      });
      return;
    }
    const sliceMs = Math.min(remainingMs, MAX_TIMER_SLICE_MS);
    const timer = setTimeout(() => {
      if (targetMs - deps.now() > 500) {
        scheduleNextSlice();
      } else {
        sessionTimers.delete(sessionId);
        void quotaAutoContinueService.handleScheduledWakeup(sessionId).catch((error) => {
          console.error('[QuotaAutoContinue] Wakeup failed:', error);
        });
      }
    }, sliceMs);
    timer.unref?.();
    sessionTimers.set(sessionId, timer);
  };

  scheduleNextSlice();
}

function buildWaitingNote(
  blockingWindow: QuotaAutoContinueBlockingWindow | null,
  nextResumeAtIso: string,
  extra?: string,
): string {
  const label = blockingWindowLabel(blockingWindow);
  const when = new Date(nextResumeAtIso).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  const base = `等待${label}刷新（预计 ${when}），恢复后立刻继续任务`;
  return extra ? `${base} · ${extra}` : base;
}

async function dispatchContinuationTurn(
  record: QuotaAutoContinueState,
  options: { isNormalContinue?: boolean; note?: string },
): Promise<QuotaAutoContinueState> {
  const nowIso = new Date(deps.now()).toISOString();
  const nextResumeCount = options.isNormalContinue ? record.resumeCount : record.resumeCount + 1;
  const nextNormalCount = options.isNormalContinue ? record.consecutiveNormalContinues + 1 : 0;

  const baseSettings = deps.getLastTurnSettings(record.sessionId, { permissions: true });
  const runtimeConnId = toRuntimeConnectionId(record.provider, record.connectionId);
  const turnOptions: AnyRecord = {
    ...baseSettings,
    ...(runtimeConnId ? { connectionId: runtimeConnId } : {}),
    quotaAutoContinue: true,
  };

  const armedState = saveState({
    ...record,
    enabled: true,
    status: 'armed',
    blockingWindow: null,
    nextResumeAt: null,
    resumeCount: nextResumeCount,
    consecutiveNormalContinues: nextNormalCount,
    consecutiveCheckRetries: 0,
    lastError: null,
    lastNote: options.note ?? (
      options.isNormalContinue
        ? `自动推进下一阶段（本周期第 ${nextNormalCount} 步）`
        : `额度已恢复，已自动继续任务（第 ${nextResumeCount} 次跨周期续跑）`
    ),
    updatedAt: nowIso,
  });

  const prompt = buildAutoContinuePrompt(record.customPrompt, Math.max(1, nextResumeCount));
  const result = await deps.dispatchTurn({
    sessionId: record.sessionId,
    userId: record.userId,
    content: prompt,
    options: turnOptions,
  });

  if (!result.started) {
    // Session became busy or provider briefly unavailable; re-check shortly instead of dropping.
    const retryAt = new Date(deps.now() + 30_000).toISOString();
    const waiting = saveState({
      ...armedState,
      status: 'waiting_reset',
      blockingWindow: 'unknown',
      nextResumeAt: retryAt,
      lastNote: result.error ? `暂未启动（${result.error}），30 秒后重试` : '会话忙碌，30 秒后自动重试',
      updatedAt: new Date(deps.now()).toISOString(),
    });
    armSessionTimer(record.sessionId, retryAt);
    return waiting;
  }

  return armedState;
}

function enterWaitingReset(
  record: QuotaAutoContinueState,
  input: {
    blockingWindow: QuotaAutoContinueBlockingWindow;
    resetAtMs: number;
    addBuffer: boolean;
    quotaSummary: QuotaAutoContinueSnapshotSummary | null;
    consecutiveCheckRetries?: number;
    lastError?: string | null;
    extraNote?: string;
  },
): QuotaAutoContinueState {
  const nowMs = deps.now();
  const clampedResetMs = Math.min(nowMs + MAX_FUTURE_RESET_MS, input.resetAtMs);
  const fireAtMs = Math.max(nowMs + 1_000, clampedResetMs + (input.addBuffer ? RESET_FIRE_BUFFER_MS : 0));
  const nextResumeAt = new Date(fireAtMs).toISOString();

  const updated = saveState({
    ...record,
    enabled: true,
    status: 'waiting_reset',
    blockingWindow: input.blockingWindow,
    nextResumeAt,
    consecutiveNormalContinues: 0,
    consecutiveCheckRetries: input.consecutiveCheckRetries ?? 0,
    lastQuota: input.quotaSummary ?? record.lastQuota,
    lastError: input.lastError !== undefined ? input.lastError : record.lastError,
    lastNote: buildWaitingNote(input.blockingWindow, nextResumeAt, input.extraNote),
    updatedAt: new Date(nowMs).toISOString(),
  });
  armSessionTimer(record.sessionId, nextResumeAt);
  return updated;
}

function pauseForIntervention(
  record: QuotaAutoContinueState,
  reason: string,
  errorText?: string | null,
  notifyUser = false,
): QuotaAutoContinueState {
  clearSessionTimer(record.sessionId);
  const paused = saveState({
    ...record,
    enabled: false,
    status: 'paused',
    blockingWindow: null,
    nextResumeAt: null,
    lastNote: reason,
    lastError: errorText ?? record.lastError,
    updatedAt: new Date(deps.now()).toISOString(),
  });
  if (notifyUser && record.userId !== null) {
    try {
      notifyRunFailed({
        userId: record.userId,
        sessionId: record.sessionId,
        provider: record.provider,
        error: reason,
        sessionName: null,
      });
    } catch {
      // Notification errors must not break state persistence.
    }
  }
  return paused;
}

/**
 * Persistent per-session quota auto-continue service.
 *
 * Used by scheduled-messages routes, scheduled-message-dispatcher, and server turn hooks
 * so a user who does not want to switch accounts can toggle "自动进行" in any chat: when
 * 5h or weekly quota runs out, work pauses until the blocking window resets, then resumes
 * immediately and repeats across future quota cycles until the task finishes or is turned off.
 */
export const quotaAutoContinueService = {
  /** Restores persisted waiting timers after server startup. */
  initialize(runtime: ProviderRuntimeGateway): void {
    activeRuntime = runtime;
    const rows = listEnabledWaitingStates();
    const nowMs = deps.now();
    for (const row of rows) {
      if (row.status === 'resuming') {
        const recoverAt = new Date(nowMs + 2_000).toISOString();
        const recovered = saveState({
          ...row,
          status: 'waiting_reset',
          nextResumeAt: row.nextResumeAt && Date.parse(row.nextResumeAt) > nowMs ? row.nextResumeAt : recoverAt,
          updatedAt: new Date(nowMs).toISOString(),
        });
        if (recovered.nextResumeAt) armSessionTimer(recovered.sessionId, recovered.nextResumeAt);
      } else if (row.nextResumeAt) {
        const targetMs = Date.parse(row.nextResumeAt);
        const armedIso = Number.isFinite(targetMs) && targetMs > nowMs
          ? row.nextResumeAt
          : new Date(nowMs + 2_000).toISOString();
        armSessionTimer(row.sessionId, armedIso);
      }
    }
  },

  /** Cancels all in-memory timers on server shutdown without clearing persisted rows. */
  close(): void {
    for (const timer of sessionTimers.values()) {
      clearTimeout(timer);
    }
    sessionTimers.clear();
    inFlightResumes.clear();
    activeRuntime = null;
  },

  /** Reads the persisted state plus current cached (or live when requested) quota summary. */
  async getSessionView(
    sessionId: string,
    options?: { refreshQuota?: boolean; connectionId?: string | null; userId?: number | null },
  ): Promise<{ state: QuotaAutoContinueState | null; quota: QuotaAutoContinueSnapshotSummary | null }> {
    const state = readState(sessionId);
    const session = deps.getSession(sessionId);
    const provider = state?.provider ?? session?.provider ?? '';
    if (!provider) {
      return { state, quota: state?.lastQuota ?? null };
    }
    const connectionId = state?.connectionId ?? await resolveSessionConnection(sessionId, provider, options?.connectionId);
    const inspection = await inspectAccountQuota({
      provider,
      connectionId,
      model: session?.model,
      forceLive: Boolean(options?.refreshQuota),
      userId: options?.userId ?? state?.userId,
    });
    const quota = toSnapshotSummary(inspection) ?? state?.lastQuota ?? null;
    if (state && quota && options?.refreshQuota) {
      const updated = saveState({
        ...state,
        lastQuota: quota,
        updatedAt: new Date(deps.now()).toISOString(),
      });
      return { state: updated, quota };
    }
    return { state, quota };
  },

  getState(sessionId: string): QuotaAutoContinueState | null {
    return readState(sessionId);
  },

  /**
   * Enables persistent auto-continue for a session on its current account (never switches accounts).
   * If quota is already exhausted or the last turn failed with a quota limit, immediately schedules
   * or triggers resumption according to the live quota snapshot.
   */
  async enable(input: {
    sessionId: string;
    userId: number | null;
    connectionId?: string | null;
    resetAt?: string | null;
    customPrompt?: string | null;
    waitForNextReset?: boolean;
  }): Promise<QuotaAutoContinueState> {
    const session = deps.getSession(input.sessionId);
    if (!session) {
      throw new AppError(`Session "${input.sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const nowMs = deps.now();
    const nowIso = new Date(nowMs).toISOString();
    const existing = readState(input.sessionId);
    const connectionId = await resolveSessionConnection(
      input.sessionId,
      session.provider,
      input.connectionId ?? existing?.connectionId,
    );

    cancelDuplicateOneShotResumes(input.userId, input.sessionId);

    const inspection = await inspectAccountQuota({
      provider: session.provider,
      connectionId,
      model: session.model,
      forceLive: true,
      userId: input.userId,
    });
    const quotaSummary = toSnapshotSummary(inspection);

    const baseRecord: QuotaAutoContinueState = {
      sessionId: input.sessionId,
      userId: input.userId ?? existing?.userId ?? null,
      provider: session.provider,
      connectionId,
      enabled: true,
      status: 'armed',
      blockingWindow: null,
      nextResumeAt: null,
      resumeCount: existing?.status === 'completed' || existing?.status === 'disabled' ? 0 : (existing?.resumeCount ?? 0),
      consecutiveNormalContinues: 0,
      consecutiveCheckRetries: 0,
      customPrompt: input.customPrompt !== undefined
        ? (input.customPrompt?.trim() || null)
        : (existing?.customPrompt ?? null),
      lastQuota: quotaSummary ?? existing?.lastQuota ?? null,
      lastNote: null,
      lastError: null,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
    };

    if (inspection.authExpired) {
      return pauseForIntervention(baseRecord, '当前账号授权已失效，请重新登录后再开启自动进行', 'AUTH_EXPIRED');
    }

    // If a turn is actively running right now, stay armed and monitor its completion.
    if (deps.isProcessing(input.sessionId)) {
      clearSessionTimer(input.sessionId);
      return saveState({
        ...baseRecord,
        status: 'armed',
        lastNote: '已开启自动进行 · 锁定当前账号，当前轮次若耗尽 5h/周额度将停下并等待刷新后立刻续跑',
      });
    }

    // Inspect the most recent run / history to see if the session just stopped on a quota limit.
    let lastTurnHitLimit = false;
    let lastTurnResetMs: number | null = null;
    const latestRun = chatRunRegistry.getRun(input.sessionId);
    if (latestRun && latestRun.events.length > 0) {
      const outcome = evaluateTurnOutcomeForAutoContinue(latestRun.events, nowMs);
      lastTurnHitLimit = outcome.hitUsageLimit;
      if (outcome.parsedResetAtIso) {
        const parsed = Date.parse(outcome.parsedResetAtIso);
        if (Number.isFinite(parsed) && parsed > nowMs) lastTurnResetMs = parsed;
      }
    } else {
      try {
        const history = await deps.fetchHistory(input.sessionId);
        const outcome = evaluateTurnOutcomeForAutoContinue(history.messages, nowMs);
        lastTurnHitLimit = outcome.hitUsageLimit;
        if (outcome.parsedResetAtIso) {
          const parsed = Date.parse(outcome.parsedResetAtIso);
          if (Number.isFinite(parsed) && parsed > nowMs) lastTurnResetMs = parsed;
        }
      } catch {
        // Non-critical history read.
      }
    }

    const explicitResetMs = input.resetAt ? Date.parse(input.resetAt) : Number.NaN;
    const hasExplicitFutureReset = Number.isFinite(explicitResetMs) && explicitResetMs > nowMs && explicitResetMs <= nowMs + MAX_FUTURE_RESET_MS;

    // Case 1: Live quota is currently exhausted (5h or weekly == 0%).
    if (inspection.exhausted) {
      const targetMs = inspection.nextResetAtMs
        ?? (hasExplicitFutureReset ? explicitResetMs : null)
        ?? lastTurnResetMs
        ?? (nowMs + computeQuotaRetryDelayMs(0, false));
      return enterWaitingReset(baseRecord, {
        blockingWindow: inspection.blockingWindow ?? '5h',
        resetAtMs: targetMs,
        addBuffer: Boolean(inspection.nextResetAtMs || hasExplicitFutureReset || lastTurnResetMs),
        quotaSummary,
      });
    }

    // Case 2: User explicitly asked to wait until the upcoming 5h reset (e.g. 5h almost empty) before resuming.
    if (input.waitForNextReset) {
      const fiveHourResetMs = inspection.fiveHour?.resetsAt ? Date.parse(inspection.fiveHour.resetsAt) : Number.NaN;
      const targetMs = (Number.isFinite(fiveHourResetMs) && fiveHourResetMs > nowMs)
        ? fiveHourResetMs
        : hasExplicitFutureReset
          ? explicitResetMs
          : null;
      if (targetMs !== null) {
        return enterWaitingReset(baseRecord, {
          blockingWindow: '5h',
          resetAtMs: targetMs,
          addBuffer: true,
          quotaSummary,
          extraNote: '已预约本次 5h 刷新后立刻继续',
        });
      }
    }

    // Case 3: Caller passed an explicit future reset time (e.g. from UsageLimitRecoveryBar) while quota API had no data.
    if (hasExplicitFutureReset && (!inspection.known || lastTurnHitLimit)) {
      return enterWaitingReset(baseRecord, {
        blockingWindow: inspection.blockingWindow ?? '5h',
        resetAtMs: explicitResetMs,
        addBuffer: true,
        quotaSummary,
      });
    }

    // Case 4: Last turn hit a usage limit error.
    if (lastTurnHitLimit) {
      if (inspection.known && !inspection.exhausted) {
        // Quota has already refreshed since the error — resume immediately!
        return dispatchContinuationTurn(baseRecord, {
          note: '检测到额度已恢复，立即继续未完成的任务',
        });
      }
      const targetMs = lastTurnResetMs ?? (nowMs + computeQuotaRetryDelayMs(0, false));
      return enterWaitingReset(baseRecord, {
        blockingWindow: '5h',
        resetAtMs: targetMs,
        addBuffer: Boolean(lastTurnResetMs),
        quotaSummary,
      });
    }

    // Case 5: Idle with healthy quota — stay armed and ready for upcoming turns.
    clearSessionTimer(input.sessionId);
    return saveState({
      ...baseRecord,
      status: 'armed',
      lastNote: '已开启自动进行 · 锁定当前账号，额度耗尽后自动停下并在刷新后立刻续跑',
    });
  },

  /** Disables auto-continue and cancels any armed wake-up timer. */
  disable(sessionId: string): QuotaAutoContinueState | null {
    clearSessionTimer(sessionId);
    const existing = readState(sessionId);
    if (!existing) return null;
    return saveState({
      ...existing,
      enabled: false,
      status: 'disabled',
      blockingWindow: null,
      nextResumeAt: null,
      consecutiveCheckRetries: 0,
      lastNote: '已手动关闭自动进行',
      updatedAt: new Date(deps.now()).toISOString(),
    });
  },

  /** Removes a completed/disabled/paused banner record for the session. */
  dismiss(sessionId: string): boolean {
    return deleteState(sessionId);
  },

  /** Called from chat turn start hook so manual turns clear stale wait timers while keeping auto-continue armed. */
  onTurnStart(input: {
    sessionId: string;
    provider: string;
    userId?: number | null;
    connectionId?: string | null;
  }): void {
    const existing = readState(input.sessionId);
    if (!existing || !existing.enabled) return;

    clearSessionTimer(input.sessionId);
    const nextConnectionId = input.connectionId
      ? normalizeCanonicalConnectionId(input.provider, input.connectionId)
      : existing.connectionId;

    if (
      existing.status === 'waiting_reset'
      || existing.status === 'resuming'
      || nextConnectionId !== existing.connectionId
      || (input.userId !== undefined && input.userId !== null && existing.userId !== input.userId)
    ) {
      saveState({
        ...existing,
        provider: input.provider,
        userId: input.userId ?? existing.userId,
        connectionId: nextConnectionId,
        status: 'armed',
        blockingWindow: null,
        nextResumeAt: null,
        consecutiveCheckRetries: 0,
        lastError: null,
        lastNote: existing.resumeCount > 0
          ? `自动进行监控中（已跨周期续跑 ${existing.resumeCount} 次）`
          : '自动进行监控中 · 锁定当前账号',
        updatedAt: new Date(deps.now()).toISOString(),
      });
    }
  },

  /** Called when the user explicitly presses Stop so we do not fight manual cancellation. */
  onUserAbort(sessionId: string): void {
    const existing = readState(sessionId);
    if (!existing || !existing.enabled) return;
    pauseForIntervention(existing, '已手动停止任务，自动进行已暂停');
  },

  /**
   * Phase 1 of turn-end handling (runs BEFORE goalLoopService so quota exhaustion is caught first).
   * Returns `true` when quota exhaustion was detected and waiting was armed (or auth paused).
   */
  async handleQuotaExhaustionOnTurnEnd(input: {
    sessionId: string;
    provider: string;
    finishedRun: RunLike;
  }): Promise<boolean> {
    const record = readState(input.sessionId);
    if (!record || !record.enabled || record.status === 'disabled' || record.status === 'completed') {
      return false;
    }

    const nowMs = deps.now();
    let events: readonly NormalizedMessage[] = input.finishedRun?.events ?? [];
    let outcome = evaluateTurnOutcomeForAutoContinue(events, nowMs);

    if (!outcome.errorText && !outcome.latestAssistantText) {
      try {
        const history = await deps.fetchHistory(input.sessionId);
        events = history.messages;
        outcome = evaluateTurnOutcomeForAutoContinue(events, nowMs);
      } catch {
        // Proceed with run events only.
      }
    }

    if (outcome.continuing) return false;

    const shouldProbeQuota = outcome.hitUsageLimit || outcome.hasNonZeroExit || Boolean(outcome.errorText) || !outcome.latestAssistantText;
    if (!shouldProbeQuota) {
      return false;
    }

    const session = deps.getSession(input.sessionId);
    const connectionId = record.connectionId ?? await resolveSessionConnection(input.sessionId, input.provider, null);
    const inspection = await inspectAccountQuota({
      provider: input.provider,
      connectionId,
      model: session?.model,
      forceLive: true,
      userId: record.userId,
    });
    const quotaSummary = toSnapshotSummary(inspection);

    if (inspection.authExpired) {
      pauseForIntervention(
        { ...record, connectionId, lastQuota: quotaSummary ?? record.lastQuota },
        '当前账号授权已失效，自动进行已暂停，请重新登录',
        outcome.errorText || 'AUTH_EXPIRED',
        true,
      );
      return true;
    }

    if (outcome.hitUsageLimit || inspection.exhausted) {
      const parsedResetMs = outcome.parsedResetAtIso ? Date.parse(outcome.parsedResetAtIso) : Number.NaN;
      const hasParsedFutureReset = Number.isFinite(parsedResetMs) && parsedResetMs > nowMs && parsedResetMs <= nowMs + MAX_FUTURE_RESET_MS;

      let blockingWindow: QuotaAutoContinueBlockingWindow = inspection.blockingWindow ?? '5h';
      let targetMs: number | null = inspection.exhausted ? inspection.nextResetAtMs : null;

      if (targetMs === null && hasParsedFutureReset) {
        targetMs = parsedResetMs;
      }
      if (targetMs === null) {
        const weeklyResetMs = inspection.weekly?.resetsAt ? Date.parse(inspection.weekly.resetsAt) : Number.NaN;
        const fiveHourResetMs = inspection.fiveHour?.resetsAt ? Date.parse(inspection.fiveHour.resetsAt) : Number.NaN;
        if (inspection.weekly?.exhausted && Number.isFinite(weeklyResetMs) && weeklyResetMs > nowMs) {
          blockingWindow = 'weekly';
          targetMs = weeklyResetMs;
        } else if (Number.isFinite(fiveHourResetMs) && fiveHourResetMs > nowMs) {
          blockingWindow = '5h';
          targetMs = fiveHourResetMs;
        } else if (Number.isFinite(weeklyResetMs) && weeklyResetMs > nowMs) {
          blockingWindow = 'weekly';
          targetMs = weeklyResetMs;
        }
      }

      const hasKnownReset = targetMs !== null;
      const finalTargetMs = targetMs ?? (nowMs + computeQuotaRetryDelayMs(0, false));
      if (!hasKnownReset) blockingWindow = inspection.blockingWindow ?? 'unknown';

      enterWaitingReset(
        { ...record, connectionId },
        {
          blockingWindow,
          resetAtMs: finalTargetMs,
          addBuffer: hasKnownReset,
          quotaSummary,
          consecutiveCheckRetries: 0,
          lastError: outcome.errorText,
        },
      );
      return true;
    }

    return false;
  },

  /**
   * Phase 2 of turn-end handling (runs AFTER goalLoopService when quota did NOT run out).
   * Handles non-quota errors, `[TASK_BLOCKED]`, `[TASK_CONTINUE]`, and clean task completion.
   */
  async handleNormalTurnEnd(input: {
    sessionId: string;
    provider: string;
    finishedRun: RunLike;
    goalContinued?: boolean;
  }): Promise<'none' | 'continued' | 'completed' | 'paused' | 'waiting_reset'> {
    const record = readState(input.sessionId);
    if (!record || !record.enabled || record.status !== 'armed') {
      return 'none';
    }

    if (input.goalContinued) {
      return 'none';
    }
    if (deps.hasBackgroundWork(input.sessionId)) {
      saveState({
        ...record,
        lastNote: '后台任务运行中，持续监控额度',
        updatedAt: new Date(deps.now()).toISOString(),
      });
      return 'none';
    }
    if (deps.hasPendingApprovals(input.sessionId)) {
      saveState({
        ...record,
        lastNote: '等待权限审批，批准后继续自动监控额度',
        updatedAt: new Date(deps.now()).toISOString(),
      });
      return 'none';
    }

    const nowMs = deps.now();
    let outcome = evaluateTurnOutcomeForAutoContinue(input.finishedRun?.events ?? [], nowMs);
    if (!outcome.errorText && !outcome.latestAssistantText) {
      try {
        const history = await deps.fetchHistory(input.sessionId);
        outcome = evaluateTurnOutcomeForAutoContinue(history.messages, nowMs);
      } catch {
        // Proceed with run events.
      }
    }

    if (outcome.continuing) return 'none';

    // Non-quota runtime error: pause safely so we never loop blindly on broken prompts/tools.
    if (outcome.hasNonZeroExit || outcome.errorText) {
      pauseForIntervention(
        record,
        '任务因非额度错误中断，自动进行已暂停，排查后可重新开启',
        outcome.errorText ?? '引擎异常退出',
        true,
      );
      return 'paused';
    }

    if (outcome.taskBlockedMarker) {
      pauseForIntervention(
        record,
        '任务需要你的确认或补充信息，自动进行已暂停',
        null,
        true,
      );
      return 'paused';
    }

    if (outcome.taskContinueMarker && !outcome.taskCompletedMarker) {
      if (record.consecutiveNormalContinues >= MAX_CONSECUTIVE_NORMAL_CONTINUES) {
        pauseForIntervention(
          record,
          `单周期已连续自动推进 ${MAX_CONSECUTIVE_NORMAL_CONTINUES} 轮，为防空转已暂停，请确认进度后继续`,
        );
        return 'paused';
      }
      // Verify quota is still available before launching the next step.
      const session = deps.getSession(input.sessionId);
      const inspection = await inspectAccountQuota({
        provider: input.provider,
        connectionId: record.connectionId,
        model: session?.model,
        forceLive: false,
        userId: record.userId,
      });
      if (inspection.exhausted) {
        const targetMs = inspection.nextResetAtMs ?? (nowMs + computeQuotaRetryDelayMs(0, false));
        enterWaitingReset(record, {
          blockingWindow: inspection.blockingWindow ?? '5h',
          resetAtMs: targetMs,
          addBuffer: Boolean(inspection.nextResetAtMs),
          quotaSummary: toSnapshotSummary(inspection),
        });
        return 'waiting_reset';
      }
      await dispatchContinuationTurn(record, { isNormalContinue: true });
      return 'continued';
    }

    // Clean exit with non-empty answer and no quota error: the task is complete!
    clearSessionTimer(input.sessionId);
    saveState({
      ...record,
      enabled: false,
      status: 'completed',
      blockingWindow: null,
      nextResumeAt: null,
      consecutiveCheckRetries: 0,
      lastError: null,
      lastNote: record.resumeCount > 0
        ? `任务已完成（共跨周期自动续跑 ${record.resumeCount} 次），自动进行已自动结束`
        : '任务已完成，自动进行已自动结束',
      updatedAt: new Date(nowMs).toISOString(),
    });
    if (record.userId !== null && record.resumeCount > 0) {
      try {
        notifyWorkspaceReminder(
          record.userId,
          record.provider,
          record.sessionId,
          `自动进行任务已完成（共续跑 ${record.resumeCount} 次）`,
          `quota-auto-continue-done:${record.sessionId}`,
        );
      } catch {
        // Non-fatal notification.
      }
    }
    return 'completed';
  },

  /**
   * Fires when a session's scheduled reset timer expires (or when the user clicks "立即检测额度").
   * Verifies live quota on the same locked account:
   * - If weekly or 5h is still exhausted, re-schedules for the actual next reset or brief rollover backoff.
   * - As soon as quota recovers, immediately dispatches the continuation turn.
   */
  async handleScheduledWakeup(sessionId: string, options?: { manual?: boolean }): Promise<QuotaAutoContinueState | null> {
    if (inFlightResumes.has(sessionId)) {
      return readState(sessionId);
    }
    const record = readState(sessionId);
    if (!record || !record.enabled || (record.status !== 'waiting_reset' && record.status !== 'resuming')) {
      return record;
    }

    const session = deps.getSession(sessionId);
    if (!session || session.isArchived) {
      return this.disable(sessionId);
    }

    if (deps.isProcessing(sessionId) || deps.hasBackgroundWork(sessionId) || deps.hasPendingApprovals(sessionId)) {
      const retryAt = new Date(deps.now() + 30_000).toISOString();
      const updated = saveState({
        ...record,
        status: 'waiting_reset',
        nextResumeAt: retryAt,
        lastNote: '会话正在运行或等待审批，30 秒后复检',
        updatedAt: new Date(deps.now()).toISOString(),
      });
      armSessionTimer(sessionId, retryAt);
      return updated;
    }

    inFlightResumes.add(sessionId);
    try {
      clearSessionTimer(sessionId);
      const resuming = saveState({
        ...record,
        status: 'resuming',
        lastNote: '正在检测当前账号额度状态…',
        updatedAt: new Date(deps.now()).toISOString(),
      });

      const connectionId = resuming.connectionId ?? await resolveSessionConnection(sessionId, resuming.provider, null);
      const inspection = await inspectAccountQuota({
        provider: resuming.provider,
        connectionId,
        model: session.model,
        forceLive: true,
        userId: resuming.userId,
      });
      const quotaSummary = toSnapshotSummary(inspection);
      const nowMs = deps.now();

      if (inspection.authExpired) {
        return pauseForIntervention(
          { ...resuming, connectionId, lastQuota: quotaSummary ?? resuming.lastQuota },
          '当前账号授权已失效，自动进行已暂停，请重新登录',
          'AUTH_EXPIRED',
          true,
        );
      }

      if (inspection.exhausted) {
        const nextRetries = resuming.consecutiveCheckRetries + 1;
        // If weekly (or a new future window) is now blocking, snap directly to its reset instant!
        if (inspection.nextResetAtMs && inspection.nextResetAtMs > nowMs + 10_000) {
          return enterWaitingReset(
            { ...resuming, connectionId },
            {
              blockingWindow: inspection.blockingWindow ?? '5h',
              resetAtMs: inspection.nextResetAtMs,
              addBuffer: true,
              quotaSummary,
              consecutiveCheckRetries: 0,
              extraNote: inspection.blockingWindow === 'weekly'
                ? '检测到周额度仍为 0%，已自动切换等待周额度刷新'
                : (options?.manual ? '额度尚未刷新，继续等待' : undefined),
            },
          );
        }

        // Reported reset instant just passed but provider hasn't rolled over yet: smooth short backoff.
        const delayMs = computeQuotaRetryDelayMs(resuming.consecutiveCheckRetries, true);
        return enterWaitingReset(
          { ...resuming, connectionId },
          {
            blockingWindow: inspection.blockingWindow ?? resuming.blockingWindow ?? '5h',
            resetAtMs: nowMs + delayMs,
            addBuffer: false,
            quotaSummary,
            consecutiveCheckRetries: nextRetries,
            extraNote: `官方额度刷新稍有延迟，${Math.round(delayMs / 1000)} 秒后复检`,
          },
        );
      }

      // Quota is available (or provider has no readable quota API, so let the turn test it directly).
      return await dispatchContinuationTurn(
        { ...resuming, connectionId, lastQuota: quotaSummary ?? resuming.lastQuota },
        { isNormalContinue: false },
      );
    } finally {
      inFlightResumes.delete(sessionId);
    }
  },

  /** Periodic safety sweep invoked by scheduled-message-dispatcher in case a timer was skipped. */
  async sweepDue(runtime: ProviderRuntimeGateway, nowMs = deps.now()): Promise<number> {
    activeRuntime = runtime;
    const rows = listEnabledWaitingStates();
    let triggered = 0;
    for (const row of rows) {
      if (row.status !== 'waiting_reset' || !row.nextResumeAt) continue;
      const targetMs = Date.parse(row.nextResumeAt);
      if (Number.isFinite(targetMs) && targetMs <= nowMs && !inFlightResumes.has(row.sessionId)) {
        triggered += 1;
        await this.handleScheduledWakeup(row.sessionId);
      }
    }
    return triggered;
  },

  _setDependenciesForTests(overrides: Partial<ServiceDeps>): void {
    deps = { ...createDefaultDeps(), ...overrides };
  },

  _resetForTests(): void {
    this.close();
    memoryRecords.clear();
    deps = createDefaultDeps();
  },
};
