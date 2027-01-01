import { egressEnvironment, egressFetch } from '@/modules/egress/index.js';
import { accountQuotasDb as quotaStore } from '@/modules/database/index.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';

import type { IPty } from 'node-pty';

import { AppError, resolveManagedCli } from '@/shared/index.js';
import { spawnTerminal } from '@/shared/terminal.js';
import type { AnyRecord } from '@/shared/types.js';

type Account = { id: string; name: string; email?: string; subscriptionType?: string; rateLimitTier?: string; seatTier?: string };

const CLAUDE_ORG_TYPE_TO_SUB: Record<string, string> = {
  claude_max: 'max',
  claude_pro: 'pro',
  claude_team: 'team',
  claude_enterprise: 'enterprise',
  claude_free: 'free',
};

const CLAUDE_SEAT_TIER_KIND: Record<string, 'premium' | 'standard' | 'usage_based' | 'other'> = {
  team_tier_1: 'premium',
  team_bendep_nonprofit_premium: 'premium',
  team_labs_premium: 'premium',
  enterprise_tier_1: 'premium',
  enterprise_bendep_premium: 'premium',
  team_standard: 'standard',
  team_bendep_nonprofit_standard: 'standard',
  team_labs_standard: 'standard',
  enterprise_standard: 'standard',
  enterprise_nonprofit: 'standard',
  enterprise_higher_ed: 'standard',
  enterprise_usage_based: 'usage_based',
  enterprise_usage_based_chat: 'usage_based',
  enterprise_hipaa_chat: 'usage_based',
  enterprise_hipaa_chat_and_code: 'usage_based',
  enterprise_lite: 'other',
  enterprise_bendep_global_access: 'other',
};

function resolveClaudeSeatKind(seatTier: unknown): 'premium' | 'standard' | 'usage_based' | 'other' | undefined {
  if (typeof seatTier !== 'string') return undefined;
  const seat = seatTier.trim().toLowerCase();
  if (!seat) return undefined;
  if (Object.hasOwn(CLAUDE_SEAT_TIER_KIND, seat)) return CLAUDE_SEAT_TIER_KIND[seat];
  if (seat.includes('premium')) return 'premium';
  if (seat.includes('standard')) return 'standard';
  if (seat.includes('usage_based')) return 'usage_based';
  return undefined;
}

