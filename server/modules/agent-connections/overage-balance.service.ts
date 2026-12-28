import { accountQuotasDb, appConfigDb, keepsRecordsInMemory } from '@/modules/database/index.js';
import type { AnyRecord, LLMProvider } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

export type OverageProvider = 'antigravity' | 'codex' | 'claude' | 'cursor';

export type OverageControlMode =
  | 'native_remote'
  | 'native_local'
  | 'local_guard'
  | 'managed';

export type OverageBalanceInfo = {
  connectionId: string;
  provider: OverageProvider;
  supported: boolean;
  enabled: boolean;
  nativeEnabled: boolean | null;
  guardEnabled: boolean;
  canToggle: boolean;
  canToggleNative: boolean;
  controlMode: OverageControlMode;
  balanceLabel: string;
  balanceAmount?: number | null;
  usedAmount?: number | null;
  limitAmount?: number | null;
  /** Parts of the balance that expire, soonest first; `expiresAt` in seconds. */
  expiring?: { granted: number | null; remaining: number; expiresAt: number | null }[];
  currency?: string | null;
  unlimited?: boolean;
  hasCredits?: boolean | null;
  ordinaryUsageAllowed?: boolean | null;
  note?: string;
  dashboardUrl?: string;
  updatedAt?: number;
};

export type StoredOveragePreference = {
  guardEnabled: boolean;
  lastCursorHardLimit?: number;
  updatedAt: number;
};

const OVERAGE_PREFS_CONFIG_KEY = 'agent_overage_balance_prefs_v1';
const AGY_CREDITS_URL = 'https://antigravity.google/g1-credits';
const GEMINI_ADMIN_URL = 'https://gemini.admin.google.com';
const CODEX_USAGE_URL = 'https://chatgpt.com/settings/usage';
const CLAUDE_USAGE_URL = 'https://claude.ai/settings/usage';
const CURSOR_USAGE_URL = 'https://cursor.com/dashboard?tab=usage';
const CURSOR_UNLIMITED_THRESHOLD = 2_000_000_000;

let memoryPrefs: Record<string, StoredOveragePreference> = {};

