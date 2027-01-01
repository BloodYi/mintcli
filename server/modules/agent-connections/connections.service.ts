import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { notifyWorkspaceReminder } from '@/modules/notifications/index.js';
import { connectionService } from '@/modules/codex-connections/index.js';
import { claudeAccounts } from '@/modules/claude-accounts/index.js';
import { antigravityBridge } from '@/modules/antigravity/index.js';
import { antigravityQuotaSnapshot } from './antigravity-quota.service.js';
import { AppError } from '@/shared/index.js';
import { sessionsService } from '@/modules/providers/index.js';
import type { AnyRecord, LLMProvider } from '@/shared/types.js';

import { cliAccounts, type Freshness } from './cli-accounts.service.js';
import { setCursorOnDemandSpend } from './cursor-quota.service.js';
import { createQuotaAutoStart } from './quota-auto-start.service.js';
import { entitlementCheck } from './entitlement-check.service.js';
import {
  assertOverageAllowedForTurn,
  attachOverageBalance,
  getOveragePreference,
  isOverageProvider,
  setOveragePreference,
  type OverageBalanceInfo,
  type OverageProvider,
} from './overage-balance.service.js';
import { accountQuotasDb as quotaStore } from '@/modules/database/index.js';

const QUOTA_FRESH_TTL_MS = 5 * 60_000;
const QUOTA_FAIL_BACKOFF_MS = 60_000;
const selectionFile = () => path.join(process.env.AGENT_CONNECTIONS_ROOT || path.join(os.homedir(), 'unified'), 'selection.json');
function savedSelection(): string { try { return JSON.parse(fs.readFileSync(selectionFile(), 'utf8')).activeId || ''; } catch { return ''; } }
function remember(id: string) { fs.mkdirSync(path.dirname(selectionFile()), { recursive: true, mode: 0o700 }); const temp = selectionFile() + '.tmp'; fs.writeFileSync(temp, JSON.stringify({ activeId: id }), { mode: 0o600 }); fs.renameSync(temp, selectionFile()); }
function parse(id: string) {
  const index = id.indexOf(':');
  let provider = id.slice(0, index);
  const account = id.slice(index + 1);
  if (!['api', 'codex', 'claude', 'antigravity', 'cursor', 'opencode'].includes(provider) || !account || /[\\/\x00-\x1f]/.test(account)) throw new AppError('账号选择无效', { code: 'INVALID_ACCOUNT', statusCode: 400 });
  // Accept old codex:<api-id> bookmarks while resolving the API's actual engine.
  const api = ['api', 'codex'].includes(provider) ? connectionService.list().connections.find(item => item.id === account && item.kind === 'api') : undefined;
  if (provider === 'api' && !api) throw new AppError('API 账号不存在', { code: 'INVALID_ACCOUNT', statusCode: 404 });
  if (api) provider = api.agent === 'chat' ? 'codex' : api.agent;
  if (['cursor', 'opencode'].includes(provider)) cliAccounts.validate(provider, account);
  return { provider, account, api: Boolean(api) };
}
async function nativeJson(response: Response): Promise<AnyRecord> { const body = await response.json() as AnyRecord; if (!response.ok) throw new AppError(body.detail || 'agy 操作失败', { code: 'AGY_ACCOUNT_ERROR', statusCode: response.status }); return body; }
/**
 * Re-reads plan tiers that agy and the CLI status caches do not refresh on their own: Claude's official profile
 * and the Codex plan type (observed from the usage endpoint). Runs in the background; the catalog poll shows results.
 */
