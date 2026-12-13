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

import { cliAccounts } from './cli-accounts.service.js';
import { entitlementCheck } from './entitlement-check.service.js';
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
    if (item.kind === 'chatgpt' && item.authorized) void connectionService.quota(item.id).catch(() => undefined);
  }
}
async function catalog(force = false) {
  // The first catalog load of the day (first sign-in / app open) re-checks every account's entitlements once.
  const daily = entitlementCheck.claimDaily();
  if (force && !daily) entitlementCheck.recordManual();
  if (force || daily) refreshEntitlementsInBackground();
  force = force || daily;
  const codex = connectionService.list(); const claude = claudeAccounts.list();
  let agy: AnyRecord = { accounts: [] }, warning = '';
  try { agy = await nativeJson(await antigravityBridge.request('GET', force ? '/api/accounts?force=true' : '/api/accounts')); } catch { warning = 'agy 账号暂时无法读取，请稍后刷新'; }
  const connections = [
    ...await cliAccounts.list(force),
    ...codex.connections.map(item => {
      const api = item.kind === 'api';
      const provider = api && item.agent !== 'chat' ? item.agent : 'codex';
      return { ...item, id: (api ? 'api:' : 'codex:') + item.id, accountId: (api ? 'api:' : '') + item.id, provider,
        current: ['claude', 'antigravity'].includes(provider) ? codex.apiSelections[provider as 'claude' | 'antigravity'] === item.id : item.id === codex.activeId };
    }),
    ...claude.accounts.map(item => ({ ...item, id: 'claude:' + item.id, accountId: item.id, current: !codex.apiSelections.claude && item.id === claude.activeId })),
    ...(agy.accounts || []).map((item: AnyRecord) => ({
      id: 'antigravity:' + item.id,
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
  return { connections, activeId, warning, entitlementCheck: entitlementCheck.state() };
}

/** Used by authenticated routes to keep account selection and quotas outside transport handlers. */
const warned = new Map<string, number>();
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
  async quota(id: string, force: boolean, userId?: number) {
    const { provider, account, api } = parse(id);
    if (provider === 'cursor' || provider === 'opencode') return cliAccounts.quota(provider, force);
    let value: AnyRecord;
    if (api || provider === 'codex') value = await connectionService.quota(account);
    else if (provider === 'claude') value = await claudeAccounts.quota(account, force);
    else {
      const quota = await nativeJson(await antigravityBridge.quotaForAccount(account, force));
      value = antigravityQuotaSnapshot({ timestamp: quota.timestamp, quotas: quota.quotas });
    }
    if (userId && Array.isArray(value.windows)) {
      const remaining = Math.min(...value.windows.map(w => typeof w.remainingPercent === 'number' ? w.remainingPercent : Infinity));
      const key = userId + ':' + id;
      if (remaining > 15 && Number.isFinite(remaining)) warned.delete(key);
      if (remaining <= 15 && Date.now() - (warned.get(key) ?? 0) >= 6 * 3600000) {
        try {
          notifyWorkspaceReminder(userId, provider, null, '账号最低剩余额度 ' + remaining + '%，请查看任务中心', 'quota:' + id);
          warned.set(key,Date.now());
        } catch { /* Quota reads must work even when a channel fails. */ }
      }
    }
    return { ...value, connectionId: id };
  },
};
