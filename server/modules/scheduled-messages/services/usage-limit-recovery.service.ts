import { accountQuotasDb, appConfigDb, sessionsDb } from '@/modules/database/index.js';
import {
  announceScheduledMessagesChanged,
  scheduledMessagesService,
  type ScheduledMessage,
} from '@/modules/scheduled-messages/services/scheduled-messages.service.js';
import { AppError } from '@/shared/utils.js';

export const DEFAULT_USAGE_LIMIT_RESUME_PROMPT = 'Continue where you left off.';
/** Safety buffer after provider-reported reset instant so the new window is active. */
export const RESET_FIRE_BUFFER_MS = 5_000;
/** Reject absurdly stale or far-future reset timestamps to prevent retry loops. */
export const MAX_OVERDUE_ARM_MS = 24 * 60 * 60 * 1000;
export const MAX_FUTURE_RESET_MS = 7 * 24 * 60 * 60 * 1000;

export type ParsedUsageLimitError = {
  isUsageLimit: boolean;
  resetAtIso: string | null;
};

export type SessionSnoozeRecord = {
  userId: number;
  sessionId: string;
  snoozedUntil: string;
  reason: string;
  createdAt: string;
};

const SNOOZE_CONFIG_KEY = 'usage_limit_session_snoozes_v1';
let memorySnoozes: Record<string, SessionSnoozeRecord> | null = null;

const USAGE_LIMIT_PATTERNS = [
  /claude ai usage limit reached/i,
  /usage limit reached/i,
  /usage_limit_reached/i,
  /hit your (?:usage |rate |message |plan |5-?hour |weekly )?limit/i,
  /rate[- ]?limit(?:ed| exceeded| reached)?/i,
  /rate_limit_exceeded/i,
  /quota[- ]?(?:exceeded|exhausted|depleted|reached|limit)/i,
  /insufficient_quota/i,
  /resource_exhausted/i,
  /out of extra usage/i,
  /too many requests/i,
  /http\s*429\b|\bstatus(?:code)?["':\s]+429\b/i,
  /limit resets?\b/i,
  /you(?:'ve| have) reached your .*limit/i,
  /overage_disabled_by_user/i,
  /基础配额已用尽/i,
  /(?:5\s*小时|5h|周|每周|每日|模型)?(?:额度|配额)(?:已用完|已用尽|已耗尽|已达上限|为\s*0)/i,
  /达到(?:使用|速率)?上限|触发限流/i,
];

function parseResetTimestampFromText(text: string, nowMs: number): number | null {
  // 1. Claude CLI structured format: `Claude AI usage limit reached|1765612800`
  const claudePipe = text.match(/Claude AI usage limit reached\|(\d{10,13})/i);
  if (claudePipe) {
    let ts = Number.parseInt(claudePipe[1], 10);
    if (Number.isFinite(ts)) {
      if (ts < 1e12) ts *= 1000;
      return ts;
    }
  }

  // 2. Explicit ISO-8601 timestamp near reset/retry wording (English or Chinese)
  const isoMatch = text.match(
    /(?:reset(?:s|ting)?(?:\s+at)?|try again(?:\s+at|\s+after)?|available(?:\s+at)?|until|重置时间|刷新时间|恢复时间)[:：\s]*(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))/i,
  );
  if (isoMatch) {
    const parsed = Date.parse(isoMatch[1]);
    if (Number.isFinite(parsed)) return parsed;
  }

  // 3. Relative duration: "try again in 2 hours 15 minutes", "resets in 45m", "retry after 120s"
  // Match whole units before their abbreviations so the next number stays in the same duration.
  const relativeMatch = text.match(
    /(?:try again in|resets? in|retry (?:in|after)|wait|冷却|后重置|后再试)\s*(?:about\s+)?(?=\d)(?:(\d+)\s*(?:days?|d|天)\s*)?(?:(\d+)\s*(?:hours?|hrs?|h|小时)\s*)?(?:(\d+)\s*(?:minutes?|mins?|m|分钟)\s*)?(?:(\d+)\s*(?:seconds?|secs?|s|秒))?/i,
  );
  if (relativeMatch && (relativeMatch[1] || relativeMatch[2] || relativeMatch[3] || relativeMatch[4])) {
    const days = Number(relativeMatch[1] || 0);
    const hours = Number(relativeMatch[2] || 0);
    const mins = Number(relativeMatch[3] || 0);
    const secs = Number(relativeMatch[4] || 0);
    const deltaMs = (((days * 24 + hours) * 60 + mins) * 60 + secs) * 1000;
    if (deltaMs > 0 && deltaMs <= MAX_FUTURE_RESET_MS) {
      return nowMs + deltaMs;
    }
  }

  // 4. Chinese leading relative duration: "约 2 小时 15 分钟后重置", "45 分钟后恢复"
  const zhRelativeMatch = text.match(
    /(?:约\s*)?(?:(\d+)\s*天\s*)?(?:(\d+)\s*(?:小时|h)\s*)?(?:(\d+)\s*(?:分钟|分|m)\s*)?(?:(\d+)\s*(?:秒|s)\s*)?后(?:重置|刷新|恢复|再试)/i,
  );
  if (zhRelativeMatch && (zhRelativeMatch[1] || zhRelativeMatch[2] || zhRelativeMatch[3] || zhRelativeMatch[4])) {
    const days = Number(zhRelativeMatch[1] || 0);
    const hours = Number(zhRelativeMatch[2] || 0);
    const mins = Number(zhRelativeMatch[3] || 0);
    const secs = Number(zhRelativeMatch[4] || 0);
    const deltaMs = (((days * 24 + hours) * 60 + mins) * 60 + secs) * 1000;
    if (deltaMs > 0 && deltaMs <= MAX_FUTURE_RESET_MS) {
      return nowMs + deltaMs;
    }
  }

  return null;
}

/**
 * Pure parser detecting whether a provider error represents a usage/rate limit
 * and extracting its reset instant when reported.
 */
export function parseUsageLimitReset(errorText: string, nowMs = Date.now()): ParsedUsageLimitError {
  if (!errorText || typeof errorText !== 'string') {
    return { isUsageLimit: false, resetAtIso: null };
  }
  const isUsageLimit = USAGE_LIMIT_PATTERNS.some((pattern) => pattern.test(errorText));
  if (!isUsageLimit) {
    return { isUsageLimit: false, resetAtIso: null };
  }
  const resetMs = parseResetTimestampFromText(errorText, nowMs);
  if (resetMs === null || !Number.isFinite(resetMs)) {
    return { isUsageLimit: true, resetAtIso: null };
  }
  return {
    isUsageLimit: true,
    resetAtIso: new Date(resetMs).toISOString(),
  };
}

/**
 * Loop-prevention check adapted from t3code's `limitRecoveryCommand`:
 * rejects non-finite, already-expired (<= failure time), or absurdly old/far timestamps.
 */
export function validateRecoveryResetTime(
  resetAtIso: string,
  options?: { failedAtMs?: number; nowMs?: number },
): number {
  const nowMs = options?.nowMs ?? Date.now();
  const resetMs = Date.parse(resetAtIso);
  if (!Number.isFinite(resetMs)) {
    throw new AppError('无效的限额重置时间格式', { code: 'INVALID_RESET_TIME', statusCode: 400 });
  }
  if (options?.failedAtMs !== undefined && resetMs <= options.failedAtMs) {
    throw new AppError('该重置时间早于出错时间，为避免死循环已拒绝预约', {
      code: 'EXPIRED_RESET_TIME',
      statusCode: 400,
    });
  }
  if (nowMs - resetMs > MAX_OVERDUE_ARM_MS) {
    throw new AppError('限额重置时间已过期超过 24 小时', { code: 'STALE_RESET_TIME', statusCode: 400 });
  }
  if (resetMs - nowMs > MAX_FUTURE_RESET_MS) {
    throw new AppError('限额重置时间不能超过 7 天', { code: 'RESET_TIME_TOO_FAR', statusCode: 400 });
  }
  return resetMs;
}

function readSnoozeMap(): Record<string, SessionSnoozeRecord> {
  const raw = appConfigDb.get(SNOOZE_CONFIG_KEY);
  if (!raw) {
    return memorySnoozes ? { ...memorySnoozes } : {};
  }
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, SessionSnoozeRecord>)
      : {};
  } catch {
    return {};
  }
}

