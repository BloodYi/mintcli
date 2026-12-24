import { providerAuthService } from '@/modules/providers/index.js';
import type { ProviderAuthStatus } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

import { readCursorOfficialBilling, type CursorBillingSnapshot, type CursorQuotaWindow } from './cursor-quota.service.js';

type CliProvider = 'cursor' | 'opencode';
type CliQuotaSnapshot = {
  connectionId: string;
  status: string;
  authExpired?: boolean;
  planType?: string;
  subscriptionTier?: string;
  windows: CursorQuotaWindow[];
  checkedAt: number;
  source: string;
  reason?: string;
  dashboardUrl: string;
};
const labels: Record<CliProvider, string> = { cursor: 'Cursor', opencode: 'OpenCode' };
const dashboards: Record<CliProvider, string> = { cursor: 'https://cursor.com/dashboard?tab=usage', opencode: 'https://opencode.ai/console' };
const CURSOR_BILLING_TTL_MS = 5 * 60_000;

/** Used by Connections and focused tests to inspect CLI-owned accounts without copying credentials. */
export function createCliAccountService(
  readStatus: (provider: CliProvider) => Promise<ProviderAuthStatus> = providerAuthService.getProviderAuthStatus,
  readCursorBilling?: () => Promise<CursorBillingSnapshot | null>,
) {
  const fetchCursorBilling = readCursorBilling
    ?? (readStatus === providerAuthService.getProviderAuthStatus ? () => readCursorOfficialBilling() : async () => null);
  const cache = new Map<CliProvider, { checkedAt: number; status: ProviderAuthStatus }>();
  const pending = new Map<CliProvider, Promise<ProviderAuthStatus>>();
  let cursorBillingCache: { checkedAt: number; snapshot: CursorBillingSnapshot } | null = null;
  let cursorBillingPending: Promise<CursorBillingSnapshot | null> | null = null;

  const status = async (provider: CliProvider, force = false): Promise<ProviderAuthStatus> => {
    const previous = cache.get(provider);
    if (!force && previous && Date.now() - previous.checkedAt < 30_000) return previous.status;
    const current = pending.get(provider);
    if (current) return current;
    const job = readStatus(provider).then(value => { cache.set(provider, { checkedAt: Date.now(), status: value }); return value; }).finally(() => pending.delete(provider));
    pending.set(provider, job);
    return job;
  };

  const cursorBilling = async (force = false): Promise<CursorBillingSnapshot | null> => {
    if (!force && cursorBillingCache && Date.now() - cursorBillingCache.checkedAt < CURSOR_BILLING_TTL_MS) {
      return cursorBillingCache.snapshot;
    }
    if (cursorBillingPending) return cursorBillingPending;
    const job = fetchCursorBilling()
      .then(value => {
        if (value) cursorBillingCache = { checkedAt: Date.now(), snapshot: value };
        return value;
      })
      .catch(() => null)
      .finally(() => { cursorBillingPending = null; });
    cursorBillingPending = job;
    return job;
  };

  return {
    /** Only signed-in CLIs are listed; signing in happens from the manager's account type picker, not a placeholder row. */
    async list(force = false) {
      const rows = await Promise.all((['cursor', 'opencode'] as const).map(async provider => {
        const auth = await status(provider, force).catch(() => ({ installed: false, authenticated: false, email: null }));
        if (provider === 'cursor' && !auth.authenticated) {
          cursorBillingCache = null;
        }
        const billing = provider === 'cursor' && auth.authenticated ? await cursorBilling(force) : null;
        const subscriptionTier = billing?.subscriptionTier || billing?.planType || undefined;
        return {
          id: `${provider}:default`,
          accountId: 'default',
          provider,
          kind: provider,
          name: labels[provider],
          authorized: auth.authenticated,
          installed: auth.installed,
          email: auth.email || undefined,
          ...(subscriptionTier ? { subscriptionTier } : {}),
          ...(billing?.authExpired ? { authExpired: true } : {}),
          current: true,
        };
      }));
      return rows.filter(row => row.authorized);
    },
    async quota(provider: CliProvider, force: boolean): Promise<CliQuotaSnapshot> {
      const auth = await status(provider, force);
      if (!auth.installed || !auth.authenticated) {
        if (provider === 'cursor') cursorBillingCache = null;
        return {
          connectionId: `${provider}:default`, status: 'unavailable', windows: [], checkedAt: Date.now(), source: 'native-cli',
          reason: !auth.installed ? `${labels[provider]} CLI 尚未安装` : '请先在账号管理中完成官方登录',
          dashboardUrl: dashboards[provider],
        };
      }
      if (provider === 'cursor') {
        const billing = await cursorBilling(force);
        if (billing) {
          return { connectionId: 'cursor:default', ...billing };
        }
      }
      return {
        connectionId: `${provider}:default`, status: 'unavailable', windows: [], checkedAt: Date.now(), source: 'native-cli',
        reason: '当前登录未提供可读取的剩余额度，请在官方控制台查看。',
        dashboardUrl: dashboards[provider],
      };
    },
    validate(provider: string, account: string): void {
      if (!['cursor', 'opencode'].includes(provider) || account !== 'default') throw new AppError('账号选择无效', { code: 'INVALID_ACCOUNT', statusCode: 400 });
    },
  };
}

/** Used by Connections to reuse native CLI status checks across catalog and quota requests. */
export const cliAccounts = createCliAccountService();