export function formatClaudeSubscriptionTier(
  subscriptionType: unknown,
  rateLimitTier?: unknown,
  seatTier?: unknown,
): string | undefined {
  const rawSub = typeof subscriptionType === 'string' ? subscriptionType.trim().toLowerCase() : '';
  const sub = Object.hasOwn(CLAUDE_ORG_TYPE_TO_SUB, rawSub) ? CLAUDE_ORG_TYPE_TO_SUB[rawSub] : rawSub;
  const tier = typeof rateLimitTier === 'string' ? rateLimitTier.trim().toLowerCase() : '';
  const seatKind = resolveClaudeSeatKind(seatTier);
  const multMatch = tier.match(/(?:^|_)(\d+x)(?:$|_)/);
  const mult = multMatch ? multMatch[1] : '';
  if (sub === 'max') return mult ? `Max ${mult}` : 'Max';
  if (sub === 'pro') return mult ? `Pro ${mult}` : 'Pro';
  if (sub === 'team') {
    if (seatKind === 'premium') return 'Team Premium';
    if (seatKind === 'standard') return 'Team Standard';
    if (tier === 'default_claude_max_5x') return 'Team Premium';
    return mult ? `Team ${mult}` : 'Team';
  }
  if (sub === 'enterprise') {
    if (seatKind === 'premium') return 'Enterprise Premium';
    if (seatKind === 'standard') return 'Enterprise Standard';
    return mult ? `Enterprise ${mult}` : 'Enterprise';
  }
  if (sub === 'free') return 'Free';
  if (!sub) {
    if (tier.includes('max') && mult) return `Max ${mult}`;
    if (tier.includes('max')) return 'Max';
    if (tier.includes('pro')) return 'Pro';
    return undefined;
  }
  const label = sub.split(/[_-]+/).filter(Boolean).map(w => w[0].toUpperCase() + w.slice(1)).join(' ');
  return mult ? `${label} ${mult}` : label;
}
type Store = { activeId: string; accounts: Account[] };
const root = () => process.env.CLAUDE_ACCOUNTS_ROOT || path.join(os.homedir(), 'unified', 'claude');
const fail = (message: string) => new AppError(message, { code: 'CLAUDE_ACCOUNT_ERROR', statusCode: 400 });
const legacyHome = () => path.join(os.homedir(), '.claude');
const home = (id: string) => {
  if (id !== 'legacy' && !/^[a-f0-9-]{36}$/.test(id)) throw fail('Claude 账号不存在');
  return id === 'legacy' ? legacyHome() : path.join(root(), 'accounts', id);
};
function read(): Store {
  try { return JSON.parse(fs.readFileSync(path.join(root(), 'store.json'), 'utf8')) as Store; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw fail('Claude 账号列表读取失败');
    return { activeId: 'legacy', accounts: [{ id: 'legacy', name: 'Claude 默认账号' }] };
  }
}
function write(value: Store) {
  fs.mkdirSync(root(), { recursive: true, mode: 0o700 });
  const temp = path.join(root(), 'store-' + randomUUID() + '.tmp');
  fs.writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(temp, path.join(root(), 'store.json'));
}
function credentials(id: string): AnyRecord | null {
  try { return JSON.parse(fs.readFileSync(path.join(home(id), '.credentials.json'), 'utf8')); } catch { return null; }
}
function oauthAccountMeta(id: string): AnyRecord | null {
  const candidates = id === 'legacy'
    ? [path.join(home(id), '.claude.json'), path.join(os.homedir(), '.claude.json')]
    : [path.join(home(id), '.claude.json')];
  for (const filePath of candidates) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as AnyRecord;
      if (parsed?.oauthAccount && typeof parsed.oauthAccount === 'object') return parsed.oauthAccount as AnyRecord;
    } catch { /* optional profile metadata */ }
  }
  return null;
}
const busy = new Map<string, number>();
const quotas = new Map<string, AnyRecord>();
const logins = new Map<string, { process: IPty; url?: string; status: string; timer: ReturnType<typeof setTimeout> }>();
const quotaJobs = new Map<string, Promise<AnyRecord>>();
const quotaRateLimitedUntil = new Map<string, number>();
const CLAUDE_RATE_LIMIT_BACKOFF_MS = 60_000;
const identityJobs = new Map<string, Promise<void>>();
const identityRetryAt = new Map<string, number>();
const IDENTITY_RETRY_MS = 120_000;
const nativeBinary = () => process.env.CLAUDE_CLI_PATH || resolveManagedCli('claude') || path.join(path.dirname(createRequire(import.meta.url).resolve('@anthropic-ai/claude-agent-sdk-linux-x64/package.json')), 'claude');
function ensureProfile(id: string) {
  const target = home(id);
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(legacyHome(), 'projects'), { recursive: true, mode: 0o700 });
  if (id !== 'legacy' && !fs.existsSync(path.join(target, 'projects'))) fs.symlinkSync(path.join(legacyHome(), 'projects'), path.join(target, 'projects'), 'dir');
}
function ensureQuotaReady(id: string) {
  const target = home(id);
  const configPath = path.join(target, '.claude.json');
  let parsed: AnyRecord = {};
  try {
    const existing = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (existing && typeof existing === 'object' && !Array.isArray(existing)) parsed = existing as AnyRecord;
  } catch { /* Create minimal onboarding state if missing or unreadable. */ }
  const projects = parsed.projects && typeof parsed.projects === 'object' && !Array.isArray(parsed.projects)
    ? { ...(parsed.projects as AnyRecord) }
    : {};
  const existingProject = projects[target] && typeof projects[target] === 'object' && !Array.isArray(projects[target])
    ? { ...(projects[target] as AnyRecord) }
    : {};
  if (parsed.hasCompletedOnboarding === true && existingProject.hasTrustDialogAccepted === true) return;
  parsed.hasCompletedOnboarding = true;
  existingProject.hasTrustDialogAccepted = true;
  projects[target] = existingProject;
  parsed.projects = projects;
  try {
    const temp = path.join(target, `.claude-${randomUUID()}.tmp`);
    fs.writeFileSync(temp, JSON.stringify(parsed, null, 2), { mode: 0o600 });
    fs.renameSync(temp, configPath);
  } catch { /* Non-fatal; PTY fallback still handles prompts. */ }
}
export function parseClaudeUsageOutput(rawText: string): { bucket: string; remainingPercent: number; resetsAt: null }[] {
  const clean = rawText
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  const byBucket = new Map<string, { bucket: string; remainingPercent: number; resetsAt: null }>();
  const regex = /Current\s*(session|week[^\r\n]*)([\s\S]*?)(?=Current\s*(?:session|week)|$)/gi;
  for (const match of clean.matchAll(regex)) {
    const used = match[2].match(/(-?\d+(?:\.\d+)?)%\s*used/i);
    if (!used || Number(used[1]) < 0 || Number(used[1]) > 100) continue;
    const rawHeader = match[1].trim();
    let bucket: string;
    if (/^session$/i.test(rawHeader)) {
      bucket = '5 小时';
    } else {
      const suffix = rawHeader
        .replace(/^week\s*/i, '')
        .replace(/allmodels/i, 'all models')
        .replace(/([a-z])only\b/i, '$1 only')
        .trim();
      bucket = suffix ? `7 天 ${suffix}` : '7 天';
    }
    byBucket.set(bucket, {
      bucket,
      remainingPercent: remaining(Number(used[1])),
      resetsAt: null,
    });
  }
  return [...byBucket.values()];
}
function publicAccount(account: Account) {
  const cred = credentials(account.id);
  const oauth = cred?.claudeAiOauth && typeof cred.claudeAiOauth === 'object' ? cred.claudeAiOauth as AnyRecord : undefined;
  const meta = oauthAccountMeta(account.id);
  const subType = oauth?.subscriptionType ?? account.subscriptionType;
  const rateLimitTier = oauth?.rateLimitTier ?? account.rateLimitTier;
  const seatTier = oauth?.seatTier ?? meta?.seatTier ?? account.seatTier;
  const subscriptionTier = formatClaudeSubscriptionTier(subType, rateLimitTier, seatTier);
  return { ...account, provider: 'claude', kind: 'claude', authorized: Boolean(oauth?.accessToken), subscriptionTier };
}
function resolve(id?: string) {
  const store = read();
  const account = store.accounts.find(item => item.id === (id || store.activeId));
  if (!account) throw fail('Claude 账号不存在，请重新选择');
  return account;
}
function accountEnv(id: string): Record<string, string> {
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  for (const key of Object.keys(env)) if (/^(?:ANTHROPIC_|CLAUDE_CODE_OAUTH_TOKEN|CLAUDE_CODE_USE_(?:BEDROCK|VERTEX|FOUNDRY))/.test(key)) delete env[key];
  delete env.CLAUDECODE;
  return { ...egressEnvironment('claude', env), CLAUDE_CONFIG_DIR: home(id), BROWSER: '/bin/true' };
}
async function fetchOAuthProfile(accessToken: string): Promise<{
  email?: string;
  subscriptionType?: string;
  rateLimitTier?: string;
  seatTier?: string;
} | null> {
  if (!accessToken || process.env.NODE_ENV === 'test' || process.env.CLAUDE_DISABLE_PROFILE_FETCH === '1') return null;
  try {
    const response = await egressFetch('claude')('https://api.anthropic.com/api/oauth/profile', {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        'Cache-Control': 'no-cache',
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return null;
    const data = await response.json() as AnyRecord;
    const org = data?.organization && typeof data.organization === 'object' ? data.organization as AnyRecord : undefined;
    const acct = data?.account && typeof data.account === 'object' ? data.account as AnyRecord : undefined;
    const orgType = typeof org?.organization_type === 'string' ? org.organization_type.trim().toLowerCase() : '';
    const subscriptionType = orgType && Object.hasOwn(CLAUDE_ORG_TYPE_TO_SUB, orgType) ? CLAUDE_ORG_TYPE_TO_SUB[orgType] : undefined;
    return {
      email: typeof acct?.email_address === 'string' && acct.email_address ? acct.email_address : undefined,
      subscriptionType,
      rateLimitTier: typeof org?.rate_limit_tier === 'string' && org.rate_limit_tier ? org.rate_limit_tier : undefined,
      seatTier: typeof org?.seat_tier === 'string' && org.seat_tier ? org.seat_tier : undefined,
    };
  } catch {
    return null;
  }
}
async function refreshIdentity(id: string) {
  const existing = identityJobs.get(id);
  if (existing) return existing;
  const job = (async () => {
    let email: string | undefined;
    let subscriptionType: string | undefined;
    let rateLimitTier: string | undefined;
    let seatTier: string | undefined;

    const cred = credentials(id);
    const accessToken = typeof cred?.claudeAiOauth?.accessToken === 'string' ? cred.claudeAiOauth.accessToken : '';
    if (accessToken) {
      const profile = await fetchOAuthProfile(accessToken);
      if (profile) {
        email = profile.email;
        subscriptionType = profile.subscriptionType;
        rateLimitTier = profile.rateLimitTier;
        seatTier = profile.seatTier;
      }
    }

    await new Promise<void>(done => execFile(nativeBinary(), ['auth', 'status'], { env: accountEnv(id), timeout: 15000, maxBuffer: 65536 }, (_error, stdout) => {
      try {
        const status = JSON.parse(stdout);
        if (!email && typeof status.email === 'string' && status.email) email = status.email;
        if (!subscriptionType && typeof status.subscriptionType === 'string' && status.subscriptionType) subscriptionType = status.subscriptionType;
        if (!rateLimitTier && typeof status.rateLimitTier === 'string' && status.rateLimitTier) rateLimitTier = status.rateLimitTier;
        if (!seatTier && typeof status.seatTier === 'string' && status.seatTier) seatTier = status.seatTier;
      } catch { /* Missing identity is distinct from successful native authorization. */ }
      done();
    }));

    const meta = oauthAccountMeta(id);
    if (!seatTier && typeof meta?.seatTier === 'string' && meta.seatTier) seatTier = meta.seatTier;

    try {
      const store = read();
      const item = store.accounts.find(value => value.id === id);
      if (item) {
        let changed = false;
        if (email && email !== item.email) { item.email = email; changed = true; }
        if (subscriptionType && subscriptionType !== item.subscriptionType) { item.subscriptionType = subscriptionType; changed = true; }
        if (rateLimitTier && rateLimitTier !== item.rateLimitTier) { item.rateLimitTier = rateLimitTier; changed = true; }
        if (seatTier && seatTier !== item.seatTier) { item.seatTier = seatTier; changed = true; }
        if (changed) write(store);
      }
    } catch { /* Ignore store write failures during background refresh. */ }
    identityRetryAt.set(id, Date.now() + IDENTITY_RETRY_MS);
  })().finally(() => { identityJobs.delete(id); });
  identityJobs.set(id, job);
  return job;
}
function scheduleIdentityRefreshIfNeeded(accounts: Account[]) {
  if (process.env.NODE_ENV === 'test' || process.env.CLAUDE_DISABLE_PROFILE_FETCH === '1') return;
  const now = Date.now();
  for (const account of accounts) {
    if (identityJobs.has(account.id)) continue;
    if ((identityRetryAt.get(account.id) || 0) > now) continue;
    const cred = credentials(account.id);
    const oauth = cred?.claudeAiOauth && typeof cred.claudeAiOauth === 'object' ? cred.claudeAiOauth as AnyRecord : undefined;
    if (!oauth?.accessToken) continue;
    const meta = oauthAccountMeta(account.id);
    const sub = String(oauth.subscriptionType ?? account.subscriptionType ?? '').trim().toLowerCase();
    const rate = oauth.rateLimitTier ?? account.rateLimitTier;
    const seat = oauth.seatTier ?? meta?.seatTier ?? account.seatTier;
    const needsSeat = (sub === 'team' || sub === 'enterprise') && !seat;
    const needsTier = !sub || ((sub === 'max' || sub === 'team') && !rate);
    if (needsSeat || needsTier) void refreshIdentity(account.id);
  }
}

// Official limit-reset ("cedar_ember") program used by the native CLI's /limit-reset command.
const RESET_PROGRAM = 'cedar_ember';
const RESET_GRANT_ID = /^[a-z0-9_-]{1,40}$/;
const RESET_REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;
const RESET_RESULTS = ['reset', 'already_used', 'not_limited', 'cooldown', 'ineligible', 'unavailable'];
let cliUserAgent: Promise<string> | null = null;
/** Eligibility is decided per surface; requests identify as the installed native CLI, which owns the program. */
function nativeUserAgent(): Promise<string> {
  cliUserAgent ??= new Promise(done => execFile(nativeBinary(), ['--version'], { timeout: 15000, maxBuffer: 4096 }, (_error, stdout) => {
    const version = String(stdout || '').match(/\d+\.\d+\.\d+/)?.[0];
    if (!version) cliUserAgent = null;
    done(`claude-cli/${version || '2.1.0'} (external, cli)`);
  }));
  return cliUserAgent;
}
function resetAuth(id: string) {
  const account = resolve(id);
  const accessToken = credentials(account.id)?.claudeAiOauth?.accessToken;
  if (typeof accessToken !== 'string' || !accessToken) throw fail('请先登录 Claude 账号');
  return { account, accessToken, organizationUuid: oauthAccountMeta(account.id)?.organizationUuid as unknown };
}
async function resetRequest(id: string, url: string, init: RequestInit = {}): Promise<AnyRecord> {
  const { accessToken } = resetAuth(id);
  let response: Response;
  try {
    response = await egressFetch('claude')(url, {
      ...init,
      headers: { Authorization: `Bearer ${accessToken}`, 'anthropic-beta': 'oauth-2025-04-20', 'Content-Type': 'application/json', 'User-Agent': await nativeUserAgent() },
      signal: AbortSignal.timeout(25_000),
    });
  } catch { throw new AppError('暂时无法连接 Claude 官方服务，请稍后重试', { code: 'CLAUDE_RESET_UNREACHABLE', statusCode: 502 }); }
  if (response.status === 401 || response.status === 403) throw new AppError('Claude 授权已过期，请先点「刷新额度」让原生 CLI 续期后重试', { code: 'CLAUDE_RESET_AUTH', statusCode: 401 });
  if (response.status === 429) throw new AppError('官方请求过于频繁，请稍后重试', { code: 'CLAUDE_RESET_RATE_LIMITED', statusCode: 429 });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body || typeof body !== 'object') throw new AppError('Claude 官方暂未返回可读取的结果，请稍后重试', { code: 'CLAUDE_RESET_UNAVAILABLE', statusCode: 502 });
  return body as AnyRecord;
}
// Labels match the native /usage screen so official, runtime-event and CLI snapshots merge into the same rows.
const CLAUDE_WINDOW_LABELS: Record<string, string> = {
  five_hour: '5 小时',
  seven_day: '7 天 (all models)',
  seven_day_opus: '7 天 (Opus only)',
  seven_day_sonnet: '7 天 (Sonnet only)',
};
const QUOTA_TTL_MS = 90_000;
const resetSeconds = (value: unknown) => {
  const parsed = typeof value === 'string' ? Date.parse(value) : typeof value === 'number' ? value * (value < 1e12 ? 1000 : 1) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed / 1000) : null;
};
// Preserve the distinction between an unused window and a very small amount of use.
const remaining = (usedPercent: number) => usedPercent > 0 && usedPercent < 0.1
  ? 100 - usedPercent
  : Math.round((100 - Math.min(100, usedPercent)) * 10) / 10;