function writeSnoozeMap(map: Record<string, SessionSnoozeRecord>): void {
  const nowMs = Date.now();
  const pruned: Record<string, SessionSnoozeRecord> = {};
  for (const [key, record] of Object.entries(map)) {
    const untilMs = Date.parse(record.snoozedUntil);
    if (Number.isFinite(untilMs) && untilMs > nowMs) {
      pruned[key] = record;
    }
  }
  memorySnoozes = pruned;
  try {
    appConfigDb.set(SNOOZE_CONFIG_KEY, JSON.stringify(pruned));
  } catch {
    // Allow isolated tests without SQLite to hold snoozes in memory.
  }
}

function snoozeKey(userId: number, sessionId: string): string {
  return `${userId}:${sessionId}`;
}

function findQuotaFallbackResetIso(provider: string, nowMs = Date.now()): string | null {
  try {
    const snapshots = accountQuotasDb.getAll();
    const candidates: number[] = [];
    for (const snapshot of snapshots.values()) {
      if (snapshot.provider !== provider || !Array.isArray(snapshot.windows)) continue;
      for (const win of snapshot.windows) {
        const remaining = typeof win.remainingPercent === 'number' ? win.remainingPercent : null;
        const rawReset = typeof win.resetsAt === 'number' ? win.resetsAt : null;
        if (rawReset === null || !Number.isFinite(rawReset)) continue;
        const resetMs = rawReset > 1e12 ? rawReset : rawReset * 1000;
        if (resetMs <= nowMs || resetMs > nowMs + MAX_FUTURE_RESET_MS) continue;
        if (remaining === null || remaining <= 5) {
          candidates.push(resetMs);
        }
      }
    }
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => a - b);
    return new Date(candidates[0]).toISOString();
  } catch {
    return null;
  }
}

