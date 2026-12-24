import { useCallback, useEffect, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import type { AgentConnectionChoice } from '@/shared/types';

export type SwitcherQuotaWindow = {
  bucket: string;
  model?: string;
  type?: string;
  minutes?: number | null;
  remainingPercent: number | null;
  resetsAt?: number | null;
  note?: string;
  description?: string;
  included?: boolean;
  payg?: boolean;
};

export type SwitcherQuotaSnapshot = {
  connectionId: string;
  status?: string;
  authExpired?: boolean;
  quotaMode?: string;
  planType?: string;
  checkedAt?: number;
  cached?: boolean;
  stale?: boolean;
  reason?: string;
  dashboardUrl?: string;
  windows: SwitcherQuotaWindow[];
};

export type SwitcherQuotasPayload = {
  connections?: AgentConnectionChoice[];
  quotas: Record<string, SwitcherQuotaSnapshot>;
  warning?: string;
  refreshing?: boolean;
  progress?: { done: number; total: number };
  checkedAt?: number;
};

export type SwitcherQuotaDisplayItem = {
  key: string;
  kind: 'short' | 'weekly' | 'other';
  label: string;
  fullLabel: string;
  remainingPercent: number | null;
  resetsAt: number | null;
};

export type ResetCountdownInfo = {
  short: string;
  full: string;
  resetLabel: string;
  expired: boolean;
};

const SHOW_SWITCHER_QUOTA_STORAGE_KEY = 'account-switcher-show-quota';
const SHOW_SWITCHER_QUOTA_EVENT = 'mintcli-switcher-quota-pref';
const QUOTA_SUPPORTED_KINDS = new Set(['antigravity', 'chatgpt', 'claude', 'cursor']);

/** Used by DesktopAccountSwitcher, AgentConnections and SwitcherQuotaUi to enable quota display for supported providers. */
export function isQuotaSupportedKind(kind: string): boolean {
  return QUOTA_SUPPORTED_KINDS.has(kind);
}

/** Used by SwitcherQuotaUi, DesktopAccountSwitcher and AgentConnections to detect revoked or expired OAuth sessions. */
export function isAuthExpiredSnapshot(snapshot?: SwitcherQuotaSnapshot | null): boolean {
  return Boolean(snapshot && (snapshot.status === 'auth_expired' || snapshot.authExpired));
}

export function isManagedQuotaSnapshot(snapshot?: SwitcherQuotaSnapshot | null): boolean {
  if (!snapshot) return false;
  if (snapshot.status === 'managed' || snapshot.quotaMode === 'managed') return true;
  return Array.isArray(snapshot.windows) && snapshot.windows.length > 0 && snapshot.windows.every(w => w.type === 'managed');
}

export function readShowSwitcherQuota(): boolean {
  try {
    return localStorage.getItem(SHOW_SWITCHER_QUOTA_STORAGE_KEY) !== 'false';
  } catch {
    return true;
  }
}

export function writeShowSwitcherQuota(show: boolean): void {
  try {
    localStorage.setItem(SHOW_SWITCHER_QUOTA_STORAGE_KEY, String(show));
  } catch {
    /* Storage may be disabled. */
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(SHOW_SWITCHER_QUOTA_EVENT, { detail: show }));
  }
}

export function useShowSwitcherQuota(): [boolean, (next: boolean) => void] {
  const [show, setShow] = useState<boolean>(() => readShowSwitcherQuota());

  useEffect(() => {
    const onChange = (event: Event) => {
      const detail = (event as CustomEvent<boolean>).detail;
      setShow(typeof detail === 'boolean' ? detail : readShowSwitcherQuota());
    };
    window.addEventListener(SHOW_SWITCHER_QUOTA_EVENT, onChange);
    return () => window.removeEventListener(SHOW_SWITCHER_QUOTA_EVENT, onChange);
  }, []);

  const update = useCallback((next: boolean) => {
    setShow(next);
    writeShowSwitcherQuota(next);
  }, []);

  return [show, update];
}

function normalizePercent(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) {
    return null;
  }
  return Number(value.toFixed(1));
}

function normalizeResetSeconds(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  return value > 1e12 ? Math.round(value / 1000) : Math.round(value);
}