export type ClaudeExtraUsageSnapshot = {
  isEnabled: boolean;
  canToggle: boolean;
  canPurchaseCredits: boolean;
  usedDollars: number | null;
  limitDollars: number | null;
  prepaidBalanceDollars: number | null;
  currency: string;
  disabledReason: string | null;
  spendLimitReached: boolean;
};

function minorToMajor(amount: unknown, exponent = 2): number | null {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return null;
  const divisor = 10 ** (Number.isInteger(exponent) && exponent >= 0 && exponent <= 6 ? exponent : 2);
  return Math.round((amount / divisor) * 100) / 100;
}

/** Extracts Claude Extra Usage / Usage Credits status from /api/oauth/usage (and optional prepaid credits). */
export function parseClaudeExtraUsage(body: unknown, prepaidBody?: unknown): ClaudeExtraUsageSnapshot | null {
  if (!body || typeof body !== 'object') return null;
  const value = body as AnyRecord;
  const extra = value.extra_usage && typeof value.extra_usage === 'object' ? value.extra_usage as AnyRecord : null;
  const spend = value.spend && typeof value.spend === 'object' ? value.spend as AnyRecord : null;
  if (!extra && !spend) return null;

  const decimalPlaces = typeof extra?.decimal_places === 'number' ? extra.decimal_places : 2;
  const spendUsed = spend?.used && typeof spend.used === 'object' ? spend.used as AnyRecord : null;
  const spendLimit = spend?.limit && typeof spend.limit === 'object' ? spend.limit as AnyRecord : null;
  const spendBalance = spend?.balance && typeof spend.balance === 'object' ? spend.balance as AnyRecord : null;

  const usedDollars = spendUsed
    ? minorToMajor(spendUsed.amount_minor, typeof spendUsed.exponent === 'number' ? spendUsed.exponent : 2)
    : minorToMajor(extra?.used_credits, decimalPlaces);
  const limitDollars = spendLimit
    ? minorToMajor(spendLimit.amount_minor, typeof spendLimit.exponent === 'number' ? spendLimit.exponent : 2)
    : minorToMajor(extra?.monthly_limit, decimalPlaces);

  let prepaidBalanceDollars = spendBalance
    ? minorToMajor(spendBalance.amount_minor, typeof spendBalance.exponent === 'number' ? spendBalance.exponent : 2)
    : null;
  if (prepaidBalanceDollars === null && prepaidBody && typeof prepaidBody === 'object') {
    const prepaid = prepaidBody as AnyRecord;
    if (typeof prepaid.amount === 'number' && Number.isFinite(prepaid.amount)) {
      prepaidBalanceDollars = minorToMajor(prepaid.amount, 2);
    } else if (typeof prepaid.balance === 'number' && Number.isFinite(prepaid.balance)) {
      prepaidBalanceDollars = minorToMajor(prepaid.balance, 2);
    }
  }

  const currency = (typeof spendUsed?.currency === 'string' && spendUsed.currency)
    || (typeof extra?.currency === 'string' && extra.currency)
    || 'USD';
  const disabledReason = (typeof spend?.disabled_reason === 'string' && spend.disabled_reason)
    || (typeof extra?.disabled_reason === 'string' && extra.disabled_reason)
    || null;

  return {
    isEnabled: extra?.is_enabled === true || spend?.enabled === true,
    canToggle: spend?.can_toggle === true,
    canPurchaseCredits: spend?.can_purchase_credits === true,
    usedDollars,
    limitDollars,
    prepaidBalanceDollars,
    currency,
    disabledReason,
    spendLimitReached: extra?.spend_limit_reached === true,
  };
}