export const usageLimitRecoveryService = {
  armAutoResume(input: {
    userId: number;
    sessionId: string;
    resetAt: string;
    prompt?: string;
    options?: Record<string, unknown>;
    runKey?: string;
    failedAtMs?: number;
    nowMs?: number;
  }): { scheduled: ScheduledMessage; deduplicated: boolean } {
    const nowMs = input.nowMs ?? Date.now();
    const resetMs = validateRecoveryResetTime(input.resetAt, {
      failedAtMs: input.failedAtMs,
      nowMs,
    });
    const fireAt = new Date(Math.max(nowMs + 1000, resetMs + RESET_FIRE_BUFFER_MS));
    const normalizedResetIso = new Date(resetMs).toISOString();
    const content = (input.prompt ?? DEFAULT_USAGE_LIMIT_RESUME_PROMPT).trim() || DEFAULT_USAGE_LIMIT_RESUME_PROMPT;

    // Deduplicate against any existing pending auto-resume for this session.
    const existing = scheduledMessagesService
      .listForSession(input.userId, input.sessionId)
      .filter((row) => row.status === 'pending' && row.options?.kind === 'usage_limit_resume');

    const exactMatch = existing.find((row) => (
      row.options?.resetAt === normalizedResetIso
      && (!input.runKey || row.options?.runKey === input.runKey)
    ));
    if (exactMatch) {
      return { scheduled: exactMatch, deduplicated: true };
    }

    // Cancel stale pending auto-resumes for the same session before arming the new one.
    for (const stale of existing) {
      try {
        scheduledMessagesService.cancel(input.userId, stale.id);
      } catch {
        // Already sent/cancelled concurrently.
      }
    }

    // Clear any active snooze since user opted to auto-resume at reset.
    this.clearSnooze(input.userId, input.sessionId);

    const scheduled = scheduledMessagesService.schedule({
      userId: input.userId,
      sessionId: input.sessionId,
      content,
      scheduledFor: fireAt.toISOString(),
      options: {
        ...(input.options ?? {}),
        kind: 'usage_limit_resume',
        busyPolicy: 'wait',
        resetAt: normalizedResetIso,
        ...(input.runKey ? { runKey: input.runKey } : {}),
      },
    });

    return { scheduled, deduplicated: false };
  },

  snoozeUntilReset(input: {
    userId: number;
    sessionId: string;
    resetAt: string;
    reason?: string;
    nowMs?: number;
  }): SessionSnoozeRecord {
    const nowMs = input.nowMs ?? Date.now();
    const resetMs = validateRecoveryResetTime(input.resetAt, { nowMs });
    if (resetMs <= nowMs) {
      throw new AppError('重置时间已过，无需静默', { code: 'EXPIRED_RESET_TIME', statusCode: 400 });
    }
    if (!sessionsDb.getSessionById(input.sessionId)) {
      throw new AppError(`Session "${input.sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const record: SessionSnoozeRecord = {
      userId: input.userId,
      sessionId: input.sessionId,
      snoozedUntil: new Date(resetMs).toISOString(),
      reason: input.reason?.trim() || 'usage_limit',
      createdAt: new Date(nowMs).toISOString(),
    };
    const map = readSnoozeMap();
    map[snoozeKey(input.userId, input.sessionId)] = record;
    writeSnoozeMap(map);
    announceScheduledMessagesChanged(input.sessionId);
    return record;
  },

  clearSnooze(userId: number, sessionId: string): boolean {
    const map = readSnoozeMap();
    const key = snoozeKey(userId, sessionId);
    if (!map[key]) return false;
    delete map[key];
    writeSnoozeMap(map);
    announceScheduledMessagesChanged(sessionId);
    return true;
  },

  isSessionSnoozed(sessionId: string, nowMs = Date.now()): boolean {
    const map = readSnoozeMap();
    return Object.values(map).some(
      (record) => record.sessionId === sessionId && Date.parse(record.snoozedUntil) > nowMs,
    );
  },

  getSessionRecoveryState(userId: number, sessionId: string, nowMs = Date.now()): {
    pendingResume: ScheduledMessage | null;
    snooze: SessionSnoozeRecord | null;
    suggestedResetAt: string | null;
  } {
    const pendingResume = scheduledMessagesService
      .listForSession(userId, sessionId)
      .find((row) => row.status === 'pending' && row.options?.kind === 'usage_limit_resume') ?? null;

    const map = readSnoozeMap();
    const rawSnooze = map[snoozeKey(userId, sessionId)] ?? null;
    const snooze = rawSnooze && Date.parse(rawSnooze.snoozedUntil) > nowMs ? rawSnooze : null;

    const session = sessionsDb.getSessionById(sessionId);
    const suggestedResetAt = session ? findQuotaFallbackResetIso(session.provider, nowMs) : null;

    return { pendingResume, snooze, suggestedResetAt };
  },

  resetForTests(): void {
    memorySnoozes = null;
  },
};