function refreshEntitlementsInBackground() {
  void claudeAccounts.refreshEntitlements().catch(() => undefined);
  for (const item of connectionService.list().connections) {
    if (item.kind === 'chatgpt' && item.authorized) {
      void agentConnectionsService.quota('codex:' + item.id, true, undefined, { bypassSavedCache: true }).catch(() => undefined);
    }
  }
  void cliAccounts.list('new').then(({ accounts }) => {
    if (accounts.some(row => row.provider === 'cursor' && row.authorized)) {
      void agentConnectionsService.quota('cursor:default', true, undefined, { bypassSavedCache: true }).catch(() => undefined);
    }
  }).catch(() => undefined);
}
/** With `known` the catalog can lack a login or still show one, so it is only for showing something at once. */
async function catalog(freshness: Freshness = 'current') {
  const force = freshness === 'new';
  // The first catalog load of the day (first sign-in / app open) re-checks every account's entitlements once.
  const daily = entitlementCheck.claimDaily();
  if (force && !daily) entitlementCheck.recordManual();
  if (force || daily) refreshEntitlementsInBackground();
  const codex = connectionService.list(); const claude = claudeAccounts.list();
  const readAgyAccounts = async () => nativeJson(await antigravityBridge.request('GET', force || daily ? '/api/accounts?force=true' : '/api/accounts'));
  const [agy, { accounts: cliRows, isOutdated }] = await Promise.all([readAgyAccounts().catch(() => null), cliAccounts.list(freshness)]);
  const warning = agy ? '' : 'agy 账号暂时无法读取，请稍后刷新';
  for (const row of cliRows) {
    if (row.provider === 'cursor' && !('authExpired' in row && row.authExpired)) {
      quotaAuthExpired.delete(row.id);
    }
  }
  const autoStartStatus = quotaAutoStart.forCatalog();
  const connections = [
    ...cliRows,
    ...codex.connections.map(item => {
      const api = item.kind === 'api';
      const provider = api && item.agent !== 'chat' ? item.agent : 'codex';
      const id = (api ? 'api:' : 'codex:') + item.id;
      if (!api && !item.authExpired && quotaAuthExpired.has(id)) {
        // Re-authorization rewrote auth.json so codex-connections cleared authExpired; drop our stale marker too.
        quotaAuthExpired.delete(id);
        quotaLastErrors.delete(id);
        quotaFailedAt.delete(id);
      }
      return { ...item, id, ...(api ? {} : { quotaAutoStart: autoStartStatus(id, item.email) }), accountId: (api ? 'api:' : '') + item.id, provider,
        current: ['claude', 'antigravity'].includes(provider) ? codex.apiSelections[provider as 'claude' | 'antigravity'] === item.id : item.id === codex.activeId };
    }),
    ...claude.accounts.map(item => ({ ...item, id: 'claude:' + item.id, accountId: item.id,
      quotaAutoStart: autoStartStatus('claude:' + item.id, item.email), current: !codex.apiSelections.claude && item.id === claude.activeId })),
    ...(agy?.accounts || []).map((item: AnyRecord) => ({
      id: 'antigravity:' + item.id,
      quotaAutoStart: autoStartStatus('antigravity:' + item.id, item.email),
      accountId: item.id,
      provider: 'antigravity',
      kind: 'antigravity',
      name: item.name || item.email || 'agy 账号',
      email: item.email,
      subscriptionTier: typeof item.subscription_tier === 'string' && item.subscription_tier ? item.subscription_tier : undefined,
      ...(item.verification_required ? { verification: { required: true, blocked: Boolean(item.verification_blocked), message: typeof item.verification_message === 'string' ? item.verification_message : undefined } } : {}),
      authorized: true,
      current: !codex.apiSelections.antigravity && item.active,
    })),
  ];
  let stored = savedSelection();
  if (stored.startsWith('codex:') && codex.connections.some(item => item.kind === 'api' && item.id === stored.slice(6))) stored = 'api:' + stored.slice(6);
  const fallback = codex.connections.find(item => item.id === codex.activeId);
  const activeId = connections.some(item => item.id === stored) ? stored : (fallback?.kind === 'api' ? 'api:' : 'codex:') + codex.activeId;
  return { connections, activeId, warning, isOutdated, entitlementCheck: entitlementCheck.state() };
}

/** Used by authenticated routes to keep account selection and quotas outside transport handlers. */
const warned = new Map<string, number>();
const quotaLastErrors = new Map<string, string>();
const quotaFailedAt = new Map<string, number>();
const quotaAuthExpired = new Map<string, { reason: string; checkedAt: number }>();
let activeSummaryRefresh: {
  promise: Promise<void>;
  force: boolean;
  done: number;
  total: number;
} | null = null;

async function runWithConcurrency<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  if (!items.length) return;
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const current = items[cursor++];
      await fn(current);
    }
  });
  await Promise.all(workers);
}

function withOverageBalance<T extends AnyRecord>(id: string, provider: string, snapshot: T): T & { overageBalance?: OverageBalanceInfo } {
  const overageBalance = attachOverageBalance(id, provider, snapshot);
  return overageBalance ? { ...snapshot, overageBalance } : snapshot;
}