/** Converts the official /api/oauth/usage body (the source of the native /usage screen) into quota windows. */
export function parseClaudeOfficialUsage(body: unknown): { bucket: string; remainingPercent: number; resetsAt: number | null }[] {
  if (!body || typeof body !== 'object') return [];
  const value = body as AnyRecord;
  const windows = new Map<string, { bucket: string; remainingPercent: number; resetsAt: number | null }>();
  for (const [key, bucket] of Object.entries(CLAUDE_WINDOW_LABELS)) {
    const window = value[key];
    if (!window || typeof window !== 'object' || typeof window.utilization !== 'number' || !Number.isFinite(window.utilization) || window.utilization < 0) continue;
    windows.set(bucket, { bucket, remainingPercent: remaining(window.utilization), resetsAt: resetSeconds(window.resets_at) });
  }
  // Model-scoped weekly limits are only listed in `limits`.
  for (const limit of Array.isArray(value.limits) ? value.limits : []) {
    const model = limit?.scope?.model?.display_name;
    if (limit?.group !== 'weekly' || typeof model !== 'string' || !model.trim() || typeof limit.percent !== 'number' || !Number.isFinite(limit.percent) || limit.percent < 0) continue;
    const bucket = `7 天 (${model.trim()} only)`;
    if (!windows.has(bucket)) windows.set(bucket, { bucket, remainingPercent: remaining(limit.percent), resetsAt: resetSeconds(limit.resets_at) });
  }
  return [...windows.values()];
}
const isoOrNull = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;
const stringList = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
/** Normalizes the official status block; malformed grants are dropped instead of guessed. */
export function normalizeClaudeResetStatus(block: unknown) {
  if (!block || typeof block !== 'object') return { eligible: false, ineligibleReason: 'unavailable', atLimit: false, grants: [], nextGrantId: null, availableCount: 0, cooldownUntil: null, weeklyResetsAt: null };
  const value = block as AnyRecord;
  const grants = (Array.isArray(value.grants) ? value.grants : []).flatMap((grant: AnyRecord) => {
    if (!grant || typeof grant !== 'object' || typeof grant.id !== 'string' || !RESET_GRANT_ID.test(grant.id) || !Number.isInteger(grant.resets_left) || grant.resets_left < 0) return [];
    return [{
      id: grant.id,
      label: typeof grant.label === 'string' ? grant.label : '',
      resetsLeft: grant.resets_left as number,
      resetsTotal: Number.isInteger(grant.resets_total) ? grant.resets_total as number : grant.resets_left as number,
      endsAt: isoOrNull(grant.ends_at),
      clears: stringList(grant.clears),
      paused: grant.paused === true,
      usableNow: grant.usable_now === true,
      useRequiresLimit: grant.use_requires_limit !== false,
      type: typeof grant.type === 'string' ? grant.type : null,
      unavailableReason: typeof grant.unavailable_reason === 'string' ? grant.unavailable_reason : null,
    }];
  });
  const nextGrantId = typeof value.next_grant_id === 'string' && grants.some(grant => grant.id === value.next_grant_id) ? value.next_grant_id : null;
  return {
    eligible: value.eligible === true,
    ineligibleReason: typeof value.ineligible_reason === 'string' ? value.ineligible_reason : null,
    atLimit: value.at_limit === true,
    grants,
    nextGrantId,
    availableCount: grants.filter(grant => !grant.paused).reduce((sum, grant) => sum + grant.resetsLeft, 0),
    cooldownUntil: isoOrNull(value.cooldown_until),
    weeklyResetsAt: isoOrNull(value.weekly_resets_at),
  };
}