function formatDurationShort(minutes: number): string {
  if (minutes >= 1440 && minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes >= 60 && minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

function isFiveHourWindow(window: SwitcherQuotaWindow): boolean {
  const type = (window.type || '').trim().toLowerCase();
  const bucket = (window.bucket || '').trim().toLowerCase();
  return (
    type === 'five_hour'
    || window.minutes === 300
    || /^five[\s_-]*hour\b|^5\s*小时/.test(bucket)
  );
}

function isDailyWindow(window: SwitcherQuotaWindow): boolean {
  const type = (window.type || '').trim().toLowerCase();
  const bucket = (window.bucket || '').trim().toLowerCase();
  return (
    type === 'daily'
    || window.minutes === 1440
    || /^daily\b|每日/.test(bucket)
  );
}

function isWeeklyWindow(window: SwitcherQuotaWindow): boolean {
  const type = (window.type || '').trim().toLowerCase();
  const bucket = (window.bucket || '').trim().toLowerCase();
  return (
    type === 'weekly'
    || (typeof window.minutes === 'number' && window.minutes >= 7200)
    || /^weekly\b|每周|^7\s*天/.test(bucket)
  );
}

function hasAnyValidValue(window: SwitcherQuotaWindow): boolean {
  return normalizePercent(window.remainingPercent) !== null || normalizeResetSeconds(window.resetsAt) !== null;
}

/**
 * Extracts compact display windows (short refresh window + weekly window) for the account switcher.
 * Antigravity (agy) strictly keeps only Gemini model windows so Claude/GPT buckets never crowd the list.
 */
export function extractSwitcherQuotaItems(
  kind: string,
  snapshot?: SwitcherQuotaSnapshot | null,
): SwitcherQuotaDisplayItem[] {
  if (!isQuotaSupportedKind(kind) || !snapshot || isAuthExpiredSnapshot(snapshot) || !Array.isArray(snapshot.windows) || snapshot.windows.length === 0) {
    return [];
  }

  const validWindows = snapshot.windows.filter(hasAnyValidValue);
  if (!validWindows.length) return [];

  if (kind === 'antigravity') {
    const hasModelLabels = validWindows.some(w => Boolean((w.model || '').trim()));
    const geminiWindows = hasModelLabels
      ? validWindows.filter(w => /^gemini/i.test((w.model || '').trim()))
      : validWindows.filter(w => !/(claude|gpt)/i.test(w.bucket || ''));

    if (!geminiWindows.length) return [];

    const items: SwitcherQuotaDisplayItem[] = [];
    const fiveHour = geminiWindows.find(isFiveHourWindow);
    const daily = !fiveHour ? geminiWindows.find(isDailyWindow) : undefined;
    const weekly = geminiWindows.find(isWeeklyWindow);

    if (fiveHour) {
      items.push({
        key: 'gemini-5h',
        kind: 'short',
        label: '5h',
        fullLabel: 'Gemini 5 小时额度',
        remainingPercent: normalizePercent(fiveHour.remainingPercent),
        resetsAt: normalizeResetSeconds(fiveHour.resetsAt),
      });
    } else if (daily) {
      items.push({
        key: 'gemini-daily',
        kind: 'short',
        label: '日',
        fullLabel: 'Gemini 每日额度',
        remainingPercent: normalizePercent(daily.remainingPercent),
        resetsAt: normalizeResetSeconds(daily.resetsAt),
      });
    }

    if (weekly) {
      items.push({
        key: 'gemini-weekly',
        kind: 'weekly',
        label: '周',
        fullLabel: 'Gemini 每周额度',
        remainingPercent: normalizePercent(weekly.remainingPercent),
        resetsAt: normalizeResetSeconds(weekly.resetsAt),
      });
    }

    if (items.length) return items;

    return geminiWindows.slice(0, 2).map((w, idx) => ({
      key: `gemini-${idx}`,
      kind: 'other',
      label: w.bucket.length > 6 ? `${w.bucket.slice(0, 6)}…` : w.bucket,
      fullLabel: `Gemini ${w.bucket}`,
      remainingPercent: normalizePercent(w.remainingPercent),
      resetsAt: normalizeResetSeconds(w.resetsAt),
    }));
  }

  if (kind === 'chatgpt') {
    const primaryMatches = validWindows.filter(w => /^(codex|chatgpt|gpt)$/i.test((w.bucket || '').trim()));
    const firstBucket = (validWindows[0]?.bucket || '').trim().toLowerCase();
    const pool = primaryMatches.length
      ? primaryMatches
      : validWindows.filter(w => (w.bucket || '').trim().toLowerCase() === firstBucket);

    const items: SwitcherQuotaDisplayItem[] = [];
    const shortWin = pool.find(
      w => (typeof w.minutes === 'number' && w.minutes > 0 && w.minutes < 1440) || isFiveHourWindow(w),
    );
    const dailyWin = !shortWin ? pool.find(isDailyWindow) : undefined;
    const weeklyWin = pool.find(isWeeklyWindow);

    if (shortWin) {
      const shortLabel = typeof shortWin.minutes === 'number' && shortWin.minutes > 0
        ? formatDurationShort(shortWin.minutes)
        : '5h';
      items.push({
        key: 'codex-short',
        kind: 'short',
        label: shortLabel,
        fullLabel: `Codex ${shortLabel === '5h' ? '5 小时' : shortLabel}额度`,
        remainingPercent: normalizePercent(shortWin.remainingPercent),
        resetsAt: normalizeResetSeconds(shortWin.resetsAt),
      });
    } else if (dailyWin) {
      items.push({
        key: 'codex-daily',
        kind: 'short',
        label: '日',
        fullLabel: 'Codex 每日额度',
        remainingPercent: normalizePercent(dailyWin.remainingPercent),
        resetsAt: normalizeResetSeconds(dailyWin.resetsAt),
      });
    }

    if (weeklyWin) {
      items.push({
        key: 'codex-weekly',
        kind: 'weekly',
        label: '周',
        fullLabel: 'Codex 每周额度',
        remainingPercent: normalizePercent(weeklyWin.remainingPercent),
        resetsAt: normalizeResetSeconds(weeklyWin.resetsAt),
      });
    }

    if (items.length) return items;

    return pool.slice(0, 2).map((w, idx) => {
      const label = typeof w.minutes === 'number' && w.minutes > 0
        ? formatDurationShort(w.minutes)
        : (w.bucket.length > 6 ? `${w.bucket.slice(0, 6)}…` : w.bucket);
      return {
        key: `codex-${idx}`,
        kind: 'other',
        label,
        fullLabel: `Codex ${w.bucket}`,
        remainingPercent: normalizePercent(w.remainingPercent),
        resetsAt: normalizeResetSeconds(w.resetsAt),
      };
    });
  }

  if (kind === 'cursor') {
    return validWindows.slice(0, 2).map((w, idx) => {
      const weekly = w.minutes === 10080 || isWeeklyWindow(w);
      const monthly = typeof w.minutes === 'number' && w.minutes >= 28 * 1440 && w.minutes <= 32 * 1440;
      const label = weekly
        ? '周'
        : monthly
          ? '月'
          : typeof w.minutes === 'number' && w.minutes > 0
            ? formatDurationShort(w.minutes)
            : '周期';
      const fullLabel = weekly
        ? 'Cursor 每周额度'
        : monthly
          ? 'Cursor 本月额度'
          : `Cursor ${w.bucket || '周期额度'}`;
      return {
        key: `cursor-${idx}`,
        kind: weekly ? 'weekly' : 'other',
        label,
        fullLabel,
        remainingPercent: normalizePercent(w.remainingPercent),
        resetsAt: normalizeResetSeconds(w.resetsAt),
      };
    });
  }

  // Claude
  const items: SwitcherQuotaDisplayItem[] = [];
  const shortWin = validWindows.find(isFiveHourWindow);
  const dailyWin = !shortWin ? validWindows.find(isDailyWindow) : undefined;
  const generalWeekly = validWindows.find(w => {
    if (!isWeeklyWindow(w)) return false;
    const bucket = (w.bucket || '').trim();
    return !/\((?!all models\b)[^)]+\)/i.test(bucket);
  });
  const fallbackWeekly = !generalWeekly ? validWindows.find(isWeeklyWindow) : undefined;
  const weeklyWin = generalWeekly ?? fallbackWeekly;

  if (shortWin) {
    items.push({
      key: 'claude-5h',
      kind: 'short',
      label: '5h',
      fullLabel: 'Claude 5 小时额度',
      remainingPercent: normalizePercent(shortWin.remainingPercent),
      resetsAt: normalizeResetSeconds(shortWin.resetsAt),
    });
  } else if (dailyWin) {
    items.push({
      key: 'claude-daily',
      kind: 'short',
      label: '日',
      fullLabel: 'Claude 每日额度',
      remainingPercent: normalizePercent(dailyWin.remainingPercent),
      resetsAt: normalizeResetSeconds(dailyWin.resetsAt),
    });
  }

  if (weeklyWin) {
    const modelMatch = /\((.+?)(?:\s+only)?\)/i.exec(weeklyWin.bucket || '');
    const isScoped = Boolean(modelMatch && !/^all models$/i.test(modelMatch[1].trim()));
    items.push({
      key: 'claude-weekly',
      kind: 'weekly',
      label: isScoped && modelMatch ? `周(${modelMatch[1].trim()})` : '周',
      fullLabel: isScoped && modelMatch ? `Claude 每周额度 (${modelMatch[1].trim()})` : 'Claude 每周额度',
      remainingPercent: normalizePercent(weeklyWin.remainingPercent),
      resetsAt: normalizeResetSeconds(weeklyWin.resetsAt),
    });
  }

  if (items.length) return items;

  return validWindows.slice(0, 2).map((w, idx) => ({
    key: `claude-${idx}`,
    kind: 'other',
    label: w.bucket.length > 8 ? `${w.bucket.slice(0, 8)}…` : w.bucket,
    fullLabel: `Claude ${w.bucket}`,
    remainingPercent: normalizePercent(w.remainingPercent),
    resetsAt: normalizeResetSeconds(w.resetsAt),
  }));
}

const pad = (value: number) => String(value).padStart(2, '0');

/** Formats a Unix-second reset timestamp into a compact countdown + full tooltip label. */
export function formatResetCountdown(
  resetsAt: number | null | undefined,
  now: number,
): ResetCountdownInfo | null {
  const seconds = normalizeResetSeconds(resetsAt);
  if (seconds === null) return null;

  const resetMs = seconds * 1000;
  const resetDate = new Date(resetMs);
  if (!Number.isFinite(resetDate.getTime())) return null;

  const sameDay = resetDate.toDateString() === new Date(now).toDateString();
  const resetLabel = sameDay
    ? `${pad(resetDate.getHours())}:${pad(resetDate.getMinutes())}`
    : `${pad(resetDate.getMonth() + 1)}月${pad(resetDate.getDate())}日 ${pad(resetDate.getHours())}:${pad(resetDate.getMinutes())}`;

  const remaining = resetMs - now;
  if (remaining <= 0) {
    return {
      short: '待刷新',
      full: `${resetLabel} 重置（已到重置时间，等待刷新）`,
      resetLabel,
      expired: true,
    };
  }

  if (remaining < 60_000) {
    return {
      short: '<1分后',
      full: `${resetLabel} 重置（不到 1 分钟后）`,
      resetLabel,
      expired: false,
    };
  }

  const totalMinutes = Math.ceil(remaining / 60_000);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const mins = totalMinutes % 60;

  let short: string;
  if (days > 0) {
    short = hours > 0 ? `${days}天${hours}小时后` : `${days}天后`;
  } else if (hours > 0) {
    short = mins > 0 ? `${hours}小时${mins}分后` : `${hours}小时后`;
  } else {
    short = `${mins}分钟后`;
  }

  const fullParts = [
    days ? `${days} 天` : '',
    hours ? `${hours} 小时` : '',
    mins ? `${mins} 分钟` : '',
  ].filter(Boolean);

  return {
    short,
    full: `${resetLabel} 重置（${fullParts.join(' ')}后）`,
    resetLabel,
    expired: false,
  };
}

/** Concise one-line aggregate for multi-account provider rows on the overview page. */
export function summarizeGroupQuota(
  kind: string,
  accounts: AgentConnectionChoice[],
  quotas: Record<string, SwitcherQuotaSnapshot>,
  now: number,
): string | null {
  if (!isQuotaSupportedKind(kind) || accounts.length <= 1) return null;

  let measured = 0;
  let available = 0;
  let expiredCount = 0;
  let maxWeekly: number | null = null;
  let soonestReset: number | null = null;

  for (const account of accounts) {
    const snapshot = quotas[account.id];
    if (account.authExpired || isAuthExpiredSnapshot(snapshot)) {
      expiredCount += 1;
      continue;
    }
    const items = extractSwitcherQuotaItems(kind, snapshot);
    if (!items.length) {
      if (isManagedQuotaSnapshot(snapshot)) {
        measured += 1;
        available += 1;
      }
      continue;
    }
    measured += 1;

    const weekly = items.find(item => item.kind === 'weekly') ?? items[items.length - 1];
    const short = items.find(item => item.kind === 'short');
    const weeklyPct = weekly?.remainingPercent ?? null;
    const shortPct = short?.remainingPercent ?? null;

    if (weeklyPct !== null && (maxWeekly === null || weeklyPct > maxWeekly)) {
      maxWeekly = weeklyPct;
    }

    const usableNow = (weeklyPct === null || weeklyPct > 0) && (shortPct === null || shortPct > 0);
    if (usableNow) available += 1;

    for (const item of items) {
      if (item.resetsAt !== null && item.resetsAt * 1000 > now) {
        if (soonestReset === null || item.resetsAt < soonestReset) {
          soonestReset = item.resetsAt;
        }
      }
    }
  }

  if (measured === 0) {
    if (expiredCount > 0) {
      return expiredCount === accounts.length
        ? `${expiredCount} 个账号授权已失效，请重新登录`
        : `${expiredCount} 个授权已失效`;
    }
    return null;
  }

  const prefix = kind === 'antigravity' ? 'Gemini ' : '';
  if (available === 0 && soonestReset !== null) {
    const countdown = formatResetCountdown(soonestReset, now);
    if (countdown) {
      const base = `${prefix}暂无余量 · 最快 ${countdown.short}刷新`;
      return expiredCount > 0 ? `${base} · ${expiredCount} 个授权已失效` : base;
    }
  }

  const parts = [`${prefix}${available}/${accounts.length} 可用`];
  if (maxWeekly !== null) {
    parts.push(`最高周额 ${maxWeekly}%`);
  }
  if (expiredCount > 0) {
    parts.push(`${expiredCount} 个授权已失效`);
  }
  return parts.join(' · ');
}

/**
 * Loads persisted & refreshed per-account quota snapshots from `/api/agent-connections/quotas`
 * only while the switcher is open and the user has enabled quota display.
 */
export function useSwitcherQuotas(enabled: boolean): {
  quotas: Record<string, SwitcherQuotaSnapshot>;
  loading: boolean;
  refreshing: boolean;
  progress: { done: number; total: number } | null;
  now: number;
  refresh: () => void;
} {
  const [quotas, setQuotas] = useState<Record<string, SwitcherQuotaSnapshot>>({});
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [revision, setRevision] = useState(0);

  const refresh = useCallback(() => {
    setRevision(value => value + 1);
  }, []);

  useEffect(() => {
    if (!enabled) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [enabled]);

  useEffect(() => {
    if (!enabled) {
      setLoading(false);
      setRefreshing(false);
      setProgress(null);
      return;
    }

    const fetchQuotas = api.agentConnections?.quotas;
    if (typeof fetchQuotas !== 'function') return;

    const controller = new AbortController();
    const { signal } = controller;
    let pollTimer: ReturnType<typeof setTimeout> | undefined;

    const applyPayload = (payload: SwitcherQuotasPayload | null | undefined) => {
      if (!payload || typeof payload !== 'object') return;
      if (payload.quotas && typeof payload.quotas === 'object') {
        setQuotas(payload.quotas);
      }
      setRefreshing(Boolean(payload.refreshing));
      setProgress(payload.refreshing && payload.progress ? payload.progress : null);
      setNow(Date.now());
    };

    const load = async () => {
      setLoading(true);
      const force = revision > 0;
      let payload = await readApiJson<SwitcherQuotasPayload>(await fetchQuotas(force, signal));
      if (signal.aborted) return;
      applyPayload(payload);
      setLoading(false);

      let attempts = 0;
      while (!signal.aborted && payload?.refreshing && attempts < 30) {
        attempts += 1;
        await new Promise<void>(resolve => {
          pollTimer = setTimeout(resolve, 1500);
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        if (signal.aborted) return;
        payload = await readApiJson<SwitcherQuotasPayload>(await fetchQuotas(false, signal));
        if (!signal.aborted) applyPayload(payload);
      }
      if (!signal.aborted) {
        setRefreshing(false);
        setProgress(null);
      }
    };

    void load().catch(() => {
      if (!signal.aborted) {
        setLoading(false);
        setRefreshing(false);
        setProgress(null);
      }
    });

    return () => {
      if (pollTimer) clearTimeout(pollTimer);
      controller.abort();
    };
  }, [enabled, revision]);

  return { quotas, loading, refreshing, progress, now, refresh };
}