/** Resolves the active canonical account id (`provider:account`) for a turn when no explicit connectionId was supplied. */
export function resolveCanonicalConnectionIdForTurn(provider: OverageProvider, rawConnectionId?: unknown): string | null {
  if (typeof rawConnectionId === 'string' && rawConnectionId.trim()) {
    const trimmed = rawConnectionId.trim();
    if (trimmed.startsWith('api:')) return trimmed;
    if (trimmed.includes(':')) return trimmed;
    return `${provider}:${trimmed}`;
  }
  if (provider === 'cursor') return 'cursor:default';
  if (provider === 'codex') {
    const codex = connectionService.list();
    const active = codex.connections.find(item => item.id === codex.activeId);
    if (!active) return null;
    return active.kind === 'api' ? `api:${active.id}` : `codex:${active.id}`;
  }
  if (provider === 'claude') {
    const codex = connectionService.list();
    if (codex.apiSelections?.claude) return `api:${codex.apiSelections.claude}`;
    const claude = claudeAccounts.list();
    return claude.activeId ? `claude:${claude.activeId}` : null;
  }
  const saved = savedSelection();
  if (saved.startsWith('antigravity:')) return saved;
  return null;
}

/** Pre-turn guard used by chat WebSocket & Agent API routes to honor the user's "use own balance" OFF switch. */
export function assertAccountOverageAllowed(provider: LLMProvider, rawConnectionId?: unknown): void {
  assertOverageAllowedForTurn(provider, rawConnectionId, resolveCanonicalConnectionIdForTurn);
}