function readAllPreferences(): Record<string, StoredOveragePreference> {
  if (keepsRecordsInMemory()) {
    return { ...memoryPrefs };
  }
  try {
    const raw = appConfigDb.get(OVERAGE_PREFS_CONFIG_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as Record<string, StoredOveragePreference>;
  } catch {
    return {};
  }
}

function writeAllPreferences(prefs: Record<string, StoredOveragePreference>): void {
  if (keepsRecordsInMemory()) {
    memoryPrefs = { ...prefs };
    return;
  }
  appConfigDb.set(OVERAGE_PREFS_CONFIG_KEY, JSON.stringify(prefs));
}

export function clearMemoryOveragePreferences(): void {
  memoryPrefs = {};
}

export function getOveragePreference(connectionId: string): StoredOveragePreference | null {
  const all = readAllPreferences();
  const entry = all[connectionId];
  return entry && typeof entry.guardEnabled === 'boolean' ? entry : null;
}

export function setOveragePreference(
  connectionId: string,
  patch: Partial<StoredOveragePreference> & { guardEnabled?: boolean },
): StoredOveragePreference {
  const all = readAllPreferences();
  const prev = all[connectionId];
  const next: StoredOveragePreference = {
    guardEnabled: typeof patch.guardEnabled === 'boolean' ? patch.guardEnabled : (prev?.guardEnabled ?? true),
    ...(typeof patch.lastCursorHardLimit === 'number' && Number.isFinite(patch.lastCursorHardLimit) && patch.lastCursorHardLimit > 0
      ? { lastCursorHardLimit: Math.round(patch.lastCursorHardLimit) }
      : prev?.lastCursorHardLimit
        ? { lastCursorHardLimit: prev.lastCursorHardLimit }
        : {}),
    updatedAt: Date.now(),
  };
  all[connectionId] = next;
  writeAllPreferences(all);
  return next;
}

function formatUsd(value: number): string {
  return `$${value.toFixed(2)}`;
}

function formatCredits(value: number): string {
  return `${Math.round(value).toLocaleString('en-US')} 积分`;
}

/** Whole credits do not matter for a balance of thousands; a nearly empty one still shows its decimals. */
function formatCodexCredits(value: number): string {
  return `${value.toLocaleString('en-US', { maximumFractionDigits: Math.abs(value) < 10 ? 2 : 1 })} Credits`;
}

export function isOverageProvider(provider: string): provider is OverageProvider {
  return provider === 'antigravity' || provider === 'codex' || provider === 'claude' || provider === 'cursor';
}

export function buildAntigravityOverageBalance(
  connectionId: string,
  quota: AnyRecord | null | undefined,
): OverageBalanceInfo {
  const pref = getOveragePreference(connectionId);
  const managed = quota?.quotaMode === 'managed' || quota?.status === 'managed' || quota?.creditsIneligible === true;
  const nativeEnabled = typeof quota?.useG1Credits === 'boolean' ? quota.useG1Credits : false;
  const creditsRaw = typeof quota?.credits === 'number' && Number.isFinite(quota.credits) ? quota.credits : null;
  const creditsReported = Boolean(quota?.creditsReported);
  // The bridge gives 0 both for an empty balance and for one it could not read.
  const creditsKnown = creditsReported || (creditsRaw ?? 0) > 0;
  const guardEnabled = pref ? pref.guardEnabled : (managed ? true : nativeEnabled);

  if (managed) {
    return {
      connectionId,
      provider: 'antigravity',
      supported: true,
      enabled: guardEnabled,
      nativeEnabled: null,
      guardEnabled,
      canToggle: true,
      canToggleNative: false,
      controlMode: 'managed',
      balanceLabel: '组织按量积分（管理员托管）',
      currency: 'credits',
      note: 'Google Workspace / 团队账号的按量 AI Credits 由管理员在 Gemini 管理后台控制；此处开关控制 MintCLI 本地是否放行超额任务。',
      dashboardUrl: GEMINI_ADMIN_URL,
      updatedAt: pref?.updatedAt ?? (typeof quota?.checkedAt === 'number' ? quota.checkedAt : undefined),
    };
  }

  const effectiveEnabled = nativeEnabled && guardEnabled;
  const balanceLabel = creditsReported && creditsRaw !== null
    ? `${effectiveEnabled ? '已开启' : '已关闭'} · 剩余 ${formatCredits(creditsRaw)}`
    : effectiveEnabled
      ? (creditsKnown && creditsRaw !== null ? `已开启 · 剩余 ${formatCredits(creditsRaw)}` : '已开启 AI Credits')
      : (creditsRaw !== null && creditsRaw > 0 ? `未开启 · 剩余 ${formatCredits(creditsRaw)}` : '未开启 AI Credits');

  return {
    connectionId,
    provider: 'antigravity',
    supported: true,
    enabled: effectiveEnabled,
    nativeEnabled,
    guardEnabled,
    canToggle: true,
    canToggleNative: true,
    controlMode: 'native_local',
    balanceLabel,
    balanceAmount: creditsKnown ? creditsRaw : null,
    currency: 'credits',
    hasCredits: creditsKnown && creditsRaw !== null ? creditsRaw > 0 : null,
    note: '同步写入该账号专属 agy settings.json 的 useG1Credits 开关；基础 5 小时/周配额用尽后是否自动消耗 Google One AI 积分。',
    dashboardUrl: typeof quota?.creditsBillingUrl === 'string' && quota.creditsBillingUrl ? quota.creditsBillingUrl : AGY_CREDITS_URL,
    updatedAt: pref?.updatedAt ?? (typeof quota?.checkedAt === 'number' ? quota.checkedAt : undefined),
  };
}

export function buildCodexOverageBalance(
  connectionId: string,
  quota: AnyRecord | null | undefined,
): OverageBalanceInfo {
  const pref = getOveragePreference(connectionId);
  const credits = quota?.credits && typeof quota.credits === 'object' ? quota.credits as AnyRecord : null;
  const hasCredits = typeof credits?.hasCredits === 'boolean' ? credits.hasCredits : null;
  const unlimited = Boolean(credits?.unlimited);
  const rawBalance = typeof credits?.balance === 'string' && credits.balance.trim()
    ? Number(credits.balance.trim())
    : typeof credits?.balance === 'number' && Number.isFinite(credits.balance)
      ? credits.balance
      : null;
  const balanceAmount = rawBalance !== null && Number.isFinite(rawBalance) ? rawBalance : null;
  const ordinaryUsageAllowed = typeof quota?.ordinaryUsageAllowed === 'boolean' ? quota.ordinaryUsageAllowed : null;
  // OpenAI automatically uses credits when available; default guard to ON unless the user turns it OFF.
  const guardEnabled = pref ? pref.guardEnabled : true;

  let balanceLabel: string;
  if (unlimited) {
    balanceLabel = '无限 Credits';
  } else if (balanceAmount !== null) {
    balanceLabel = `剩余 ${formatCodexCredits(balanceAmount)}`;
  } else if (hasCredits === true) {
    balanceLabel = 'Credits 可用（账号/团队池）';
  } else if (hasCredits === false) {
    balanceLabel = '暂无可用 Credits';
  } else {
    balanceLabel = '待读取 Credits 状态';
  }

  return {
    connectionId,
    provider: 'codex',
    supported: true,
    enabled: guardEnabled,
    nativeEnabled: hasCredits,
    guardEnabled,
    canToggle: true,
    canToggleNative: false,
    controlMode: 'local_guard',
    balanceLabel,
    balanceAmount,
    expiring: Array.isArray(credits?.expiring) ? credits.expiring as OverageBalanceInfo['expiring'] : [],
    currency: 'credits',
    unlimited,
    hasCredits,
    ordinaryUsageAllowed,
    note: 'OpenAI 官方在基础配额耗尽后会自动扣除 Credits（无官方独立关闭开关）；关闭此处开关后，MintCLI 会在基础配额用尽时拦截任务以保护余额。',
    dashboardUrl: CODEX_USAGE_URL,
    updatedAt: pref?.updatedAt ?? (typeof quota?.checkedAt === 'number' ? quota.checkedAt : undefined),
  };
}

export function buildClaudeOverageBalance(
  connectionId: string,
  quota: AnyRecord | null | undefined,
): OverageBalanceInfo {
  const pref = getOveragePreference(connectionId);
  const extra = quota?.extraUsage && typeof quota.extraUsage === 'object' ? quota.extraUsage as AnyRecord : null;
  const nativeEnabled = typeof extra?.isEnabled === 'boolean' ? extra.isEnabled : null;
  const canToggleNative = extra?.canToggle === true;
  const usedDollars = typeof extra?.usedDollars === 'number' && Number.isFinite(extra.usedDollars) ? extra.usedDollars : null;
  const limitDollars = typeof extra?.limitDollars === 'number' && Number.isFinite(extra.limitDollars) ? extra.limitDollars : null;
  const prepaidBalanceDollars = typeof extra?.prepaidBalanceDollars === 'number' && Number.isFinite(extra.prepaidBalanceDollars)
    ? extra.prepaidBalanceDollars
    : null;
  const disabledReason = typeof extra?.disabledReason === 'string' && extra.disabledReason ? extra.disabledReason : null;
  const guardEnabled = pref ? pref.guardEnabled : (nativeEnabled ?? true);
  const effectiveEnabled = canToggleNative
    ? (nativeEnabled === null ? guardEnabled : nativeEnabled && guardEnabled)
    : (nativeEnabled === false ? false : guardEnabled);

  let balanceLabel: string;
  if (nativeEnabled === true) {
    if (limitDollars !== null && usedDollars !== null) {
      balanceLabel = `已开启 · 已用 ${formatUsd(usedDollars)} / ${formatUsd(limitDollars)}${prepaidBalanceDollars !== null ? ` · 预付余额 ${formatUsd(prepaidBalanceDollars)}` : ''}`;
    } else if (prepaidBalanceDollars !== null) {
      balanceLabel = `已开启 · 预付余额 ${formatUsd(prepaidBalanceDollars)}`;
    } else if (usedDollars !== null) {
      balanceLabel = `已开启 · 已用 ${formatUsd(usedDollars)}`;
    } else {
      balanceLabel = '已开启 Usage Credits';
    }
  } else if (nativeEnabled === false) {
    balanceLabel = prepaidBalanceDollars !== null && prepaidBalanceDollars > 0
      ? `未开启 · 预付余额 ${formatUsd(prepaidBalanceDollars)}`
      : '未开启 Extra Usage';
  } else {
    balanceLabel = '待读取 Extra Usage 状态';
  }

  const note = canToggleNative
    ? '支持同步切换 Claude 官方 Extra Usage（Usage Credits）开关，并叠加 MintCLI 本地超额拦截保护。'
    : disabledReason
      ? `官方状态限制（${disabledReason}），当前由 MintCLI 本地守卫控制；可在 claude.ai/settings/usage 管理计费方式。`
      : '当前账号计费渠道（如 Google Play / 组织托管）暂不支持通过 OAuth 远程开启官方 Extra Usage；此处开关作为 MintCLI 本地超额拦截守卫，可在 claude.ai/settings/usage 查看或开通。';

  return {
    connectionId,
    provider: 'claude',
    supported: true,
    enabled: effectiveEnabled,
    nativeEnabled,
    guardEnabled,
    canToggle: true,
    canToggleNative,
    controlMode: canToggleNative ? 'native_remote' : 'local_guard',
    balanceLabel,
    balanceAmount: prepaidBalanceDollars,
    usedAmount: usedDollars,
    limitAmount: limitDollars,
    currency: typeof extra?.currency === 'string' && extra.currency ? extra.currency : 'USD',
    hasCredits: prepaidBalanceDollars !== null ? prepaidBalanceDollars > 0 : (nativeEnabled === true ? true : null),
    note,
    dashboardUrl: CLAUDE_USAGE_URL,
    updatedAt: pref?.updatedAt ?? (typeof quota?.checkedAt === 'number' ? quota.checkedAt : undefined),
  };
}

export function buildCursorOverageBalance(
  connectionId: string,
  quota: AnyRecord | null | undefined,
): OverageBalanceInfo {
  const pref = getOveragePreference(connectionId);
  const onDemand = quota?.onDemand && typeof quota.onDemand === 'object' ? quota.onDemand as AnyRecord : null;
  const disabledByOrg = onDemand?.disabledByOrg === true;
  const nativeEnabled = typeof onDemand?.enabled === 'boolean' ? onDemand.enabled : null;
  const hardLimit = typeof onDemand?.hardLimit === 'number' && Number.isFinite(onDemand.hardLimit) ? onDemand.hardLimit : null;
  const unlimited = onDemand?.kind === 'unlimited' || (hardLimit !== null && hardLimit >= CURSOR_UNLIMITED_THRESHOLD);
  const usedDollars = typeof onDemand?.usedDollars === 'number' && Number.isFinite(onDemand.usedDollars) ? onDemand.usedDollars : null;
  const limitDollars = typeof onDemand?.limitDollars === 'number' && Number.isFinite(onDemand.limitDollars)
    ? onDemand.limitDollars
    : (!unlimited && hardLimit !== null && hardLimit > 0 ? hardLimit : null);
  const canToggleNative = !disabledByOrg && onDemand?.limitType !== 'team';
  const guardEnabled = pref ? pref.guardEnabled : (nativeEnabled ?? true);
  const effectiveEnabled = nativeEnabled === null ? guardEnabled : (nativeEnabled && guardEnabled);

  let balanceLabel: string;
  if (disabledByOrg) {
    balanceLabel = '组织已禁用按需消费';
  } else if (nativeEnabled === true) {
    if (unlimited) {
      balanceLabel = `已开启 · 无上限${usedDollars !== null ? `（已用 ${formatUsd(usedDollars)}）` : ''}`;
    } else if (limitDollars !== null) {
      balanceLabel = `已开启 · 上限 ${formatUsd(limitDollars)}${usedDollars !== null ? `（已用 ${formatUsd(usedDollars)}）` : ''}`;
    } else {
      balanceLabel = '已开启按需消费';
    }
  } else if (nativeEnabled === false) {
    balanceLabel = `已关闭${usedDollars !== null && usedDollars > 0 ? `（本周期已用 ${formatUsd(usedDollars)}）` : ''}`;
  } else {
    balanceLabel = '待读取按需消费状态';
  }

  return {
    connectionId,
    provider: 'cursor',
    supported: true,
    enabled: effectiveEnabled,
    nativeEnabled,
    guardEnabled,
    canToggle: true,
    canToggleNative,
    controlMode: disabledByOrg ? 'managed' : (canToggleNative ? 'native_remote' : 'local_guard'),
    balanceLabel,
    usedAmount: usedDollars,
    limitAmount: limitDollars,
    currency: 'USD',
    unlimited,
    hasCredits: nativeEnabled,
    note: canToggleNative
      ? '直接同步 Cursor 官方 On-Demand Spend（SetHardLimit）；关闭时自动记住原限额，重新开启时恢复。'
      : '团队/组织按需限额由管理员控制；此处开关同时生效为 MintCLI 本地超额拦截守卫。',
    dashboardUrl: CURSOR_USAGE_URL,
    updatedAt: pref?.updatedAt ?? (typeof quota?.checkedAt === 'number' ? quota.checkedAt : undefined),
  };
}

export function attachOverageBalance(
  connectionId: string,
  provider: string,
  quota: AnyRecord | null | undefined,
): OverageBalanceInfo | undefined {
  if (!isOverageProvider(provider)) return undefined;
  if (provider === 'antigravity') return buildAntigravityOverageBalance(connectionId, quota);
  if (provider === 'codex') return buildCodexOverageBalance(connectionId, quota);
  if (provider === 'claude') return buildClaudeOverageBalance(connectionId, quota);
  return buildCursorOverageBalance(connectionId, quota);
}

/**
 * Checks whether a cached quota snapshot shows the account's included subscription quota is currently exhausted.
 * Ignores windows whose reset timestamp has already passed so stale 0% snapshots never cause false blocks.
 */
export function isBaseQuotaExhausted(
  provider: OverageProvider,
  snapshot: AnyRecord | null | undefined,
  nowMs = Date.now(),
): boolean {
  if (!snapshot || typeof snapshot !== 'object') return false;
  if (snapshot.status === 'managed' || snapshot.quotaMode === 'managed') return false;
  const nowSec = Math.floor(nowMs / 1000);
  const checkedAt = typeof snapshot.checkedAt === 'number' && Number.isFinite(snapshot.checkedAt) ? snapshot.checkedAt : 0;
  // Never block based on snapshots older than 6 hours without a fresh check.
  if (checkedAt > 0 && nowMs - checkedAt > 6 * 3600_000) return false;

  const windows = Array.isArray(snapshot.windows) ? snapshot.windows as AnyRecord[] : [];
  const activeZeroWindows = windows.filter((w) => {
    const rem = typeof w?.remainingPercent === 'number' && Number.isFinite(w.remainingPercent) ? w.remainingPercent : null;
    if (rem === null || rem > 0) return false;
    const resetsAt = typeof w?.resetsAt === 'number' && Number.isFinite(w.resetsAt) ? w.resetsAt : null;
    if (resetsAt !== null && resetsAt <= nowSec) return false;
    return true;
  });

  if (provider === 'codex') {
    if (activeZeroWindows.length > 0) return true;
    // If Codex explicitly reported ordinaryUsageAllowed=false and no window has already passed its reset time:
    if (snapshot.ordinaryUsageAllowed === false && windows.length > 0) {
      const anyActiveResetPending = windows.some((w) => {
        const resetsAt = typeof w?.resetsAt === 'number' && Number.isFinite(w.resetsAt) ? w.resetsAt : null;
        return resetsAt === null || resetsAt > nowSec;
      });
      if (anyActiveResetPending) return true;
    }
    return false;
  }

  if (provider === 'claude') {
    return activeZeroWindows.some((w) => {
      const bucket = String(w?.bucket || '');
      return bucket === '5 小时' || bucket === '7 天 (all models)' || bucket === '7 天';
    });
  }

  if (provider === 'cursor') {
    return activeZeroWindows.length > 0;
  }

  // Antigravity: only block when every percentage window in the primary Gemini group is at 0% (and not yet reset).
  if (provider === 'antigravity') {
    const geminiWindows = windows.filter((w) => typeof w?.remainingPercent === 'number' && /gemini/i.test(String(w?.model || w?.bucket || '')));
    if (!geminiWindows.length) return false;
    return geminiWindows.some((w) => {
      const rem = Number(w.remainingPercent);
      const resetsAt = typeof w?.resetsAt === 'number' && Number.isFinite(w.resetsAt) ? w.resetsAt : null;
      return rem <= 0 && (resetsAt === null || resetsAt > nowSec);
    });
  }

  return false;
}

const PROVIDER_DISPLAY_NAMES: Record<OverageProvider, string> = {
  antigravity: 'Antigravity (agy)',
  codex: 'Codex',
  claude: 'Claude Code',
  cursor: 'Cursor',
};

/**
 * Enforces the user's "use own balance / overage" OFF switch before starting a turn.
 * Skips third-party API connections (`api:*`) and accounts that have not been switched OFF.
 */
export function assertOverageAllowedForTurn(
  provider: LLMProvider,
  rawConnectionId?: unknown,
  resolveCanonicalId?: (provider: OverageProvider, rawConnectionId?: unknown) => string | null,
): void {
  if (!isOverageProvider(provider)) return;
  if (typeof rawConnectionId === 'string' && rawConnectionId.startsWith('api:')) return;

  const canonicalId = resolveCanonicalId
    ? resolveCanonicalId(provider, rawConnectionId)
    : (typeof rawConnectionId === 'string' && rawConnectionId.trim()
      ? (rawConnectionId.includes(':') ? rawConnectionId.trim() : `${provider}:${rawConnectionId.trim()}`)
      : provider === 'cursor'
        ? 'cursor:default'
        : null);

  if (!canonicalId || canonicalId.startsWith('api:')) return;

  const pref = getOveragePreference(canonicalId);
  if (!pref || pref.guardEnabled !== false) return;

  const savedQuota = accountQuotasDb.get(canonicalId);
  if (!savedQuota) return;

  if (isBaseQuotaExhausted(provider, savedQuota)) {
    throw new AppError(
      `${PROVIDER_DISPLAY_NAMES[provider]} 当前账号基础配额已用尽，且已关闭「使用账号余额跑任务」开关。请在额度面板或设置中开启余额开关，或切换其他账号/等待配额重置。`,
      { code: 'OVERAGE_DISABLED_BY_USER', statusCode: 403 },
    );
  }
}
