import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronLeft, ChevronRight, Plus, RefreshCw, Settings2, ShieldAlert } from 'lucide-react';

import { api, readApiJson } from '@/shared/api';
import { OPEN_ACCOUNT_MANAGER_EVENT } from '@/shared/constants';
import { Dialog, DialogContent, DialogTitle, LLMProviderLogo } from '@/shared/ui';
import { cn } from '@/shared/utils';
import type { AgentConnectionChoice, AgentConnectionsCatalog, ApiAgent, ApiProtocol, LLMProvider, OfficialAccountLogin, QuotaAutoStart } from '@/shared/types';
import { CliAccountAccess } from '@/modules/agent-connections/CliAccountAccess';
import { AccountAuthorization } from '@/modules/agent-connections/AccountAuthorization';
import { NativeOfficialLogin } from '@/modules/agent-connections/NativeOfficialLogin';
import { useAuthorizationPopup } from '@/modules/agent-connections/hooks/useAuthorizationPopup';
import { AccountQuota } from '@/modules/agent-connections/AccountQuota';
import { QuotaAutoStartToggle } from '@/modules/agent-connections/QuotaAutoStartToggle';
import { ApiModelPicker } from '@/modules/agent-connections/ApiModelPicker';
import { DesktopAccountSwitcher } from '@/modules/agent-connections/DesktopAccountSwitcher';
import { AgyAccountPanel } from '@/modules/agent-connections/AgyAccountPanel';
import { groupConnectionsByKind, providerIconBadgeClass, shouldInlineAccountBadge } from '@/modules/agent-connections/accountGroups';
import {
  isAuthExpiredSnapshot,
  isQuotaSupportedKind,
  summarizeGroupQuota,
  useShowSwitcherQuota,
  useSwitcherQuotas,
} from '@/modules/agent-connections/switcherQuota';
import { AccountQuotaInline, SwitcherQuotaToggle } from '@/modules/agent-connections/SwitcherQuotaUi';