export const agentConnectionsService = {
  catalog,
  async select(id: string, sessionId?: string) {
    const { provider, account, api } = parse(id);
    const selectAccount = async () => {
      if (api || provider === 'codex') connectionService.select(account);
      else if (provider === 'claude') { claudeAccounts.select(account); connectionService.useNativeAgent('claude'); }
      else if (provider === 'antigravity') { await nativeJson(await antigravityBridge.switchAccount({ id: account })); connectionService.useNativeAgent('antigravity'); }
      remember(api ? 'api:' + account : id);
    };
    if (sessionId) await sessionsService.switchSessionProvider(sessionId, provider as LLMProvider, selectAccount);
    else await selectAccount();
    return catalog();
  },
  async setQuotaAutoStart(id: string, enabled: boolean) {
    const { provider, api } = parse(id);
    if (api || !['codex', 'claude', 'antigravity'].includes(provider)) {
      throw new AppError('仅支持 Codex、Claude 和 AGY 官方账号', { code: 'UNSUPPORTED_QUOTA_AUTO_START', statusCode: 400 });
    }
    // An expired login or offline bridge must never prevent turning automation off.
    const email = enabled ? await autoStartLogin(id, AbortSignal.timeout(10_000)) : undefined;
    return quotaAutoStart.configure(id, enabled, email);
  },
  async quota(id: string, force: boolean, userId?: number, options?: { includeCredits?: boolean; bypassSavedCache?: boolean; signal?: AbortSignal }) {
    const { provider, account, api } = parse(id);
    if (provider === 'opencode') return cliAccounts.quota(provider, force);
    if (api) return { ...(await connectionService.quota(account, force)), connectionId: id };

    if (!force && !options?.bypassSavedCache) {
      const expired = quotaAuthExpired.get(id);
      if (expired && Date.now() - expired.checkedAt < QUOTA_FAIL_BACKOFF_MS) {
        return { connectionId: id, status: 'auth_expired', authExpired: true, windows: [], checkedAt: expired.checkedAt, reason: expired.reason };
      }
    }

    const saved = quotaStore.get(id);
    if (!force && !options?.bypassSavedCache && saved && Date.now() - saved.checkedAt < QUOTA_FRESH_TTL_MS) {
      return withOverageBalance(id, provider, { ...saved, connectionId: id, cached: true, stale: false });
    }

    let value: AnyRecord | null = null;
    let fetchErrorReason = '';
    try {
      if (provider === 'codex') value = await connectionService.quota(account, force);
      else if (provider === 'claude') value = await claudeAccounts.quota(account, force);
      else if (provider === 'cursor') value = await cliAccounts.quota('cursor', force);
      else {
        const quota = await nativeJson(await antigravityBridge.quotaForAccount(account, force, { includeCredits: options?.includeCredits, signal: options?.signal }));
        value = antigravityQuotaSnapshot({
          timestamp: quota.timestamp,
          quotas: quota.quotas,
          usage_groups: quota.usage_groups,
          subscription_tier: quota.subscription_tier,
          quota_mode: quota.quota_mode,
          dashboard_url: quota.dashboard_url,
          // Without a balance read the bridge repeats what it last knew, or 0 when it never read one.
          ...(options?.includeCredits === false && !quota.credits_reported ? {} : { credits: quota.credits, credits_reported: quota.credits_reported }),
          credits_ineligible: quota.credits_ineligible,
          use_g1_credits: quota.use_g1_credits,
          credits_billing_url: quota.credits_billing_url,
        });
        if (quota.cached) value.cached = true;
        if (quota.stale) value.stale = true;
      }
    } catch (error) {
      fetchErrorReason = error instanceof Error ? error.message : '暂时无法读取额度';
      if (saved) {
        quotaLastErrors.set(id, fetchErrorReason);
        quotaFailedAt.set(id, Date.now());
        return withOverageBalance(id, provider, { ...saved, connectionId: id, cached: true, stale: true, reason: `${fetchErrorReason}（显示上次保存的额度）` });
      }
      throw error;
    }

    if (value?.status === 'auth_expired' || value?.authExpired) {
      const reason = typeof value.reason === 'string' && value.reason ? value.reason : '授权已失效，请重新登录';
      const checkedAt = typeof value.checkedAt === 'number' && Number.isFinite(value.checkedAt) ? value.checkedAt : Date.now();
      quotaStore.remove(id);
      quotaAuthExpired.set(id, { reason, checkedAt });
      quotaLastErrors.set(id, reason);
      quotaFailedAt.set(id, Date.now());
      return withOverageBalance(id, provider, { ...value, connectionId: id, status: 'auth_expired', authExpired: true, windows: [], checkedAt, reason });
    }

    const hasValidWindows = (value?.status === 'available' && Array.isArray(value.windows) && value.windows.length > 0)
      || value?.status === 'managed';
    if (hasValidWindows) {
      if (!value.stale) {
        quotaStore.save(id, provider, value);
        quotaAuthExpired.delete(id);
        quotaLastErrors.delete(id);
        quotaFailedAt.delete(id);
      }
    } else if (saved) {
      const reason = typeof value?.reason === 'string' && value.reason ? value.reason : '暂时无法刷新，显示上次保存的额度';
      quotaLastErrors.set(id, reason);
      quotaFailedAt.set(id, Date.now());
      return withOverageBalance(id, provider, { ...saved, connectionId: id, cached: true, stale: true, reason });
    } else if (typeof value?.reason === 'string' && value.reason) {
      quotaLastErrors.set(id, value.reason);
      quotaFailedAt.set(id, Date.now());
    }

    if (userId && Array.isArray(value?.windows)) {
      const remaining = Math.min(...value.windows.map(w => typeof w.remainingPercent === 'number' ? w.remainingPercent : Infinity));
      const key = userId + ':' + id;
      if (remaining > 15 && Number.isFinite(remaining)) warned.delete(key);
      if (remaining <= 15 && Date.now() - (warned.get(key) ?? 0) >= 6 * 3600000) {
        try {
          notifyWorkspaceReminder(userId, provider, null, '账号最低剩余额度 ' + remaining + '%，请查看任务中心', 'quota:' + id);
          warned.set(key, Date.now());
        } catch { /* Quota reads must work even when a channel fails. */ }
      }
    }
    return withOverageBalance(id, provider, { ...value, connectionId: id });
  },
  async quotasSummary(refresh = false, userId?: number) {
    const cat = await catalog();
    const saved = quotaStore.getAll();
    const now = Date.now();
    const eligible = cat.connections.filter(
      item => item.authorized && !item.verification?.blocked && ['chatgpt', 'claude', 'antigravity', 'cursor'].includes(item.kind),
    );

    const targets = refresh
      ? eligible
      : eligible.filter(item => {
          const entry = saved.get(item.id);
          const stale = !entry || (now - entry.checkedAt >= QUOTA_FRESH_TTL_MS);
          if (!stale) return false;
          const lastFail = quotaFailedAt.get(item.id) ?? 0;
          return now - lastFail >= QUOTA_FAIL_BACKOFF_MS;
        });

    const shouldStartRefresh = targets.length > 0 && (!activeSummaryRefresh || (refresh && !activeSummaryRefresh.force));
    if (shouldStartRefresh) {
      if (refresh) {
        for (const item of targets) {
          quotaLastErrors.delete(item.id);
          quotaFailedAt.delete(item.id);
        }
      }
      const state = {
        promise: Promise.resolve(),
        force: refresh,
        done: 0,
        total: targets.length,
      };
      const byProvider = {
        antigravity: targets.filter(item => item.kind === 'antigravity'),
        chatgpt: targets.filter(item => item.kind === 'chatgpt'),
        claude: targets.filter(item => item.kind === 'claude'),
        cursor: targets.filter(item => item.kind === 'cursor'),
      };
      const refreshOne = async (item: (typeof targets)[number]) => {
        try {
          await agentConnectionsService.quota(item.id, refresh, userId, {
            includeCredits: false,
            bypassSavedCache: true,
          });
        } catch (error) {
          quotaLastErrors.set(item.id, error instanceof Error ? error.message : '读取失败');
          quotaFailedAt.set(item.id, Date.now());
        } finally {
          state.done += 1;
        }
      };
      state.promise = Promise.all([
        runWithConcurrency(byProvider.antigravity, 3, refreshOne),
        runWithConcurrency(byProvider.chatgpt, 2, refreshOne),
        runWithConcurrency(byProvider.claude, 2, refreshOne),
        runWithConcurrency(byProvider.cursor, 1, refreshOne),
      ]).then(() => undefined).finally(() => {
        if (activeSummaryRefresh === state) activeSummaryRefresh = null;
      });
      activeSummaryRefresh = state;
    }

    const quotas: Record<string, AnyRecord> = {};
    for (const item of cat.connections) {
      const expired = quotaAuthExpired.get(item.id);
      const entry = saved.get(item.id);
      const lastError = quotaLastErrors.get(item.id);
      if (expired) {
        quotas[item.id] = {
          connectionId: item.id,
          status: 'auth_expired',
          authExpired: true,
          windows: [],
          checkedAt: expired.checkedAt,
          reason: expired.reason,
        };
      } else if (entry) {
        quotas[item.id] = withOverageBalance(item.id, item.provider, {
          ...entry,
          connectionId: item.id,
          cached: true,
          stale: (now - entry.checkedAt >= QUOTA_FRESH_TTL_MS) || Boolean(lastError),
          ...(lastError ? { reason: lastError } : {}),
        });
      } else if (lastError) {
        quotas[item.id] = {
          connectionId: item.id,
          status: 'unavailable',
          windows: [],
          checkedAt: quotaFailedAt.get(item.id) || now,
          reason: lastError,
        };
      } else if (item.kind === 'api') {
        quotas[item.id] = {
          connectionId: item.id,
          status: 'unavailable',
          windows: [],
          reason: '第三方 API 暂不提供余额接口',
        };
      } else if (item.kind === 'opencode') {
        quotas[item.id] = {
          connectionId: item.id,
          status: 'unavailable',
          windows: [],
          reason: '当前 CLI 未提供可读取的剩余额度',
        };
      } else if (!item.authorized) {
        quotas[item.id] = {
          connectionId: item.id,
          status: 'unavailable',
          windows: [],
          reason: '账号尚未授权',
        };
      } else if (item.verification?.blocked) {
        quotas[item.id] = {
          connectionId: item.id,
          status: 'unavailable',
          windows: [],
          reason: item.verification.message || '账号需要验证后才能读取额度',
        };
      }
    }

    return {
      connections: cat.connections,
      quotas,
      warning: cat.warning || '',
      refreshing: Boolean(activeSummaryRefresh),
      progress: activeSummaryRefresh
        ? { done: activeSummaryRefresh.done, total: activeSummaryRefresh.total }
        : { done: eligible.length, total: eligible.length },
      checkedAt: now,
    };
  },
  /** Unified balance/credits overview across all 4 CLI providers (agy, codex, claude, cursor). */
  async overageBalances(refresh = false) {
    const cat = await catalog(refresh ? 'new' : 'current');
    const saved = quotaStore.getAll();
    const eligible = cat.connections.filter(
      item => item.kind !== 'api' && isOverageProvider(item.provider) && ['chatgpt', 'claude', 'antigravity', 'cursor'].includes(item.kind),
    );
    const items = await Promise.all(eligible.map(async (item) => {
      let snapshot: AnyRecord | null = saved.get(item.id) ?? null;
      if (item.authorized && !item.verification?.blocked && (refresh || !snapshot)) {
        try {
          snapshot = await agentConnectionsService.quota(item.id, refresh, undefined, {
            includeCredits: true,
            bypassSavedCache: refresh,
          });
        } catch {
          // Keep cached snapshot if live read fails.
        }
      } else if (item.provider === 'antigravity' && item.authorized && !item.verification?.blocked && snapshot && snapshot.useG1Credits === undefined) {
        try {
          const creditsRes = await nativeJson(await antigravityBridge.getAccountCredits(item.accountId));
          snapshot = {
            ...snapshot,
            credits: creditsRes.credits,
            creditsReported: creditsRes.credits_reported,
            creditsIneligible: Boolean(creditsRes.managed),
            useG1Credits: Boolean(creditsRes.use_g1_credits),
            creditsBillingUrl: creditsRes.billing_url,
          };
        } catch {
          // Non-fatal fallback.
        }
      }
      const overageBalance = attachOverageBalance(item.id, item.provider, snapshot)!;
      return {
        id: item.id,
        accountId: item.accountId,
        provider: item.provider as OverageProvider,
        kind: item.kind,
        name: item.name,
        email: item.email,
        subscriptionTier: item.subscriptionTier,
        authorized: item.authorized,
        current: Boolean(item.current),
        blocked: Boolean(item.verification?.blocked),
        overageBalance,
      };
    }));
    return {
      providers: ['antigravity', 'codex', 'claude', 'cursor'] as OverageProvider[],
      accounts: items,
      warning: cat.warning || '',
      checkedAt: Date.now(),
    };
  },
  async getOverageBalance(id: string, force = false): Promise<OverageBalanceInfo> {
    const { provider, api } = parse(id);
    if (api || !isOverageProvider(provider)) {
      throw new AppError('当前账号类型不支持原生余额/超额开关（仅支持 agy / Codex / Claude / Cursor 原生账号）', { code: 'UNSUPPORTED_OVERAGE_ACCOUNT', statusCode: 400 });
    }
    const snapshot = await agentConnectionsService.quota(id, force, undefined, {
      includeCredits: true,
      bypassSavedCache: force,
    }).catch(() => quotaStore.get(id) ?? null);
    return attachOverageBalance(id, provider, snapshot)!;
  },
  async setOverageBalance(
    id: string,
    input: { enabled: boolean; hardLimitDollars?: number },
  ): Promise<{ ok: true; overageBalance: OverageBalanceInfo; nativeUpdated: boolean; message: string }> {
    const { provider, account, api } = parse(id);
    if (api || !isOverageProvider(provider)) {
      throw new AppError('当前账号类型不支持原生余额/超额开关（仅支持 agy / Codex / Claude / Cursor 原生账号）', { code: 'UNSUPPORTED_OVERAGE_ACCOUNT', statusCode: 400 });
    }
    const enabled = Boolean(input.enabled);
    let nativeUpdated = false;
    let message = enabled ? '已开启使用账号余额跑任务' : '已关闭使用账号余额跑任务';

    if (provider === 'antigravity') {
      const result = await nativeJson(await antigravityBridge.setAccountCredits(account, enabled));
      setOveragePreference(id, { guardEnabled: enabled });
      quotaStore.remove(id);
      nativeUpdated = !result.managed;
      if (result.managed) {
        message = typeof result.note === 'string' && result.note
          ? `${result.note}（已同步 MintCLI 本地开关）`
          : '已更新 MintCLI 本地超额守卫（Workspace 账号积分由管理员托管）';
      } else {
        message = enabled ? '已开启 agy AI Credits 超额使用（已写入账号配置）' : '已关闭 agy AI Credits 超额使用（已写入账号配置）';
      }
      const fresh = await agentConnectionsService.quota(id, true, undefined, { includeCredits: true, bypassSavedCache: true })
        .catch(() => ({
          useG1Credits: Boolean(result.use_g1_credits),
          creditsIneligible: Boolean(result.managed),
          creditsBillingUrl: result.billing_url,
          checkedAt: Date.now(),
        }));
      return {
        ok: true,
        overageBalance: attachOverageBalance(id, provider, fresh)!,
        nativeUpdated,
        message,
      };
    }

    if (provider === 'cursor') {
      const prevPref = getOveragePreference(id);
      const result = await setCursorOnDemandSpend(enabled, {
        hardLimitDollars: input.hardLimitDollars,
        previousHardLimit: prevPref?.lastCursorHardLimit,
      });
      setOveragePreference(id, {
        guardEnabled: enabled,
        ...(!enabled && typeof result.previousHardLimit === 'number' && result.previousHardLimit > 0
          ? { lastCursorHardLimit: result.previousHardLimit }
          : {}),
      });
      cliAccounts.invalidateCursorBilling();
      quotaStore.remove(id);
      nativeUpdated = result.ok;
      if (result.ok) {
        message = enabled
          ? (result.appliedHardLimit >= 2_000_000_000
            ? '已开启 Cursor 按需消费（无上限）'
            : `已开启 Cursor 按需消费（月限额 $${result.appliedHardLimit}）`)
          : '已关闭 Cursor 官方按需消费（并记住原限额）';
      } else {
        message = result.reason || '已更新 MintCLI 本地超额守卫，Cursor 官方接口同步未成功';
      }
      const fresh = await agentConnectionsService.quota(id, true, undefined, { bypassSavedCache: true })
        .catch(() => quotaStore.get(id) ?? null);
      return {
        ok: true,
        overageBalance: attachOverageBalance(id, provider, fresh)!,
        nativeUpdated,
        message,
      };
    }

    if (provider === 'claude') {
      setOveragePreference(id, { guardEnabled: enabled });
      const result = await claudeAccounts.setExtraUsageEnabled(account, enabled);
      nativeUpdated = result.nativeUpdated;
      if (result.nativeUpdated) {
        message = enabled ? '已开启 Claude 官方 Extra Usage（Usage Credits）' : '已关闭 Claude 官方 Extra Usage（Usage Credits）';
      } else if (result.reason) {
        message = result.reason;
      }
      const fresh = await agentConnectionsService.quota(id, result.nativeUpdated, undefined, { bypassSavedCache: result.nativeUpdated })
        .catch(() => quotaStore.get(id) ?? null);
      return {
        ok: true,
        overageBalance: attachOverageBalance(id, provider, fresh)!,
        nativeUpdated,
        message,
      };
    }

    // Codex: OpenAI has no remote ON/OFF switch for normal CLI credits; enforce via MintCLI pre-turn guard.
    setOveragePreference(id, { guardEnabled: enabled });
    message = enabled
      ? '已开启 Codex 余额/Credits 放行（基础配额耗尽后将允许消耗官方 Credits）'
      : '已关闭 Codex 余额/Credits 放行（基础配额用尽时 MintCLI 将自动拦截任务以保护 Credits）';
    const existing = quotaStore.get(id) ?? null;
    return {
      ok: true,
      overageBalance: attachOverageBalance(id, provider, existing)!,
      nativeUpdated: false,
      message,
    };
  },
};

