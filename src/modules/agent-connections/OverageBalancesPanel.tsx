import { useCallback, useEffect, useMemo, useState } from 'react';
import { Check, Copy, ExternalLink, Loader2, RefreshCw, Terminal, Wallet } from 'lucide-react';

import { BalanceExpiry } from '@/modules/agent-connections/BalanceExpiry';
import { api, readApiJson } from '@/shared/api';
import { LLMProviderLogo } from '@/shared/ui';
import type {
  OverageBalanceAccountItem,
  OverageBalanceInfo,
  OverageBalancesCatalog,
  OverageControlMode,
  OverageProvider,
} from '@/shared/types';
import { cn } from '@/shared/utils';

const PROVIDER_META: Record<OverageProvider, { label: string; subtitle: string; billingUrl: string }> = {
  antigravity: {
    label: 'Antigravity (agy CLI)',
    subtitle: '个人付费账号支持 Google One AI Credits（同步写 settings.json useG1Credits）；Workspace 账号由管理员控制。',
    billingUrl: 'https://antigravity.google/g1-credits',
  },
  codex: {
    label: 'Codex CLI',
    subtitle: '显示账号/工作空间的剩余 Credits 与到期时间。OpenAI 基础配额耗尽后会自动消耗 Credits（无官方独立开关）；关闭时 MintCLI 自动拦截超额任务。',
    billingUrl: 'https://chatgpt.com/settings/usage',
  },
  claude: {
    label: 'Claude Code CLI',
    subtitle: '支持读取 Extra Usage（Usage Credits）与预付余额；官网直付账号可远程同步开关，其余渠道由 MintCLI 本地守卫。',
    billingUrl: 'https://claude.ai/settings/usage',
  },
  cursor: {
    label: 'Cursor CLI',
    subtitle: '直接同步 Cursor 官方 On-Demand Spend（GetHardLimit / SetHardLimit），关闭时自动记住原限额。',
    billingUrl: 'https://cursor.com/dashboard?tab=usage',
  },
};

const MODE_LABELS: Record<OverageControlMode, string> = {
  native_remote: '官方接口同步',
  native_local: '原生 CLI 配置',
  local_guard: 'MintCLI 本地守卫',
  managed: '管理员托管 + 本地守卫',
};

const ALL_PROVIDERS: OverageProvider[] = ['antigravity', 'codex', 'claude', 'cursor'];

type ToggleResult = {
  ok: boolean;
  overageBalance: OverageBalanceInfo;
  nativeUpdated: boolean;
  message: string;
};

/**
 * Unified control panel for viewing and toggling own-balance / extra-credits execution across
 * Antigravity (agy), Codex, Claude Code, and Cursor CLIs, plus its REST API slot reference.
 */