type Form = { id: string; kind: string; name: string; credentials: string; baseUrl: string; apiKey: string; agent: ApiAgent; protocol: ApiProtocol; model: string };
type Login = OfficialAccountLogin;
const empty: Form = { id: '', kind: 'chatgpt', name: '', credentials: '', baseUrl: '', apiKey: '', agent: 'codex', protocol: 'chat_completions', model: '' };
const AGENT_LABELS: Record<ApiAgent, string> = { codex: 'Codex', claude: 'Claude Code', antigravity: 'agy', chat: '纯文字聊天（不执行工具）' };
const NATIVE_PROTOCOLS: Record<ApiAgent, ApiProtocol> = { codex: 'responses', claude: 'anthropic', antigravity: 'gemini', chat: 'chat_completions' };
const PROTOCOL_LABELS: Record<ApiProtocol, string> = { chat_completions: 'Chat Completions（自动转换）', responses: 'Responses（原生）', anthropic: 'Anthropic Messages（原生）', gemini: 'Gemini（原生）' };
const rawAccountId = (item: AgentConnectionChoice) => item.kind === 'api' ? item.accountId.replace(/^api:/, '') : item.accountId;
const labels: Record<string, string> = { chatgpt: 'Codex', api: '第三方 API', claude: 'Claude', antigravity: 'agy', cursor: 'Cursor', opencode: 'OpenCode' };
/** The only account picker and manager in the shared workbench. Models remain in the existing composer. */
export const AgentConnections = memo(function AgentConnections({
  provider,
  sessionId,
  disabled,
  onChoice,
  onProviderChange,
  mobileFolded = false,
  mobileSlot = null,
  onOpenManager,
  desktopHeader = false,
  desktopSlot = null,
  compactFloatingQuota = false,
}: {
  provider: LLMProvider;
  sessionId?: string | null;
  disabled: boolean;
  onChoice: (choice: AgentConnectionChoice | null) => void;
  onProviderChange: (provider: LLMProvider) => void;
  mobileFolded?: boolean;
  mobileSlot?: HTMLElement | null;
  onOpenManager?: () => void;
  /**
   * Chat on desktop: the account switcher and the quota go into the workspace header (`desktopSlot`),
   * instead of an account row plus a full-width quota bar.
   */
  desktopHeader?: boolean;
  desktopSlot?: HTMLElement | null;
  /** Desktop chat: folds the floating quota card into its pill while a side drawer narrows the transcript. */
  compactFloatingQuota?: boolean;
}) {
  // The server owns saved identities and cross-device selection; the browser receives safe metadata only.
  const [catalog, setCatalog] = useState<AgentConnectionsCatalog>({ activeId: '', connections: [] });
  // One dialog holds every account type instead of opening another workbench.
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState<Form>(empty);
  // Secrets are empty on each edit and cleared immediately after saving.
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState('');
  const [login, setLogin] = useState<Login | null>(null);
  const [code, setCode] = useState('');
  const [mobilePageKind, setMobilePageKind] = useState<string | null>(null);
  const [managerFilterKind, setManagerFilterKind] = useState<string>('all');
  const [showSwitcherQuota, setShowSwitcherQuota] = useShowSwitcherQuota();
  const { open: openAuthorization, navigate: showAuthorization, closePlaceholder } = useAuthorizationPopup();
  // Whether it is settled which engine a new chat starts with.
  const initialized = useRef(false);
  // Choices on their way to the server. Until they are through, no list decides for the user.
  const choosing = useRef(0);
  // Raised by a choice that came to nothing, to read the lists again that it had discarded.
  const [failedChoices, setFailedChoices] = useState(0);
  const requestId = useRef(0);
  const initialProvider = useRef(onProviderChange);
  initialProvider.current = onProviderChange;
  const reload = useCallback(async (freshness?: 'known' | 'new') => {
    const request = ++requestId.current;
    const result = await readApiJson<AgentConnectionsCatalog>(await api.agentConnections.list(freshness));
    if (request === requestId.current) setCatalog(result);
    return result;
  }, []);
  useEffect(() => {
    const selected = (event: Event) => {
      const id = (event as CustomEvent<string>).detail;
      void reload().then(next => {
        if (next.activeId !== id) return;
        const item = next.connections.find(entry => entry.id === id);
        if (item) { initialized.current = true; initialProvider.current(item.provider); }
      }).catch(error => setNotice(String(error)));
    };
    window.addEventListener('mintcli-center-selected', selected);
    return () => window.removeEventListener('mintcli-center-selected', selected);
  }, [reload]);
  // Spinner for the switcher's manual entitlement re-check; tiers update in the background on the server.
  const [refreshingEntitlements, setRefreshingEntitlements] = useState(false);
  const refreshEntitlements = useCallback(() => {
    setRefreshingEntitlements(true);
    void (async () => {
      try {
        await reload('new');
        // Claude profiles, the Codex plan and agy tiers are re-read asynchronously; pick up the results shortly after.
        await new Promise(resolve => setTimeout(resolve, 6000));
        await reload();
      } catch (error) { setNotice(error instanceof Error ? error.message : '账号权益检查失败'); }
      finally { setRefreshingEntitlements(false); }
    })();
  }, [reload]);
  useEffect(() => {
    // An open chat has its engine. A page that starts with a new chat takes the one of the active account.
    if (sessionId) initialized.current = true;
    let alive = true;
    const update = async (freshness?: 'known') => {
      let result = await reload(freshness);
      // An outdated list is only there to be seen while the current one is on its way.
      if (result.isOutdated) result = await reload();
      if (!alive || initialized.current || choosing.current) return;
      initialized.current = true;
      const active = result.connections.find(item => item.id === result.activeId);
      if (active) initialProvider.current(active.provider);
    };
    void update('known').catch(error => setNotice(error.message));
    const timer = setInterval(() => { if (!document.hidden) void update().catch(() => {}); }, 30000);
    return () => { alive = false; clearInterval(timer); };
  }, [reload, sessionId, failedChoices]);
  const active = catalog.connections.find(item => item.id === catalog.activeId && item.provider === provider)
    || catalog.connections.find(item => item.provider === provider && item.current)
    || catalog.connections.find(item => item.provider === provider);
  useEffect(() => { onChoice(active || null); }, [active, onChoice]);
  useEffect(() => { showAuthorization(login?.url); }, [login?.url, showAuthorization]);
  useEffect(() => {
    if (!open || !form.id || !login || !['starting', 'pending', 'completing'].includes(login.status)) return;
    let cancelled = false;
    const timer = setInterval(() => {
      const request = form.kind === 'claude' ? api.agentConnections.claudeLoginStatus(form.id) : api.codexConnections.loginStatus(form.id);
      void request.then(readApiJson<Login>).then(value => { if (cancelled) return; setLogin({ ...value, acceptsCode: form.kind === 'claude' ? value.status === 'pending' : value.acceptsCode }); if (['error', 'failed', 'expired', 'cancelled'].includes(value.status)) closePlaceholder(); if (value.authorized) { setNotice('官方授权成功'); void reload(); window.dispatchEvent(new Event('codex-account-updated')); } }).catch(() => setNotice('授权状态暂时无法读取，请重试'));
    }, 2000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [form.id, form.kind, login?.status, open, reload, closePlaceholder]);
  const run = async (action: () => Promise<void>) => { setPending(true); setNotice(''); try { await action(); } catch (error) { closePlaceholder(); setNotice(error instanceof Error ? error.message : '操作失败'); } finally { setPending(false); } };
  const edit = (item?: AgentConnectionChoice, initialKind?: string) => { setForm(item ? { ...empty, id: rawAccountId(item), kind: item.kind, name: item.name, baseUrl: item.baseUrl || '', agent: item.agent || (item.protocol === 'chat_completions' ? 'chat' : 'codex'), protocol: (item.protocol || 'responses') as ApiProtocol, model: item.model || '' } : { ...empty, kind: initialKind || empty.kind }); setLogin(null); setCode(''); setNotice(''); setManagerFilterKind('all'); setOpen(true); };
  const select = async (id: string) => {
    // Neither a list that is on its way nor one asked for meanwhile knows of this choice.
    ++requestId.current;
    choosing.current += 1;
    let chosen: AgentConnectionChoice | undefined;
    try {
      const result = await readApiJson<AgentConnectionsCatalog>(await api.agentConnections.select(id, sessionId));
      ++requestId.current;
      setCatalog(result);
      chosen = result.connections.find(value => value.id === id);
      if (chosen) { initialized.current = true; onProviderChange(chosen.provider); }
      window.dispatchEvent(new Event('codex-account-updated'));
    } finally {
      choosing.current -= 1;
      if (!chosen) setFailedChoices(count => count + 1);
    }
  };
  // Settings' "打开账号管理" reaches the chat's own instance only (desktop header or mobile sheet), never onboarding's.
  const editRef = useRef(edit);
  editRef.current = edit;
  const activeRef = useRef(active);
  activeRef.current = active;
  useEffect(() => {
    if (!desktopHeader && !mobileFolded) return;
    const openManager = () => { onOpenManager?.(); editRef.current(activeRef.current); };
    window.addEventListener(OPEN_ACCOUNT_MANAGER_EVENT, openManager);
    return () => window.removeEventListener(OPEN_ACCOUNT_MANAGER_EVENT, openManager);
  }, [desktopHeader, mobileFolded, onOpenManager]);
  const field = (key: keyof Form, value: string) => setForm(previous => ({ ...previous, [key]: value }));
  const input = 'mt-1 w-full rounded-md border border-border bg-background p-2 text-sm';
  const button = 'rounded-md border border-border px-3 py-2 text-sm disabled:opacity-50';
  const nativeCli = form.kind === 'cursor' || form.kind === 'opencode' ? form.kind : null;
  const onNativeChanged = useCallback(async () => { await reload('new'); window.dispatchEvent(new Event('codex-account-updated')); }, [reload]);
  const selectedForm = catalog.connections.find(item => rawAccountId(item) === form.id && item.kind === form.kind);
  const saveQuotaAutoStart = async (id: string, enabled: boolean) => {
    setPending(true);
    try {
      const quotaAutoStart = await readApiJson<QuotaAutoStart>(await api.agentConnections.setQuotaAutoStart(id, enabled));
      if (typeof quotaAutoStart?.enabled !== 'boolean') throw new Error('未能确认设置，请刷新后重试');
      // A catalog poll started before the save may still carry the previous switch value.
      ++requestId.current;
      setCatalog(current => ({
        ...current,
        connections: current.connections.map(item => item.id === id ? { ...item, quotaAutoStart } : item),
      }));
    } finally {
      setPending(false);
    }
  };
  const beginOfficialLogin = (method: 'browser' | 'device' = 'browser') => {
    openAuthorization(); setLogin(null); setCode('');
    void run(async () => {
      let id = form.id;
      const name = form.name.trim() || (form.kind === 'claude' ? 'Claude 新账号' : 'Codex 新账号');
      if (!id) {
        const saved = await readApiJson<{ id: string }>(await (form.kind === 'claude'
          ? api.agentConnections.saveClaude({ name })
          : api.codexConnections.save({ name, kind: 'chatgpt' })));
        id = saved.id; setForm(previous => ({ ...previous, id, name, credentials: '' })); await reload();
      }
      const value = await readApiJson<Login>(await (form.kind === 'claude' ? api.agentConnections.claudeLogin(id) : api.codexConnections.login(id, method)));
      setLogin({ ...value, acceptsCode: form.kind === 'claude' ? value.status === 'pending' : value.acceptsCode });
    }).catch(() => closePlaceholder());
  };

  useEffect(() => {
    if (!mobileSlot) setMobilePageKind(null);
  }, [mobileSlot]);

  const allGroups = useMemo(
    () => groupConnectionsByKind(catalog.connections, active, labels),
    [catalog.connections, active],
  );
  const mobileActiveGroup = useMemo(
    () => (mobilePageKind ? allGroups.find(group => group.kind === mobilePageKind) ?? null : null),
    [mobilePageKind, allGroups],
  );
  const hasQuotaSupportedAccount = useMemo(
    () => catalog.connections.some(item => isQuotaSupportedKind(item.kind)),
    [catalog.connections],
  );
  const {
    quotas: mobileQuotas,
    loading: mobileQuotasLoading,
    refreshing: mobileQuotasRefreshing,
    now: mobileQuotaNow,
    refresh: refreshMobileQuotas,
  } = useSwitcherQuotas(Boolean(mobileFolded && mobileSlot && showSwitcherQuota && hasQuotaSupportedAccount));
  const managerVisibleConnections = useMemo(
    () => (managerFilterKind === 'all' ? catalog.connections : catalog.connections.filter(item => item.kind === managerFilterKind)),
    [catalog.connections, managerFilterKind],
  );

  const mobileFoldedContent = (
    <div className="space-y-3.5" data-testid="agent-connections">
      <section className="space-y-2" aria-label="切换账号">
        <div className="flex items-center justify-between px-1">
          {mobileActiveGroup ? (
            <button
              type="button"
              onClick={() => setMobilePageKind(null)}
              className="inline-flex h-7 items-center gap-1 rounded-full px-2 text-xs font-medium text-muted-foreground transition-colors active:scale-95 hover:bg-muted/70 hover:text-foreground"
            >
              <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
              <span>返回平台列表</span>
            </button>
          ) : (
            <h3 className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
              按平台切换
            </h3>
          )}
          <div className="flex items-center gap-1.5">
            {hasQuotaSupportedAccount && (
              <SwitcherQuotaToggle checked={showSwitcherQuota} onChange={setShowSwitcherQuota} />
            )}
            <button
              type="button"
              className="inline-flex h-7 items-center gap-1 rounded-full border border-border/65 bg-background px-2.5 text-[11px] font-medium text-foreground/85 transition-colors active:scale-95 hover:bg-muted/60"
              onClick={() => {
                onOpenManager?.();
                edit(active);
              }}
            >
              <Settings2 className="h-3 w-3 text-muted-foreground" aria-hidden="true" />
              <span>管理账号</span>
            </button>
          </div>
        </div>

        {catalog.connections.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2.5 rounded-2xl border border-dashed border-border/70 bg-muted/20 px-4 py-5 text-center">
            <p className="text-xs text-muted-foreground">还没有可用账号</p>
            <button
              type="button"
              className="inline-flex h-8 items-center gap-1.5 rounded-full bg-primary px-3.5 text-xs font-medium text-primary-foreground shadow-sm transition-opacity active:scale-95 hover:opacity-90"
              onClick={() => {
                onOpenManager?.();
                edit();
              }}
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              <span>添加账号 / API</span>
            </button>
          </div>
        ) : mobileActiveGroup ? (
          <div className="account-page-forward space-y-2">
            {allGroups.length > 1 && (
              <div className="flex items-center gap-1 overflow-x-auto rounded-xl bg-muted/65 p-1" role="tablist" aria-label="切换账号平台页面">
                {allGroups.map((group) => {
                  const isCurrent = group.kind === mobileActiveGroup.kind;
                  return (
                    <button
                      key={group.kind}
                      type="button"
                      role="tab"
                      aria-selected={isCurrent}
                      onClick={() => setMobilePageKind(group.kind)}
                      className={cn(
                        'flex min-w-0 flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg px-2.5 py-1.5 text-xs font-medium transition-all',
                        isCurrent
                          ? 'bg-background text-foreground shadow-sm ring-1 ring-border/60'
                          : 'text-muted-foreground hover:bg-background/45 hover:text-foreground',
                      )}
                    >
                      <span aria-hidden="true" className="inline-flex shrink-0">
                        <LLMProviderLogo provider={group.provider} className="h-3.5 w-3.5 shrink-0" />
                      </span>
                      <span className="truncate">{group.label}</span>
                      <span className="text-[10px] tabular-nums opacity-70">{group.accounts.length}</span>
                    </button>
                  );
                })}
              </div>
            )}

            {showSwitcherQuota && isQuotaSupportedKind(mobileActiveGroup.kind) && (
              <div className="flex items-center justify-between gap-2 px-1 text-[11px] text-muted-foreground">
                <span className="truncate">
                  {mobileActiveGroup.kind === 'antigravity' ? '仅显示 Gemini 额度与刷新' : '额度与刷新倒计时'}
                </span>
                <button
                  type="button"
                  aria-label="刷新列表额度"
                  disabled={mobileQuotasRefreshing || mobileQuotasLoading}
                  onClick={() => {
                    refreshMobileQuotas();
                    if (mobileActiveGroup.kind === 'antigravity' && !refreshingEntitlements) {
                      refreshEntitlements();
                    }
                  }}
                  className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground disabled:opacity-50"
                >
                  <RefreshCw
                    className={cn('h-3 w-3', (mobileQuotasRefreshing || mobileQuotasLoading) && 'animate-spin text-primary')}
                    aria-hidden="true"
                  />
                  <span>刷新</span>
                </button>
              </div>
            )}

            <div
              role="radiogroup"
              aria-label={`${mobileActiveGroup.label} 账号列表`}
              className="account-scroll max-h-[34dvh] divide-y divide-border/45 overflow-y-auto overscroll-contain rounded-2xl border border-border/55 bg-card/85 shadow-sm"
            >
              {mobileActiveGroup.accounts.map((item) => {
                const isSelected = active?.id === item.id;
                const blocked = Boolean(item.verification?.blocked);
                const expired = Boolean(item.authExpired || isAuthExpiredSnapshot(mobileQuotas[item.id]));
                const badge = blocked ? '需验证' : expired ? '授权已失效' : item.subscriptionTier || undefined;
                const inlineBadge = shouldInlineAccountBadge(item.name, badge);
                const subtitleParts: string[] = [];
                if (item.kind === 'api' && item.agent) {
                  subtitleParts.push(AGENT_LABELS[item.agent]);
                }
                if (item.email && item.email.trim().toLowerCase() !== item.name.trim().toLowerCase()) {
                  subtitleParts.push(item.email);
                }
                if (!item.authorized) {
                  subtitleParts.push('待登录');
                }
                if (item.verification?.required) {
                  subtitleParts.push(blocked ? 'Google 要求验证，点击去验证' : '需要 Google 验证');
                }
                const subtitle = subtitleParts.join(' · ');

                return (
                  <button
                    key={item.id}
                    type="button"
                    role="radio"
                    aria-checked={isSelected}
                    disabled={disabled || pending}
                    onClick={() => {
                      if (isSelected) return;
                      // Google-blocked agy accounts cannot answer yet; open their verification panel instead.
                      if (item.verification?.blocked) { onOpenManager?.(); edit(item); return; }
                      void run(() => select(item.id));
                    }}
                    className={
                      isSelected
                        ? 'flex w-full items-center gap-3 bg-primary/[0.06] px-3.5 py-2.5 text-left transition-colors disabled:opacity-60'
                        : 'flex w-full items-center gap-3 px-3.5 py-2.5 text-left transition-colors active:bg-muted/60 hover:bg-muted/40 disabled:opacity-60'
                    }
                  >
                    <span className="flex h-5 w-5 shrink-0 items-center justify-center">
                      {isSelected ? (
                        <span className="flex h-5 w-5 items-center justify-center rounded-full bg-primary text-primary-foreground">
                          <Check className="h-3 w-3" strokeWidth={2.75} aria-hidden="true" />
                        </span>
                      ) : blocked ? (
                        <ShieldAlert className="h-4 w-4 text-amber-600 dark:text-amber-400" aria-hidden="true" />
                      ) : (
                        <span className="h-[18px] w-[18px] rounded-full border-[1.5px] border-muted-foreground/35" />
                      )}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span className="min-w-0 flex-1 truncate text-[13px] font-semibold leading-snug text-foreground">
                          {item.name}
                        </span>
                        {inlineBadge && badge && (
                          <span
                            className={cn(
                              'shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium leading-none',
                              blocked || expired
                                ? 'bg-amber-500/15 text-amber-700 dark:text-amber-400'
                                : 'bg-primary/10 text-primary',
                            )}
                          >
                            {badge}
                          </span>
                        )}
                      </span>
                      {((!inlineBadge && badge) || subtitle || isSelected) && (
                        <span className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] leading-tight text-muted-foreground">
                          {!inlineBadge && badge && (
                            <span
                              className={cn(
                                'rounded-full px-1.5 py-0.5 text-[10px] font-medium leading-none',
                                blocked || expired
                                  ? 'bg-amber-500/15 text-amber-700 dark:text-amber-400'
                                  : 'bg-primary/10 text-primary',
                              )}
                            >
                              {badge}
                            </span>
                          )}
                          {subtitle && <span className="min-w-0 truncate">{subtitle}</span>}
                          {isSelected && <span className="font-medium text-primary">当前使用</span>}
                        </span>
                      )}
                      {showSwitcherQuota && (
                        <AccountQuotaInline
                          kind={item.kind}
                          snapshot={mobileQuotas[item.id]}
                          now={mobileQuotaNow}
                          loading={mobileQuotasLoading || mobileQuotasRefreshing}
                          blocked={blocked}
                          authorized={item.authorized}
                          authExpired={expired}
                        />
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        ) : (
          <div className="account-page-back space-y-1.5 rounded-2xl border border-border/55 bg-card/85 p-1.5 shadow-sm">
            {allGroups.map((group) => (
              <button
                key={group.kind}
                type="button"
                onClick={() => setMobilePageKind(group.kind)}
                className={cn(
                  'flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left transition-colors active:scale-[0.99]',
                  group.hasActive
                    ? 'bg-primary/[0.07] ring-1 ring-inset ring-primary/20'
                    : 'hover:bg-muted/50',
                )}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    'flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border',
                    providerIconBadgeClass(group.kind, group.hasActive),
                  )}
                >
                  <LLMProviderLogo provider={group.provider} className="h-[18px] w-[18px]" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5">
                    <span className="truncate text-[13.5px] font-semibold text-foreground">{group.label}</span>
                    {group.hasActive && (
                      <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-primary/12 px-1.5 py-px text-[10px] font-semibold text-primary">
                        当前
                      </span>
                    )}
                    {group.verifyCount > 0 && (
                      <span className="shrink-0 rounded-full bg-amber-500/15 px-1.5 py-px text-[10px] font-semibold text-amber-700 dark:text-amber-400">
                        {group.verifyCount} 需验证
                      </span>
                    )}
                  </span>
                  <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                    {group.preview}
                  </span>
                  {showSwitcherQuota && isQuotaSupportedKind(group.kind) && (
                    group.accounts.length === 1 ? (
                      <AccountQuotaInline
                        kind={group.kind}
                        snapshot={mobileQuotas[group.accounts[0].id]}
                        now={mobileQuotaNow}
                        loading={mobileQuotasLoading || mobileQuotasRefreshing}
                        blocked={Boolean(group.accounts[0].verification?.blocked)}
                        authorized={group.accounts[0].authorized}
                        authExpired={Boolean(group.accounts[0].authExpired || isAuthExpiredSnapshot(mobileQuotas[group.accounts[0].id]))}
                        showProviderHint
                      />
                    ) : (() => {
                      const summary = summarizeGroupQuota(group.kind, group.accounts, mobileQuotas, mobileQuotaNow);
                      return summary ? (
                        <span className={cn(
                          'mt-1 block truncate text-[10.5px] leading-4 tabular-nums',
                          summary.includes('授权已失效')
                            ? 'font-medium text-amber-700 dark:text-amber-400'
                            : 'text-muted-foreground/85',
                        )}>
                          {summary}
                        </span>
                      ) : null;
                    })()
                  )}
                </span>
                <span className="flex shrink-0 items-center gap-1.5">
                  <span className="rounded-full bg-muted/90 px-2 py-0.5 text-[11px] font-medium tabular-nums text-muted-foreground">
                    {group.accounts.length}
                  </span>
                  <ChevronRight className="h-4 w-4 text-muted-foreground/70" aria-hidden="true" />
                </span>
              </button>
            ))}
          </div>
        )}

        {!open && (notice || catalog.warning) && (
          <p className="px-1 text-[11px] text-muted-foreground" role="status">
            {notice || catalog.warning}
          </p>
        )}
      </section>

      <AccountQuota id={active?.id} embedded showUtilities={false} />
    </div>
  );

  return <>
    {mobileFolded ? (
      mobileSlot ? createPortal(mobileFoldedContent, mobileSlot) : null
    ) : desktopHeader ? (
      <>
        {desktopSlot && createPortal(<DesktopAccountSwitcher
          connections={catalog.connections}
          active={active}
          kindLabels={labels}
          agentLabel={item => item.agent && item.kind === 'api' ? ' · ' + AGENT_LABELS[item.agent] : ''}
          locked={disabled || pending}
          status={!open ? notice || catalog.warning || '' : ''}
          entitlementCheck={catalog.entitlementCheck}
          refreshing={refreshingEntitlements}
          onRefreshEntitlements={refreshEntitlements}
          onSelect={id => void run(() => select(id))}
          onManage={item => edit(item)}
          onAddForKind={kind => edit(undefined, kind)}
        />, desktopSlot)}
        {/* The quota is one line behind the switcher. This zero-height anchor is for the card a user can choose instead: it
            floats over the transcript's top-right corner without taking a row. */}
        <div className="relative h-0" data-testid="agent-connections">
          <AccountQuota
            id={active?.id}
            floating
            headerSlot={desktopSlot}
            compactOnOverlay={compactFloatingQuota}
          />
        </div>
      </>
    ) : (
      <>
        <div className="flex flex-wrap items-center gap-1.5 border-b border-border bg-background/95 px-2.5 py-1.5 text-xs sm:gap-2 sm:px-3 sm:py-2" data-testid="agent-connections">
          <label htmlFor="agent-account" className="shrink-0 font-medium text-muted-foreground">账号</label>
          <select id="agent-account" aria-label="切换账号" value={active?.id || ''} disabled={disabled || pending} className="h-8 min-w-0 flex-1 truncate rounded-lg border border-border bg-background pl-2.5 pr-7 text-xs leading-tight sm:max-w-md" onChange={event => void run(() => select(event.target.value))}>
            {!active && <option value="">请添加或选择账号</option>}
            {catalog.connections.map(item => <option key={item.id} value={item.id}>{labels[item.kind]} · {item.name}{item.agent && item.kind === 'api' ? ' · ' + AGENT_LABELS[item.agent] : ''}{item.email ? ' · ' + item.email : ''}{item.subscriptionTier ? ' · ' + item.subscriptionTier : ''}{item.authorized ? '' : '（待登录）'}</option>)}
          </select>
          <button type="button" className="h-8 shrink-0 whitespace-nowrap rounded-lg border border-border bg-background px-2.5 text-xs font-medium transition-colors hover:bg-muted/60" onClick={() => edit(active)}>管理账号</button>
          {(active?.email || active?.subscriptionTier) && <span className="hidden max-w-[18rem] truncate text-muted-foreground sm:inline">{[active.email, active.subscriptionTier].filter(Boolean).join(' · ')}</span>}
          {!open && (notice || catalog.warning) && <span className="w-full text-[11px] text-muted-foreground sm:w-auto" role="status">{notice || catalog.warning}</span>}
        </div>
        <AccountQuota id={active?.id} />
      </>
    )}
    <Dialog open={open} onOpenChange={value => { if (!pending) { setOpen(value); if (!value) { setForm({ ...empty }); setCode(''); } } }}>
      <DialogContent className="max-h-[90dvh] w-[calc(100%-1.5rem)] space-y-4 overflow-y-auto p-5 sm:max-w-2xl" aria-describedby="accounts-help" aria-labelledby="accounts-title">
        <DialogTitle>账号管理</DialogTitle>
        <div className="flex items-center justify-between"><h2 id="accounts-title" className="font-semibold">账号管理</h2><button type="button" aria-label="关闭账号管理" disabled={pending} onClick={() => setOpen(false)}>✕</button></div>
        <p id="accounts-help" className="text-sm text-muted-foreground">Codex、Claude、Cursor、OpenCode、agy 和第三方 API 都在这里添加和切换。模型在聊天输入框旁选择。</p>
        {allGroups.length > 1 && (
          <div className="flex flex-wrap items-center gap-1.5" aria-label="按平台筛选账号">
            <button
              type="button"
              aria-pressed={managerFilterKind === 'all'}
              onClick={() => setManagerFilterKind('all')}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors',
                managerFilterKind === 'all'
                  ? 'border-primary/40 bg-primary/10 text-primary'
                  : 'border-border bg-background text-muted-foreground hover:bg-muted/60 hover:text-foreground',
              )}
            >
              <span>全部</span>
              <span className="text-[10px] tabular-nums opacity-75">{catalog.connections.length}</span>
            </button>
            {allGroups.map(group => (
              <button
                key={group.kind}
                type="button"
                aria-pressed={managerFilterKind === group.kind}
                onClick={() => setManagerFilterKind(group.kind)}
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors',
                  managerFilterKind === group.kind
                    ? 'border-primary/40 bg-primary/10 text-primary'
                    : 'border-border bg-background text-muted-foreground hover:bg-muted/60 hover:text-foreground',
                )}
              >
                <span aria-hidden="true" className="inline-flex shrink-0">
                  <LLMProviderLogo provider={group.provider} className="h-3.5 w-3.5 shrink-0" />
                </span>
                <span>{group.label}</span>
                <span className="text-[10px] tabular-nums opacity-75">{group.accounts.length}</span>
              </button>
            ))}
          </div>
        )}
        <div className="account-scroll grid max-h-56 gap-2 overflow-y-auto sm:grid-cols-2" aria-label="所有账号">{managerVisibleConnections.map(item => {
          const editing = rawAccountId(item) === form.id && item.kind === form.kind;
          const blocked = Boolean(item.verification?.blocked);
          return <button type="button" key={item.id} aria-pressed={editing} className={'rounded-md border px-3 py-2 text-left text-sm transition-colors ' + (editing ? 'border-primary bg-primary/[0.06] ring-1 ring-primary/40' : 'border-border hover:bg-muted/40')} onClick={() => edit(item)}>
            <span className="flex min-w-0 items-center gap-1.5">
              <LLMProviderLogo provider={item.provider} className="h-3.5 w-3.5 shrink-0" />
              <span className="shrink-0 text-xs text-muted-foreground">{labels[item.kind]}</span>
              <strong className="min-w-0 truncate">{item.name}</strong>
              {item.subscriptionTier && !blocked && !item.authExpired && <span className="shrink-0 rounded-full bg-primary/10 px-1.5 py-px text-[10px] font-semibold text-primary">{item.subscriptionTier}</span>}
              {item.authExpired && !item.verification?.required && <span className="shrink-0 rounded-full bg-amber-500/15 px-1.5 py-px text-[10px] font-semibold text-amber-700 dark:text-amber-400">授权已失效</span>}
              {item.verification?.required && <span className="shrink-0 rounded-full bg-amber-500/15 px-1.5 py-px text-[10px] font-semibold text-amber-700 dark:text-amber-400">需验证</span>}
            </span>
            <span className="mt-0.5 block truncate text-xs text-muted-foreground">{[item.email && item.email !== item.name ? item.email : '', item.email ? '' : (item.authorized ? '已保存授权' : '等待登录'), active?.id === item.id ? '当前使用' : ''].filter(Boolean).join(' · ') || '\u00a0'}</span>
          </button>;
        })}</div>

        <button type="button" className={button} onClick={() => edit()}>＋ 添加账号 / API</button>
        {!form.id && <label className="block text-sm">账号类型<select className={input} disabled={Boolean(form.id)} value={form.kind} onChange={event => { field('kind', event.target.value); setLogin(null); setCode(''); }}><option value="chatgpt">Codex / ChatGPT</option><option value="claude">Claude 官方账号</option><option value="cursor">Cursor 原生账号</option><option value="opencode">OpenCode 原生账号</option><option value="antigravity">Antigravity · agy</option><option value="api">第三方模型 API</option></select></label>}
        {selectedForm && ['chatgpt', 'claude'].includes(selectedForm.kind) && <AccountQuota id={selectedForm.id} />}
        {selectedForm?.quotaAutoStart && (
          <QuotaAutoStartToggle key={selectedForm.id} account={selectedForm} pending={pending} onSave={saveQuotaAutoStart} />
        )}
        {form.kind === 'antigravity' && form.id ? (selectedForm ? <AgyAccountPanel item={selectedForm} isActive={active?.id === selectedForm.id || Boolean(selectedForm.current)} disabled={pending || disabled}
          onUse={() => select(selectedForm.id)}
          onChanged={async () => { await reload(); }}
          onDeleted={() => { setForm({ ...empty, kind: 'antigravity' }); void reload('new').catch(() => {}); window.dispatchEvent(new Event('codex-account-updated')); setNotice('账号已删除，聊天记录保留'); }} /> : <p className="text-sm text-muted-foreground">这个账号已不存在。</p>) : nativeCli ? <><CliAccountAccess key={nativeCli} provider={nativeCli} disabled={disabled} onChanged={onNativeChanged} />{selectedForm && <AccountQuota key={selectedForm.id + String(selectedForm.authorized)} id={selectedForm.id} />}{selectedForm && <button type="button" className={button} disabled={pending || disabled} onClick={() => void run(async () => { await select(selectedForm.id); setNotice('已切换账号'); })}>使用此账号</button>}</> : <form className="grid gap-3" onSubmit={event => { event.preventDefault(); void run(async () => {
          if (form.kind === 'antigravity') {
            if (form.id) { setNotice('现有 agy 账号可直接使用；重新导入授权可更新账号资料'); return; }
            if (!form.credentials.trim()) { setNotice('请使用上方“打开官方授权 / 添加账号”完成登录，或展开“手动导入”粘贴 agy 凭证 JSON'); return; }
            await readApiJson(await api.antigravity.addAccount({ alias: form.name, token_json: form.credentials, switch_now: false }));
          } else if (form.kind === 'claude') {
            const saved = await readApiJson<{ id: string }>(await api.agentConnections.saveClaude({ id: form.id || undefined, name: form.name, credentials: form.credentials || undefined }));
            setForm(previous => ({ ...previous, id: saved.id, credentials: '' }));
          } else {
            const saved = await readApiJson<{ id: string }>(await api.codexConnections.save({ ...form, id: form.id || undefined }));
            setForm(previous => ({ ...previous, id: saved.id, apiKey: '', credentials: '' }));
          }
          await reload(); field('credentials', ''); setNotice('已保存；可在上方切换到这个账号'); window.dispatchEvent(new Event('codex-account-updated'));
        }); }}>

          <label className="text-sm">名称<input required maxLength={80} className={input} value={form.name} onChange={event => field('name', event.target.value)} /></label>
          {form.kind === 'antigravity' && !form.id && <><NativeOfficialLogin provider="antigravity" name={form.name} disabled={pending || disabled} onChanged={onNativeChanged} /><details className="space-y-2"><summary className="cursor-pointer text-sm">已有 agy 凭证文件？手动导入</summary><label className="mt-2 block text-sm">agy 原生账号授权 JSON<textarea rows={5} className={input + ' font-mono'} autoComplete="off" value={form.credentials} onChange={event => field('credentials', event.target.value)} placeholder="粘贴 antigravity-oauth-token 或 antigravity-oauth-token-unified 的完整 JSON 内容" /></label><button type="submit" className={button + ' mt-2 bg-primary text-primary-foreground'} disabled={pending || !form.credentials.trim()}>{pending ? '处理中…' : '导入凭证并保存'}</button></details></>}
          {form.kind === 'claude' && <details><summary className="cursor-pointer text-sm">已有 Claude 原生登录文件？可导入</summary><label className="block text-sm">.credentials.json 内容<textarea rows={4} className={input + ' font-mono'} autoComplete="off" value={form.credentials} onChange={event => field('credentials', event.target.value)} /></label><p className="text-xs text-muted-foreground">也可以先保存账号，再点“官方登录”。授权资料只保存在服务器。</p></details>}
          {form.kind === 'api' && <>
            <label className="text-sm">执行 Agent<select className={input} value={form.agent} onChange={event => {
              const agent = event.target.value as ApiAgent;
              setForm(previous => ({ ...previous, agent, protocol: previous.protocol === 'chat_completions' ? previous.protocol : NATIVE_PROTOCOLS[agent] }));
            }}>{Object.entries(AGENT_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
            <label className="text-sm">API 地址<input type="url" required className={input} value={form.baseUrl} onChange={event => field('baseUrl', event.target.value)} /></label>
            <label className="text-sm">API Key<input type="password" autoComplete="new-password" required={!form.id} className={input} placeholder={form.id ? '留空保留原密钥' : '仅保存在服务器'} value={form.apiKey} onChange={event => field('apiKey', event.target.value)} /></label>
            <label className="text-sm">协议<select className={input} value={form.protocol} onChange={event => field('protocol', event.target.value)}>
              <option value="chat_completions">{form.agent === 'chat' ? 'Chat Completions（文字聊天）' : PROTOCOL_LABELS.chat_completions}</option>
              {form.agent !== 'chat' && <option value={NATIVE_PROTOCOLS[form.agent]}>{PROTOCOL_LABELS[NATIVE_PROTOCOLS[form.agent]]}</option>}
            </select></label>
            {form.agent !== 'chat' && <p className="text-xs text-muted-foreground">{form.protocol === 'chat_completions' ? `由 ${AGENT_LABELS[form.agent]} 执行任务，自动转换为 Chat Completions；服务商模型需要支持工具调用。` : '使用服务商对应的原生协议，需要完整支持流式回复和工具调用。'}</p>}
            <ApiModelPicker key={form.id || 'new'} accountId={form.id} baseUrl={form.baseUrl} apiKey={form.apiKey} protocol={form.protocol} value={form.model} disabled={pending} onChange={value => field('model', value)} />
            <p className="text-xs text-muted-foreground">服务商没有提供统一的余额查询方式时，额度会显示暂不可用。</p>
          </>}
          {['chatgpt', 'claude'].includes(form.kind) && !form.id && <p className="text-xs text-muted-foreground">无需先保存账号，直接点击“打开官方授权 / 添加账号”即可。</p>}
          {form.kind === 'antigravity' && !form.id && <p className="text-xs text-muted-foreground">无需手动点击保存，点击上方“打开官方授权 / 添加账号”并提交 Google 授权码后会自动保存账号。</p>}
          <div className="flex flex-wrap gap-2">
            {form.kind !== 'antigravity' && <button type="submit" className={button + ' bg-primary text-primary-foreground'} disabled={pending}>{pending ? '处理中…' : '保存账号'}</button>}
            {selectedForm && <button type="button" className={button} disabled={pending || disabled} onClick={() => void run(async () => { await select(selectedForm.id); setNotice('已切换账号'); })}>使用此账号</button>}
            {['chatgpt', 'claude'].includes(form.kind) && <button type="button" className={button + ' bg-primary text-primary-foreground'} disabled={pending || disabled || Boolean(login && ['starting', 'pending', 'completing'].includes(login.status))} onClick={() => beginOfficialLogin()}>{form.id ? '官方登录 / 重新授权' : '打开官方授权 / 添加账号'}</button>}
            {form.id && form.kind !== 'antigravity' && <button type="button" className={button + ' text-destructive'} disabled={pending || disabled} onClick={() => { if (!window.confirm(`删除账号「${form.name}」？聊天记录会保留。`)) return; void run(async () => { await readApiJson(await (form.kind === 'claude' ? api.agentConnections.removeClaude(form.id) : api.codexConnections.remove(form.id))); setForm({ ...empty }); await reload(); setNotice('账号已删除，聊天记录保留'); }); }}>删除账号</button>}
          </div>
        </form>}
        {!nativeCli && login && <AccountAuthorization login={login} code={code} busy={pending} onCode={setCode}
          hint={form.kind === 'claude' ? '在官方网页完成授权，复制返回的授权码并粘贴到下方。' : login.method === 'device' ? '将设备验证码输入官方网页，完成确认后这里会自动添加账号。' : '在官方网页完成授权。如跳转 localhost 后无法打开，请将地址栏完整回调地址或授权码粘贴到下方。'}
          onSubmit={() => void run(async () => { const value = await readApiJson<Login>(await (form.kind === 'claude' ? api.agentConnections.claudeLoginCode(form.id, code.trim()) : api.codexConnections.loginCode(form.id, code.trim()))); setLogin({ ...value, acceptsCode: form.kind === 'claude' ? value.status === 'pending' : value.acceptsCode }); setCode(''); if (value.authorized) { await reload(); window.dispatchEvent(new Event('codex-account-updated')); } })}
          onCancel={() => void run(async () => { await (form.kind === 'claude' ? api.agentConnections.cancelClaudeLogin(form.id) : api.codexConnections.cancelLogin(form.id)); setLogin(null); setCode(''); closePlaceholder(); })} />}
        {form.kind === 'chatgpt' && (!login || !['starting', 'pending', 'completing'].includes(login.status)) && <button type="button" className="text-xs text-muted-foreground underline" disabled={pending || disabled} onClick={() => beginOfficialLogin('device')}>改用设备验证码登录</button>}

        {notice && <p role="status" className="text-sm">{notice}</p>}
      </DialogContent>
    </Dialog>
  </>;
});