// Validate only the selected account. A background check must not trigger the catalog's
// daily entitlement refresh for unrelated providers.
async function autoStartLogin(id: string, signal: AbortSignal): Promise<string> {
  const { provider, account, api } = parse(id);
  if (!api && provider === 'codex') {
    const row = connectionService.list().connections.find(item => item.id === account && item.kind === 'chatgpt');
    if (row?.authorized && !row.authExpired) return row.email || '';
  } else if (!api && provider === 'claude') {
    const row = claudeAccounts.list().accounts.find(item => item.id === account);
    if (row?.authorized) return row.email || '';
  } else if (!api && provider === 'antigravity') {
    const response = await antigravityBridge.request('GET', '/api/accounts', undefined,
      AbortSignal.any([signal, AbortSignal.timeout(10_000)]));
    const { accounts } = await nativeJson(response);
    const row = accounts?.find((item: AnyRecord) => item.id === account);
    if (row && !row.verification_blocked) return row.email || '';
  }
  throw new AppError('请先登录并验证该账号', { code: 'QUOTA_AUTO_START_UNAUTHORIZED', statusCode: 400 });
}

/** The server entrypoint starts and stops the background five-hour quota checks. */
export const quotaAutoStart = createQuotaAutoStart((id, signal) =>
  agentConnectionsService.quota(id, true, undefined, {
    includeCredits: false, bypassSavedCache: true, signal: AbortSignal.any([signal, AbortSignal.timeout(45_000)]),
  }), autoStartLogin);
