import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { egressFetch } from '@/modules/egress/index.js';

export type CursorQuotaWindow = {
  bucket: string;
  type?: string;
  minutes: number | null;
  usedPercent: number | null;
  remainingPercent: number | null;
  resetsAt: number | null;
};

export type CursorBillingSnapshot = {
  status: 'available' | 'unavailable' | 'auth_expired';
  authExpired?: boolean;
  planType?: string;
  subscriptionTier?: string;
  windows: CursorQuotaWindow[];
  checkedAt: number;
  source: string;
  reason?: string;
  dashboardUrl: string;
};

const CURSOR_API_BASE = 'https://api2.cursor.sh';
const CURSOR_DASHBOARD_URL = 'https://cursor.com/dashboard?tab=usage';
const CURSOR_USER_AGENT = 'CursorCLI/mintcli';
const CURSOR_FETCH_TIMEOUT_MS = 12_000;

const CURSOR_PLAN_LABELS: Record<string, string> = {
  free: 'Free',
  free_trial: 'Pro Trial',
  pro: 'Pro',
  pro_plus: 'Pro+',
  'pro+': 'Pro+',
  premium: 'Premium',
  ultra: 'Ultra',
  team: 'Team',
  business: 'Business',
  enterprise: 'Enterprise',
  supergrok: 'SuperGrok',
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function toEpochMs(value: unknown): number | null {
  const num = toFiniteNumber(value);
  if (num === null || num <= 0) return null;
  return num > 1e12 ? num : num * 1000;
}

function normalizeTierLabel(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  if (lower === 'unknown' || lower === 'none') return undefined;
  const snake = lower.replace(/[\s-]+/g, '_');
  if (Object.hasOwn(CURSOR_PLAN_LABELS, lower)) return CURSOR_PLAN_LABELS[lower];
  if (Object.hasOwn(CURSOR_PLAN_LABELS, snake)) return CURSOR_PLAN_LABELS[snake];
  return lower.split(/[\s_-]+/).filter(Boolean).map(word => word[0].toUpperCase() + word.slice(1)).join(' ');
}

/** Used by cli-accounts.service and unit tests to resolve Cursor's official plan tier from stripe/entitlement profile JSON. */
export function formatCursorPlanTier(profile: unknown): string | undefined {
  const data = asRecord(profile);
  if (!data) return undefined;
  const planAccess = asRecord(data.planAccess);
  const candidates: unknown[] = [
    planAccess?.cursorPlanId,
    data.isTeamMember ? data.teamMembershipType : undefined,
    data.membershipType,
    data.individualMembershipType,
    planAccess?.primaryPlan,
  ];
  for (const candidate of candidates) {
    const formatted = normalizeTierLabel(candidate);
    if (formatted) return formatted;
  }
  return undefined;
}

function computeCycleMinutes(startMs: number | null, endMs: number | null): number | null {
  if (startMs === null || endMs === null || endMs <= startMs) return null;
  const diffMs = endMs - startMs;
  if (diffMs >= 86_400_000) {
    const wholeDays = Math.round(diffMs / 86_400_000);
    // Keep DST-shifted billing cycles aligned to clean whole-day durations.
    if (wholeDays > 0 && Math.abs(diffMs - wholeDays * 86_400_000) <= 3 * 3_600_000) {
      return wholeDays * 1440;
    }
  }
  return Math.max(1, Math.round(diffMs / 60_000));
}

function buildUsageWindow(bucket: string, rawUsedPercent: number, minutes: number | null, resetsAt: number | null): CursorQuotaWindow {
  const clamped = Math.max(0, Math.min(100, rawUsedPercent));
  const usedPercent = Math.round(clamped * 10) / 10;
  const remainingPercent = Math.round((100 - clamped) * 10) / 10;
  const type = minutes === 10080 ? 'weekly' : minutes && minutes >= 1440 ? 'cycle' : undefined;
  return {
    bucket,
    ...(type ? { type } : {}),
    minutes,
    usedPercent,
    remainingPercent,
    resetsAt,
  };
}

/** Used by cli-accounts.service and unit tests to convert Cursor GetCurrentPeriodUsage responses into standard quota windows. */
export function parseCursorUsageWindows(usage: unknown): CursorQuotaWindow[] {
  const data = asRecord(usage);
  if (!data) return [];
  const planUsage = asRecord(data.planUsage);
  if (!planUsage) return [];

  const startMs = toEpochMs(data.billingCycleStart);
  const endMs = toEpochMs(data.billingCycleEnd);
  const resetsAt = endMs !== null ? Math.round(endMs / 1000) : null;
  const minutes = computeCycleMinutes(startMs, endMs);

  const totalUsed = toFiniteNumber(planUsage.totalPercentUsed);
  const autoUsed = toFiniteNumber(planUsage.autoPercentUsed);
  const apiUsed = toFiniteNumber(planUsage.apiPercentUsed);

  if (totalUsed !== null) {
    return [buildUsageWindow('周期额度', totalUsed, minutes, resetsAt)];
  }
  if (autoUsed !== null && apiUsed !== null) {
    return [
      buildUsageWindow('Auto 额度', autoUsed, minutes, resetsAt),
      buildUsageWindow('API 额度', apiUsed, minutes, resetsAt),
    ];
  }
  if (autoUsed !== null) {
    return [buildUsageWindow('周期额度', autoUsed, minutes, resetsAt)];
  }
  if (apiUsed !== null) {
    return [buildUsageWindow('周期额度', apiUsed, minutes, resetsAt)];
  }

  const used = toFiniteNumber(planUsage.used);
  const limit = toFiniteNumber(planUsage.limit);
  if (used !== null && limit !== null && limit > 0 && used >= 0) {
    return [buildUsageWindow('周期额度', (used / limit) * 100, minutes, resetsAt)];
  }
  return [];
}

/** Used by readCursorOfficialBilling and unit tests to read the native Cursor CLI access token without copying credentials. */
export function readCursorAccessToken(configRoot?: string): string | null {
  const candidates = configRoot
    ? [path.join(configRoot, 'cursor', 'auth.json')]
    : [
        ...(process.env.XDG_CONFIG_HOME ? [path.join(process.env.XDG_CONFIG_HOME, 'cursor', 'auth.json')] : []),
        path.join(os.homedir(), '.config', 'cursor', 'auth.json'),
      ];
  const seen = new Set<string>();
  for (const filePath of candidates) {
    if (seen.has(filePath)) continue;
    seen.add(filePath);
    try {
      const parsed = asRecord(JSON.parse(fs.readFileSync(filePath, 'utf8')));
      const token = typeof parsed?.accessToken === 'string' ? parsed.accessToken.trim() : '';
      if (token) return token;
    } catch {
      // Auth file does not exist or is unreadable; continue to next candidate.
    }
  }
  return null;
}

async function readJsonSafe(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function isAuthErrorResponse(status: number, body: unknown): boolean {
  if (status === 401) return true;
  if (status !== 403) return false;
  const text = typeof body === 'string' ? body : JSON.stringify(body ?? '');
  return /unauthenticated|not_authenticated|invalid.*token|token.*expired|token.*revoked|session.*ended/i.test(text);
}

/** Used by cli-accounts.service to read Cursor's live subscription tier and current period usage from api2.cursor.sh. */
export async function readCursorOfficialBilling(options?: {
  token?: string | null;
  fetchImpl?: typeof globalThis.fetch;
}): Promise<CursorBillingSnapshot> {
  const token = options?.token !== undefined ? options.token : readCursorAccessToken();
  if (!token) {
    return {
      status: 'unavailable',
      windows: [],
      checkedAt: Date.now(),
      source: 'Cursor 官方用量',
      reason: '当前登录未提供可读取的剩余额度，请在官方控制台查看。',
      dashboardUrl: CURSOR_DASHBOARD_URL,
    };
  }

  let fetchFn: typeof globalThis.fetch;
  try {
    fetchFn = options?.fetchImpl ?? egressFetch('cursor');
  } catch {
    return {
      status: 'unavailable',
      windows: [],
      checkedAt: Date.now(),
      source: 'Cursor 官方用量',
      reason: '暂时无法读取 Cursor 官方额度，请检查代理节点或稍后刷新。',
      dashboardUrl: CURSOR_DASHBOARD_URL,
    };
  }

  const baseHeaders = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
    'User-Agent': CURSOR_USER_AGENT,
  };

  const [profileRes, usageRes] = await Promise.all([
    fetchFn(`${CURSOR_API_BASE}/auth/full_stripe_profile`, {
      method: 'GET',
      headers: baseHeaders,
      redirect: 'error',
      signal: AbortSignal.timeout(CURSOR_FETCH_TIMEOUT_MS),
    }).catch(() => null),
    fetchFn(`${CURSOR_API_BASE}/aiserver.v1.DashboardService/GetCurrentPeriodUsage`, {
      method: 'POST',
      headers: { ...baseHeaders, 'Content-Type': 'application/json' },
      body: '{}',
      redirect: 'error',
      signal: AbortSignal.timeout(CURSOR_FETCH_TIMEOUT_MS),
    }).catch(() => null),
  ]);

  const [profileBody, usageBody] = await Promise.all([
    profileRes ? readJsonSafe(profileRes) : Promise.resolve(null),
    usageRes ? readJsonSafe(usageRes) : Promise.resolve(null),
  ]);

  if ((profileRes && isAuthErrorResponse(profileRes.status, profileBody))
    || (usageRes && isAuthErrorResponse(usageRes.status, usageBody))) {
    return {
      status: 'auth_expired',
      authExpired: true,
      windows: [],
      checkedAt: Date.now(),
      source: 'Cursor 官方用量',
      reason: '授权已失效，请重新登录',
      dashboardUrl: CURSOR_DASHBOARD_URL,
    };
  }

  const subscriptionTier = profileRes?.ok ? formatCursorPlanTier(profileBody) : undefined;
  const windows = usageRes?.ok ? parseCursorUsageWindows(usageBody) : [];

  if (windows.length > 0) {
    return {
      status: 'available',
      ...(subscriptionTier ? { planType: subscriptionTier, subscriptionTier } : {}),
      windows,
      checkedAt: Date.now(),
      source: 'Cursor 官方用量',
      dashboardUrl: CURSOR_DASHBOARD_URL,
    };
  }

  return {
    status: 'unavailable',
    ...(subscriptionTier ? { planType: subscriptionTier, subscriptionTier } : {}),
    windows: [],
    checkedAt: Date.now(),
    source: 'Cursor 官方用量',
    reason: (!profileRes && !usageRes)
      ? '暂时无法读取 Cursor 官方额度，请稍后刷新或在官方控制台查看。'
      : '当前登录未提供可读取的剩余额度，请在官方控制台查看。',
    dashboardUrl: CURSOR_DASHBOARD_URL,
  };
}