export function OverageBalancesPanel({
  providerFilter,
  showApiSlot = true,
}: {
  providerFilter?: OverageProvider;
  showApiSlot?: boolean;
}) {
  const [catalog, setCatalog] = useState<OverageBalancesCatalog | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [statusMap, setStatusMap] = useState<Record<string, string>>({});
  const [cursorCapInput, setCursorCapInput] = useState<string>('');
  const [error, setError] = useState('');
  const [copiedApi, setCopiedApi] = useState(false);

  const load = useCallback(async (refresh = false) => {
    if (typeof api?.agentConnections?.overageBalances !== 'function') {
      setLoading(false);
      return;
    }
    if (refresh) setRefreshing(true);
    else setLoading(true);
    setError('');
    try {
      const data = await readApiJson<OverageBalancesCatalog>(await api.agentConnections.overageBalances(refresh));
      setCatalog(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : '读取 CLI 余额状态失败');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void load(false);
  }, [load]);

  const providers = useMemo(
    () => (providerFilter ? [providerFilter] : ALL_PROVIDERS),
    [providerFilter],
  );

  const grouped = useMemo(() => {
    const accounts = catalog?.accounts ?? [];
    return providers.map((provider) => ({
      provider,
      meta: PROVIDER_META[provider],
      accounts: accounts.filter((item) => item.provider === provider),
    }));
  }, [catalog, providers]);

  const handleToggle = async (item: OverageBalanceAccountItem, nextEnabled: boolean, hardLimitDollars?: number) => {
    if (busyId || typeof api?.agentConnections?.setOverage !== 'function') return;
    setBusyId(item.id);
    setStatusMap((prev) => ({ ...prev, [item.id]: '' }));
    try {
      const result = await readApiJson<ToggleResult>(
        await api.agentConnections.setOverage(item.id, {
          enabled: nextEnabled,
          ...(hardLimitDollars ? { hardLimitDollars } : {}),
        }),
      );
      setCatalog((prev) => prev
        ? {
            ...prev,
            accounts: prev.accounts.map((acc) => (
              acc.id === item.id ? { ...acc, overageBalance: result.overageBalance } : acc
            )),
          }
        : prev);
      setStatusMap((prev) => ({ ...prev, [item.id]: result.message }));
    } catch (err) {
      setStatusMap((prev) => ({
        ...prev,
        [item.id]: err instanceof Error ? err.message : '切换失败',
      }));
    } finally {
      setBusyId(null);
    }
  };

  const origin = typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:3123';
  const apiSnippet = `GET  ${origin}/api/agent/overage-balances        # Header: x-api-key: <API_KEY>
POST ${origin}/api/agent/overage-balances/<id>   # Body: {"enabled": true|false}`;

  return (
    <section
      data-testid="overage-balances-panel"
      className="space-y-4 rounded-xl border border-border bg-card/50 p-4 text-xs"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <Wallet className="h-4 w-4 text-primary" aria-hidden="true" />
            {providerFilter
              ? `${PROVIDER_META[providerFilter].label} 自有余额跑任务开关`
              : 'CLI 自有余额跑任务插口（agy / Codex / Claude / Cursor）'}
          </h3>
          <p className="mt-1 text-xs text-muted-foreground">
            {providerFilter
              ? PROVIDER_META[providerFilter].subtitle
              : '统一查看并控制四个原生 CLI 在基础配额耗尽后是否使用账号自有余额/积分继续跑任务，支持一键开启与关闭。'}
          </p>
        </div>
        <button
          type="button"
          disabled={loading || refreshing}
          onClick={() => void load(true)}
          className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-border bg-background px-2.5 text-xs font-medium text-foreground hover:bg-accent disabled:opacity-50"
        >
          <RefreshCw className={cn('h-3.5 w-3.5', (loading || refreshing) && 'animate-spin')} aria-hidden="true" />
          <span>刷新余额</span>
        </button>
      </div>

      {error && (
        <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {error}
        </p>
      )}

      {loading && !catalog ? (
        <div className="flex items-center gap-2 py-3 text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          <span>正在读取各 CLI 账号余额与开关状态…</span>
        </div>
      ) : (
        <div className="space-y-3">
          {grouped.map(({ provider, meta, accounts }) => (
            <div
              key={provider}
              className="space-y-2 rounded-lg border border-border/75 bg-background/70 p-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <LLMProviderLogo provider={provider} className="h-4 w-4 shrink-0" />
                  <span className="font-semibold text-foreground">{meta.label}</span>
                  <span className="rounded-full bg-muted px-1.5 py-px text-[10px] text-muted-foreground">
                    {accounts.length} 个账号
                  </span>
                </div>
                <a
                  href={meta.billingUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-primary hover:underline"
                >
                  <span>官方余额控制台</span>
                  <ExternalLink className="h-3 w-3" aria-hidden="true" />
                </a>
              </div>

              {!providerFilter && (
                <p className="text-[11px] text-muted-foreground">{meta.subtitle}</p>
              )}

              {accounts.length === 0 ? (
                <p className="rounded-md bg-muted/40 px-2.5 py-2 text-[11px] text-muted-foreground">
                  暂未登录 {meta.label} 账号，请先在「账号管理」中登录。
                </p>
              ) : (
                <div className="divide-y divide-border/50 rounded-md border border-border/60 bg-card/60">
                  {accounts.map((item) => {
                    const ob = item.overageBalance;
                    const isBusy = busyId === item.id;
                    const itemNotice = statusMap[item.id];
                    return (
                      <div key={item.id} className="space-y-1.5 px-3 py-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="truncate font-medium text-foreground">{item.name}</span>
                              {item.subscriptionTier && (
                                <span className="rounded-full bg-primary/10 px-1.5 py-px text-[10px] font-medium text-primary">
                                  {item.subscriptionTier}
                                </span>
                              )}
                              {item.current && (
                                <span className="rounded-full bg-emerald-500/15 px-1.5 py-px text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                                  当前使用
                                </span>
                              )}
                              <span className="rounded-full bg-muted px-1.5 py-px text-[10px] text-muted-foreground">
                                {MODE_LABELS[ob.controlMode]}
                              </span>
                            </div>
                            <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
                              {item.email && item.email !== item.name && <span>{item.email}</span>}
                              <span className="font-medium text-foreground/85">{ob.balanceLabel}</span>
                              <BalanceExpiry balance={ob} />
                              <code className="rounded bg-muted/80 px-1 font-mono text-[10px]">{item.id}</code>
                            </div>
                          </div>

                          <div className="flex shrink-0 items-center gap-1.5">
                            {provider === 'cursor' && ob.canToggleNative && (
                              <input
                                type="number"
                                min={1}
                                step={1}
                                value={cursorCapInput}
                                onChange={(e) => setCursorCapInput(e.target.value)}
                                placeholder="可选限额 $"
                                aria-label="Cursor 按需月限额（美元）"
                                className="h-7 w-24 rounded-md border border-border bg-background px-2 text-[11px]"
                              />
                            )}
                            <button
                              type="button"
                              role="switch"
                              aria-checked={ob.enabled}
                              aria-label={`${item.name} ${ob.enabled ? '关闭' : '开启'}余额跑任务`}
                              disabled={isBusy || !item.authorized || item.blocked}
                              onClick={() => {
                                const parsedCap = Number(cursorCapInput);
                                const cap = provider === 'cursor' && !ob.enabled && Number.isFinite(parsedCap) && parsedCap > 0
                                  ? parsedCap
                                  : undefined;
                                void handleToggle(item, !ob.enabled, cap);
                              }}
                              className={cn(
                                'inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-[11px] font-medium transition-colors disabled:opacity-50',
                                ob.enabled
                                  ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300'
                                  : 'border-border bg-muted/70 text-muted-foreground hover:bg-muted',
                              )}
                            >
                              {isBusy ? (
                                <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                              ) : (
                                <span
                                  aria-hidden="true"
                                  className={cn(
                                    'h-2 w-2 rounded-full',
                                    ob.enabled ? 'bg-emerald-500' : 'bg-muted-foreground/50',
                                  )}
                                />
                              )}
                              <span>{ob.enabled ? '已开启' : '已关闭'}</span>
                            </button>
                          </div>
                        </div>

                        {ob.note && (
                          <p className="text-[10.5px] leading-4 text-muted-foreground">{ob.note}</p>
                        )}
                        {itemNotice && (
                          <p role="status" className="text-[11px] font-medium text-primary">
                            {itemNotice}
                          </p>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {showApiSlot && (
        <div className="space-y-1.5 border-t border-border pt-3">
          <div className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 font-medium text-foreground">
              <Terminal className="h-3.5 w-3.5 text-emerald-500" aria-hidden="true" />
              公开插口 / API 接入（需 MintCLI API Key）
            </span>
            <button
              type="button"
              onClick={() => {
                void navigator.clipboard?.writeText(apiSnippet);
                setCopiedApi(true);
                window.setTimeout(() => setCopiedApi(false), 1800);
              }}
              className="inline-flex items-center gap-1 rounded border border-border px-2 py-0.5 text-[10px] hover:bg-accent"
            >
              {copiedApi ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
              {copiedApi ? '已复制' : '复制接口'}
            </button>
          </div>
          <pre className="overflow-x-auto rounded-lg bg-muted/60 p-2.5 font-mono text-[10px] text-muted-foreground">
            {apiSnippet}
          </pre>
        </div>
      )}
    </section>
  );
}
