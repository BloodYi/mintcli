import { providerAuthService } from '@/modules/providers/index.js';
import type { ProviderAuthStatus } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

import {
  readCursorLoginKey,
  readCursorOfficialBilling,
  type CursorBillingSnapshot,
  type CursorOnDemandSnapshot,
  type CursorQuotaWindow,
} from './cursor-quota.service.js';

type CliProvider = 'cursor' | 'opencode';
/**
 * How recent an answer must be: one that is not too old, whatever was last known, or a new one. The second is
 * only for showing something at once. Used by the account catalog and its route.
 */
export type Freshness = 'current' | 'known' | 'new';
type CliQuotaSnapshot = {
  connectionId: string;
  status: string;
  authExpired?: boolean;
  planType?: string;
  subscriptionTier?: string;
  windows: CursorQuotaWindow[];
  onDemand?: CursorOnDemandSnapshot;
  checkedAt: number;
  source: string;
  reason?: string;
  dashboardUrl: string;
};
const labels: Record<CliProvider, string> = { cursor: 'Cursor', opencode: 'OpenCode' };
const dashboards: Record<CliProvider, string> = { cursor: 'https://cursor.com/dashboard?tab=usage', opencode: 'https://opencode.ai/console' };
/** Reading a login starts the CLI, which takes a second or two. */
const STATUS_MAX_AGE_MS = 30_000;
const CURSOR_BILLING_MAX_AGE_MS = 5 * 60_000;

/**
 * Remembers the answer of a slow check. A caller that decides something with it gets a current one, which it
 * may have to wait for; a caller that only shows it can have the last one at once, marked when that is old.
 * Checks that overlap are shared, and one that fails leaves the last answer in place.
 */
function rememberCheck<T>(ask: () => Promise<T>, maxAgeMs: number) {
  let known: { checkedAt: number; value: T } | null = null;
  let running: { forced: boolean; answer: Promise<T> } | null = null;
  // Counts the changes that the last answer, and one still on its way, may have missed.
  let changes = 0;

  const start = (forced: boolean) => {
    const answer: Promise<T> = ask().then(value => {
      if (running?.answer === answer) known = { checkedAt: Date.now(), value };
      return value;
    }).finally(() => { if (running?.answer === answer) running = null; });
    running = { forced, answer };
    return running;
  };

  return {
    async read(freshness: Freshness): Promise<{ value: T; isOld: boolean }> {
      if (freshness === 'new' && !running?.forced) {
        // Whoever forces a check knows of a change, so from here on nobody gets an earlier answer as a current one.
        changes += 1;
        if (known) known = { ...known, checkedAt: -Infinity };
        start(true);
      }
      for (;;) {
        const isOld = !known || Date.now() - known.checkedAt >= maxAgeMs;
        if (known && !isOld) return { value: known.value, isOld };
        const { answer } = running ?? start(false);
        if (known && freshness === 'known') {
          void answer.catch(() => undefined);
          return { value: known.value, isOld };
        }
        const changesBefore = changes;
        const result = await answer.then(value => ({ value }), (error: unknown) => ({ error }));
        // An answer that was overtaken while it was awaited is about the state before the change.
        if (changes !== changesBefore) continue;
        if ('error' in result) throw result.error;
        return { value: result.value, isOld: false };
      }
    },
    /** For when the login has changed: neither the last answer nor one still on its way is about the new one. */
    forget: () => { changes += 1; known = null; running = null; },
  };
}