/** Reads the native CLI /usage screen; also lets the CLI renew an expired OAuth token for this profile. */
function nativeUsage(id: string): Promise<AnyRecord> {
  ensureProfile(id);
  ensureQuotaReady(id);
  return new Promise<AnyRecord>(done => {
    // /usage is a native CLI command, never a model completion or a proxy endpoint.
    let child: IPty;
    try { child = spawnTerminal(nativeBinary(), [], { name: 'xterm-256color', cols: 180, rows: 60, cwd: home(id), env: accountEnv(id) }); }
    catch { done({ status: 'unavailable', windows: [], reason: 'Claude 原生额度命令暂不可用' }); return; }
    let text = '', settled = false, dismissedTheme = false, dismissedSecurity = false, dismissedTrust = false;
    const finish = (value: AnyRecord) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(send);
      clearTimeout(retrySend);
      try { child.kill(); } catch { /* Exited. */ }
      done(value);
    };
    const timer = setTimeout(() => finish({ status: 'unavailable', windows: [], reason: '原生 CLI 暂未返回额度；完成首次登录设置后再刷新' }), 20000);
    const send = setTimeout(() => { if (!settled) child.write('/usage\r'); }, 2500);
    const retrySend = setTimeout(() => { if (!settled) child.write('/usage\r'); }, 7500);
    child.onData(chunk => {
      text = (text + chunk.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')).slice(-32000);
      if (!dismissedTheme && /Choose\s*the\s*text\s*style/i.test(text)) {
        dismissedTheme = true;
        child.write('\r');
      }
      if (!dismissedSecurity && /Press\s*Enter\s*to\s*continue/i.test(text)) {
        dismissedSecurity = true;
        child.write('\r');
      }
      if (!dismissedTrust && /Yes,\s*I\s*trust\s*this\s*folder/i.test(text)) {
        dismissedTrust = true;
        child.write('\x1b[B\r');
      }
      const windows = parseClaudeUsageOutput(text);
      if (windows.length >= 2) finish({ status: 'available', windows, checkedAt: Date.now(), source: 'Claude 原生 /usage' });
    });
    child.onExit(() => { finish({ status: 'unavailable', windows: [], reason: '原生 CLI 未返回可读取的额度' }); });
  });
}