/** Used by Connections and focused tests to inspect CLI-owned accounts without copying credentials. */
export function createCliAccountService(
  readStatus?: (provider: CliProvider) => Promise<ProviderAuthStatus>,
  readCursorBilling?: () => Promise<CursorBillingSnapshot | null>,
  readCursorLogin?: () => string | null,
) {
  const effectiveReadStatus = readStatus ?? ((provider: CliProvider) => providerAuthService.getProviderAuthStatus(provider));
  const readsRealLogins = readStatus === undefined || readStatus === providerAuthService.getProviderAuthStatus;
  const fetchCursorBilling = readCursorBilling ?? (readsRealLogins ? () => readCursorOfficialBilling() : async () => null);
  const cursorLoginKey = readCursorLogin ?? (readsRealLogins ? () => readCursorLoginKey() : () => null);
  const statuses = {
    cursor: rememberCheck(() => effectiveReadStatus('cursor'), STATUS_MAX_AGE_MS),
    opencode: rememberCheck(() => effectiveReadStatus('opencode'), STATUS_MAX_AGE_MS),
  };
  const cursorBilling = rememberCheck(async () => {
    const snapshot = await fetchCursorBilling();
    if (!snapshot) throw new Error('Cursor billing is not available');
    return snapshot;
  }, CURSOR_BILLING_MAX_AGE_MS);
  /** The login that the remembered status and billing are about: the CLI's own key for it, and its address. */
  const cursorLogin: { key: string | null; email: string | null; changes: number } = { key: null, email: null, changes: 0 };
  /** The plan last read for an address. A billing read that fails names none, and the label would come and go. */
  let knownCursorPlan: { email: string; tier: string } | null = null;
  const cursorLoginChanged = () => {
    cursorLogin.changes += 1;
    statuses.cursor.forget();
    cursorBilling.forget();
  };

  /**
   * The status of the Cursor CLI and the billing of that very login. The two are read one after the other, and
   * somebody can sign in as someone else before, between and after: here, or in a terminal without us being told.
   */
  const readCursor = async (freshness: Freshness) => {
    // Everything from before a change is forgotten with it, so a current answer is a new one from then on.
    for (let wanted = freshness; ; wanted = 'current') {
      const key = cursorLoginKey();
      if (key !== cursorLogin.key) {
        cursorLogin.key = key;
        cursorLoginChanged();
      }
      const { changes } = cursorLogin;
      const status = await statuses.cursor.read(wanted);
      const { authenticated, email } = status.value;
      if (email !== cursorLogin.email) {
        cursorLogin.email = email;
        cursorBilling.forget();
      }
      if (!authenticated) {
        cursorBilling.forget();
        knownCursorPlan = null;
      }
      const billing = authenticated ? await cursorBilling.read(wanted).catch(() => null) : null;
      if (changes !== cursorLogin.changes || key !== cursorLoginKey()) continue;
      return { status, billing };
    }
  };

  return {
    /**
     * Only signed-in CLIs are listed; signing in happens from the manager's account type picker, not a placeholder row.
     * An outdated list shows what was last known, while the CLIs are being asked again.
     */
    async list(freshness: Freshness = 'current') {
      let isOutdated = false;
      const rows = await Promise.all((['cursor', 'opencode'] as const).map(async provider => {
        const { status, billing: plan } = await (provider === 'cursor'
          ? readCursor(freshness)
          : statuses[provider].read(freshness).then(answer => ({ status: answer, billing: null }))
        ).catch(() => ({ status: { value: { installed: false, authenticated: false, email: null }, isOld: false }, billing: null }));
        const auth = status.value;
        if (status.isOld || plan?.isOld) isOutdated = true;
        const billing = plan?.value;
        let subscriptionTier = billing?.subscriptionTier || billing?.planType;
        // Without an address nobody can tell whether a plan from earlier is still the plan of this login.
        if (provider === 'cursor' && auth.email && !billing?.authExpired) {
          if (subscriptionTier) knownCursorPlan = { email: auth.email, tier: subscriptionTier };
          else if (knownCursorPlan?.email === auth.email) subscriptionTier = knownCursorPlan.tier;
        }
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
      return { accounts: rows.filter(row => row.authorized), isOutdated };
    },
    async quota(provider: CliProvider, force: boolean): Promise<CliQuotaSnapshot> {
      const freshness = force ? 'new' : 'current';
      const { status: { value: auth }, billing } = provider === 'cursor'
        ? await readCursor(freshness)
        : { status: await statuses[provider].read(freshness), billing: null };
      if (!auth.installed || !auth.authenticated) {
        return {
          connectionId: `${provider}:default`, status: 'unavailable', windows: [], checkedAt: Date.now(), source: 'native-cli',
          reason: !auth.installed ? `${labels[provider]} CLI 尚未安装` : '请先在账号管理中完成官方登录',
          dashboardUrl: dashboards[provider],
        };
      }
      if (billing) return { connectionId: 'cursor:default', ...billing.value };
      return {
        connectionId: `${provider}:default`, status: 'unavailable', windows: [], checkedAt: Date.now(), source: 'native-cli',
        reason: '当前登录未提供可读取的剩余额度，请在官方控制台查看。',
        dashboardUrl: dashboards[provider],
      };
    },
    /** Used when a sign-in has finished, so that the list does not show the login from before it. */
    loginChanged(provider: CliProvider): void {
      if (provider === 'cursor') cursorLoginChanged();
      else statuses[provider].forget();
    },
    /** Clears cached Cursor billing without forgetting the CLI login check (e.g. after toggling On-Demand Spend). */
    invalidateCursorBilling(): void {
      cursorBilling.forget();
    },
    validate(provider: string, account: string): void {
      if (!['cursor', 'opencode'].includes(provider) || account !== 'default') throw new AppError('账号选择无效', { code: 'INVALID_ACCOUNT', statusCode: 400 });
    },
  };
}

/** Used by Connections to reuse native CLI status checks across catalog and quota requests. */
export const cliAccounts = createCliAccountService();

/** Used by the server entrypoint, so that the first account list after a restart does not wait for two CLIs. */
export function warmCliAccounts(): void {
  void cliAccounts.list().catch(() => undefined);
}