/** Native account profiles share transcripts, while authorization stays isolated per selected account. */
export const claudeAccounts = {
  list() {
    const store = read();
    scheduleIdentityRefreshIfNeeded(store.accounts);
    return { activeId: store.activeId, accounts: store.accounts.map(publicAccount) };
  },
  resolve,
  env: accountEnv,
  /** Daily/manual entitlement check: re-reads the official profile (plan, rate tier, seat) of every signed-in account. */
  async refreshEntitlements() {
    const ids = read().accounts.filter(account => publicAccount(account).authorized).map(account => account.id);
    for (const id of ids) identityRetryAt.delete(id);
    await Promise.allSettled(ids.map(id => refreshIdentity(id)));
    return ids.length;
  },
  select(id: string) { resolve(id); const store = read(); store.activeId = id; write(store); return this.list(); },
  save(input: AnyRecord) {
    const store = read();
    const previous = input.id ? resolve(input.id) : undefined;
    const id = previous?.id || randomUUID();
    const name = String(input.name || '').trim();
    if (!name || name.length > 80) throw fail('请填写 1–80 字的账号名称');
    if (input.credentials && busy.get(id)) throw fail('此账号正在生成回复，请结束后再更新授权');
    ensureProfile(id);
    let updatedCredentials: AnyRecord | null = null;
    if (input.credentials) {
      let value: AnyRecord;
      try { value = typeof input.credentials === 'string' ? JSON.parse(input.credentials) : input.credentials; } catch { throw fail('请提供原生 Claude .credentials.json 文件内容'); }
      if (typeof value?.claudeAiOauth?.accessToken !== 'string' || !value.claudeAiOauth.accessToken) throw fail('没有找到 Claude 官方登录凭据');
      fs.writeFileSync(path.join(home(id), '.credentials.json'), JSON.stringify(value), { mode: 0o600 });
      quotas.delete(id);
      updatedCredentials = value;
    }
    const account: Account = updatedCredentials
      ? { id, name }
      : { ...previous, id, name };
    if (previous) store.accounts = store.accounts.map(item => item.id === id ? account : item); else store.accounts.push(account);
    write(store);
    if (updatedCredentials) {
      const oauth = updatedCredentials.claudeAiOauth as AnyRecord;
      const sub = String(oauth?.subscriptionType || '').trim().toLowerCase();
      if (!sub || !oauth?.rateLimitTier || ((sub === 'team' || sub === 'enterprise') && !oauth?.seatTier)) {
        void refreshIdentity(id);
      }
    }
    return publicAccount(account);
  },
  remove(id: string) {
    resolve(id);
    if (busy.get(id)) throw fail('此账号正在生成回复，请结束后再移除');
    this.cancelLogin(id);
    const store = read(); store.accounts = store.accounts.filter(item => item.id !== id);
    if (store.activeId === id) store.activeId = store.accounts[0]?.id || '';
    write(store); quotas.delete(id); quotaStore.remove('claude:' + id);
    // Profiles remain recoverable on disk; removing an entry never deletes shared conversations.
    return this.list();
  },
  begin(id?: string) {
    const account = resolve(id);
    if (!publicAccount(account).authorized) throw fail('请先在账号管理中登录这个 Claude 账号');
    if (logins.get(account.id)?.status === 'pending') throw fail('此账号正在重新登录，请完成后再发送');
    busy.set(account.id, (busy.get(account.id) || 0) + 1);
    return { account, env: accountEnv(account.id), end: () => busy.set(account.id, Math.max(0, (busy.get(account.id) || 1) - 1)) };
  },
  loginStatus(id: string) {
    const account = resolve(id); const login = logins.get(id);
    return { status: login?.status || (publicAccount(account).authorized ? 'authorized' : 'idle'), url: login?.url, authorized: login ? login.status === 'authorized' : publicAccount(account).authorized };
  },
  startLogin(id: string) {
    resolve(id);
    if (busy.get(id)) throw fail('此账号正在生成回复，请结束后再登录');
    this.cancelLogin(id); ensureProfile(id);
    const child = spawnTerminal(nativeBinary(), ['auth', 'login', '--claudeai'], { name: 'xterm-256color', cols: 2400, rows: 40, cwd: home(id), env: accountEnv(id) });
    const state = { process: child, status: 'pending', url: undefined as string | undefined, timer: setTimeout(() => this.cancelLogin(id), 10 * 60 * 1000) };
    state.timer.unref(); logins.set(id, state);
    let text = '';
    child.onData(chunk => {
      text = (text + chunk.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')).slice(-24000);
      const urls = text.match(/https:\/\/[^\s<>\x00-\x1f]+/g) || [];
      for (const candidate of urls) {
        try { const url = new URL(candidate); if (['claude.ai', 'claude.com', 'console.anthropic.com', 'platform.claude.com'].includes(url.hostname) && /oauth|authorize/.test(url.pathname)) state.url = url.href; } catch { /* Ignore terminal fragments. */ }
      }
    });
    child.onExit(({ exitCode }) => { clearTimeout(state.timer); if (state.status === 'cancelled') return; try { state.status = exitCode === 0 && publicAccount(resolve(id)).authorized ? 'authorized' : 'failed'; void refreshIdentity(id); } catch { state.status = 'cancelled'; } });
    return this.loginStatus(id);
  },
  submitCode(id: string, code: unknown) {
    resolve(id); const login = logins.get(id);
    if (!login || login.status !== 'pending' || typeof code !== 'string' || !code.trim() || code.length > 4096 || /[\r\n\x00-\x1f]/.test(code)) throw fail('授权码无效或登录已结束，请重新授权');
    login.process.write(code.trim() + '\r'); return this.loginStatus(id);
  },
  cancelLogin(id: string) { const login = logins.get(id); if (login) { clearTimeout(login.timer); login.status = 'cancelled'; try { login.process.kill(); } catch { /* Already exited. */ } } return { status: 'cancelled' }; },
  recordQuota(id: string, event: AnyRecord) {
    const info = event.rate_limit_info;
    if (event.type !== 'rate_limit_event' || !info || typeof info !== 'object') return;
    // Runtime events carry 0–1 utilization; prefer every unified window they include.
    const reported: [string, AnyRecord][] = info.unifiedWindows && typeof info.unifiedWindows === 'object'
      ? Object.entries(info.unifiedWindows as AnyRecord).filter((entry): entry is [string, AnyRecord] => Boolean(entry[1]) && typeof entry[1] === 'object')
      : [[String(info.rateLimitType || ''), info]];
    const updates = reported.flatMap(([type, window]) => {
      const bucket = CLAUDE_WINDOW_LABELS[type];
      if (!bucket || typeof window.utilization !== 'number' || !Number.isFinite(window.utilization) || window.utilization < 0 || window.utilization > 1) return [];
      return [{ bucket, remainingPercent: remaining(window.utilization * 100), resetsAt: resetSeconds(window.resetsAt) }];
    });
    if (!updates.length) return;
    const previous = quotas.get(id);
    const kept = (previous?.windows || []).filter((value: AnyRecord) => !updates.some(update => update.bucket === value.bucket));
    // Keep the official snapshot's age so the next poll still refreshes the windows an event did not report.
    // These events carry no balance, so the last known one stays.
    const extraUsage = (previous ?? quotaStore.get('claude:' + id))?.extraUsage;
    const nextSnapshot = { status: 'available', checkedAt: previous?.checkedAt || Date.now(), source: previous?.source || 'Claude 原生运行事件', windows: [...kept, ...updates],
      ...(extraUsage === undefined ? {} : { extraUsage }) };
    quotas.set(id, nextSnapshot);
    quotaStore.save('claude:' + id, 'claude', nextSnapshot);
  },
  async quota(id: string, force = false): Promise<AnyRecord> {
    const account = resolve(id);
    if (!publicAccount(account).authorized) return { status: 'unavailable', windows: [], reason: '请先登录 Claude 账号' };
    const persisted = quotaStore.get('claude:' + account.id);
    const cached = quotas.get(account.id) ?? (persisted?.windows?.length ? persisted : undefined);
    if (!force && cached?.windows?.length && Date.now() - Number(cached.checkedAt || 0) < QUOTA_TTL_MS) return cached;
    if (!force && (quotaRateLimitedUntil.get(account.id) ?? 0) > Date.now()) {
      return cached?.windows?.length
        ? { ...cached, stale: true, reason: 'Claude 官方接口限流，显示上次保存的额度' }
        : { status: 'unavailable', windows: [], checkedAt: Date.now(), reason: 'Claude 官方接口限流，请稍后刷新' };
    }
    if (quotaJobs.has(account.id)) return quotaJobs.get(account.id)!;
    const job = (async (): Promise<AnyRecord> => {
      const official = async () => {
        const usageBody = await resetRequest(account.id, 'https://api.anthropic.com/api/oauth/usage');
        const windows = parseClaudeOfficialUsage(usageBody);
        if (!windows.length) throw new Error('empty usage');
        let prepaidBody: unknown = null;
        const orgUuid = oauthAccountMeta(account.id)?.organizationUuid;
        if (typeof orgUuid === 'string' && /^[0-9a-f-]{36}$/i.test(orgUuid)) {
          prepaidBody = await resetRequest(account.id, `https://api.anthropic.com/api/oauth/organizations/${orgUuid}/prepaid/credits`).catch(() => null);
        }
        const extraUsage = parseClaudeExtraUsage(usageBody, prepaidBody);
        return {
          status: 'available',
          windows,
          extraUsage,
          checkedAt: Date.now(),
          source: 'Claude 官方用量',
        };
      };
      let value: AnyRecord | null = null;
      try {
        value = await official();
        quotaRateLimitedUntil.delete(account.id);
      } catch (error) {
        const errorCode = error instanceof AppError ? error.code : '';
        if (errorCode === 'CLAUDE_RESET_RATE_LIMITED') {
          // A 429 rate limit cannot be cured by spawning an interactive CLI `/usage` PTY (which hangs 20s hitting the same limit).
          quotaRateLimitedUntil.set(account.id, Date.now() + CLAUDE_RATE_LIMIT_BACKOFF_MS);
          value = cached?.windows?.length
            ? { ...cached, stale: true, reason: 'Claude 官方接口限流，显示上次保存的额度' }
            : { status: 'unavailable', windows: [], checkedAt: Date.now(), reason: 'Claude 官方接口限流，请稍后刷新' };
        } else {
          // An expired access token or an unreadable reply: the native CLI renews authorization while it reads /usage.
          const native = await nativeUsage(account.id);
          try { value = await official(); } catch { value = native.windows.length ? native : null; }
          if (!value) value = cached?.windows?.length ? { ...cached, stale: true, reason: native.reason || '暂时无法刷新，显示上次读取的额度' } : native;
        }
      }
      if (value.windows.length && value.status === 'available') {
        quotas.set(account.id, value);
        if (!value.stale) quotaStore.save('claude:' + account.id, 'claude', value);
      }
      return value;
    })().finally(() => quotaJobs.delete(account.id));
    quotaJobs.set(account.id, job); return job;
  },
  /** Used by agent-connections to start a fresh quota window outside any ongoing Claude turn. */
  async startQuotaWindow(id: string, signal: AbortSignal): Promise<void> {
    if (!id || signal.aborted || logins.get(id)?.status === 'pending') throw fail('无法启动 Claude 额度窗口');
    const { accessToken } = resetAuth(id);
    // A disposable profile keeps even global instructions, plugins, and the shared project history
    // out of this one-token prompt. Pass just this account's OAuth token, never its refresh token.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mintcli-claude-quota-'));
    try {
      const env = egressEnvironment('claude', {
        PATH: process.env.PATH, HOME: dir, CLAUDE_CONFIG_DIR: dir, CLAUDE_CODE_OAUTH_TOKEN: accessToken,
        CLAUDE_CODE_SAFE_MODE: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        MAX_THINKING_TOKENS: '0', CLAUDE_CODE_MAX_OUTPUT_TOKENS: '1', CLAUDE_CODE_MAX_RETRIES: '0',
      });
      const args = [
        '-p', '1', '--system-prompt', 'Reply 1.', '--model', 'haiku', '--effort', 'low',
        // The CLI can automatically continue a truncated answer even with --max-turns 1.
        // Its cost guard runs after the first generation, before those continuations.
        '--max-turns', '1', '--max-budget-usd', '0.0000001', '--tools', '',
        '--permission-mode', 'dontAsk', '--setting-sources', '',
        '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence', '--output-format', 'json',
      ];
      const { stdout, code } = await new Promise<{ stdout: string; code: number }>((done, reject) => {
        const child = execFile(nativeBinary(), args, {
          cwd: dir, env, signal, timeout: 30_000, maxBuffer: 65_536,
        }, (error, output) => {
          if (error && error.code !== 1) reject(error);
          else done({ stdout: output, code: error ? 1 : 0 });
        });
        child.stdin?.end();
      });
      const result = JSON.parse(stdout);
      const success = code === 0 && result?.subtype === 'success' && !result.is_error;
      // A budget stop is only evidence of a send if the CLI recorded an actual model response.
      const capped = result?.subtype === 'error_max_budget_usd' && result.num_turns === 1
        && ['end_turn', 'max_tokens'].includes(result.stop_reason)
        && Object.values<AnyRecord>(result.modelUsage ?? {}).some((m: AnyRecord) => m?.outputTokens > 0);
      if (result?.type !== 'result' || !(success || capped)) throw fail('Claude 未完成请求');
      quotas.delete(id);
    } catch {
      // Neither stdout nor CLI errors may leave the account service.
      throw fail('Claude 额度窗口启动失败');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
  /** Attempts to toggle Claude official Extra Usage (overage_spend_limit) when the organization supports OAuth toggling. */
  async setExtraUsageEnabled(id: string, enabled: boolean): Promise<{ nativeUpdated: boolean; reason?: string }> {
    const { account, accessToken, organizationUuid } = resetAuth(id);
    if (typeof organizationUuid !== 'string' || !/^[0-9a-f-]{36}$/i.test(organizationUuid)) {
      return { nativeUpdated: false, reason: '未检测到 Claude 组织信息，仅应用 MintCLI 本地守卫。' };
    }
    const url = `https://api.anthropic.com/api/oauth/organizations/${organizationUuid}/overage_spend_limit`;
    const headers = {
      Authorization: `Bearer ${accessToken}`,
      'anthropic-beta': 'oauth-2025-04-20',
      'Content-Type': 'application/json',
      'User-Agent': await nativeUserAgent(),
    };
    const payload = JSON.stringify({ is_enabled: Boolean(enabled) });
    for (const method of ['PUT', 'POST'] as const) {
      let response: Response;
      try {
        response = await egressFetch('claude')(url, {
          method,
          headers,
          body: payload,
          signal: AbortSignal.timeout(15_000),
        });
      } catch {
        return { nativeUpdated: false, reason: '暂时无法连接 Claude 官方超额设置接口，已生效 MintCLI 本地守卫。' };
      }
      if (response.status === 405 && method === 'PUT') {
        continue;
      }
      if (response.ok) {
        quotas.delete(account.id);
        quotaStore.remove('claude:' + account.id);
        return { nativeUpdated: true };
      }
      const errBody = await response.json().catch(() => null) as AnyRecord | null;
      const errMsg = typeof errBody?.error === 'object' && errBody?.error && typeof (errBody.error as AnyRecord).message === 'string'
        ? String((errBody.error as AnyRecord).message)
        : `HTTP ${response.status}`;
      return {
        nativeUpdated: false,
        reason: `Claude 官方暂不允许直接切换此账号的超额设置（${errMsg}），已同步 MintCLI 本地超额守卫。`,
      };
    }
    return { nativeUpdated: false, reason: 'Claude 官方暂不支持远程切换超额设置，已同步 MintCLI 本地超额守卫。' };
  },
  /** Read-only: lists this account's official limit-reset grants without consuming any. */
  async resetStatus(id: string) {
    const body = await resetRequest(id, 'https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1');
    return { accountId: resolve(id).id, checkedAt: Date.now(), ...normalizeClaudeResetStatus(body.cedar_ember) };
  },
  /** Consumes one official reset; the caller-held request id keeps network retries idempotent. */
  async useReset(id: string, grantId: unknown, requestId: unknown) {
    const { account, organizationUuid } = resetAuth(id);
    if (typeof grantId !== 'string' || !RESET_GRANT_ID.test(grantId) || typeof requestId !== 'string' || !RESET_REQUEST_ID.test(requestId)) throw fail('重置卡请求无效，请重新打开后再试');
    if (typeof organizationUuid !== 'string' || !/^[0-9a-f-]{36}$/i.test(organizationUuid)) throw fail('没有找到 Claude 组织信息，请先点「刷新额度」后再试');
    const body = await resetRequest(id, `https://api.anthropic.com/api/organizations/${organizationUuid}/reset_rate_limits`, {
      method: 'POST',
      body: JSON.stringify({ program: RESET_PROGRAM, grant_id: grantId, request_id: requestId }),
    });
    const result = typeof body.result === 'string' && RESET_RESULTS.includes(body.result) ? body.result : 'unavailable';
    if (result === 'reset') {
      quotas.delete(account.id);
      quotaStore.remove('claude:' + account.id);
    }
    return {
      accountId: account.id,
      result,
      reason: typeof body.reason === 'string' ? body.reason : null,
      resetsLeft: Number.isInteger(body.resets_left) ? body.resets_left as number : null,
      cleared: stringList(body.cleared),
      cooldownUntil: isoOrNull(body.cooldown_until),
    };
  },
};
