import { CodexResetButton } from '@/modules/codex-connections';
import type { CodexResetCredits, OverageBalanceInfo } from '@/shared/types';
import { EgressButton } from '@/modules/egress';
import { ChevronDown, ChevronUp, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api, readApiJson } from '@/shared/api';
import { MonitorButton } from '@/modules/token-monitor';
import { QuotaWindow } from '@/shared/ui/QuotaWindow';
import { quotaTone } from '@/shared/utils';
import { useAnchoredPanel } from '@/shared/hooks/useAnchoredPanel';
import { useUiAppearance } from '@/shared/hooks/useUiAppearance';
import { ClaudeResetButton } from '@/modules/agent-connections/ClaudeResetButton';
import { AccountBalanceToggle } from '@/modules/agent-connections/AccountBalanceToggle';
type QuotaWindowData = {
  bucket: string;
  model?: string;
  type?: string;
  minutes?: number | null;
  remainingPercent: number | null;
  resetsAt: number | null;
  note?: string;
  description?: string;
  included?: boolean;
  payg?: boolean;
};
type Quota = { resetCredits?: CodexResetCredits | null; overageBalance?: OverageBalanceInfo; connectionId: string; status: string; authExpired?: boolean; quotaMode?: string; planType?: string; checkedAt?: number; reason?: string; source?: string; dashboardUrl?: string; windows: QuotaWindowData[] };
const TYPE_MINUTES: Record<string, number> = { five_hour: 300, daily: 1440, weekly: 10080 };
const ALLOWED_DASHBOARD_URLS = new Set([
  'https://cursor.com/dashboard?tab=usage',
  'https://opencode.ai/console',
  'https://gemini.admin.google.com',
  'https://antigravity.google/g1-credits',
  'https://chatgpt.com/settings/usage',
  'https://claude.ai/settings/usage',
]);
function dashboardLinkLabel(url?: string): string {
  return url === 'https://gemini.admin.google.com' ? 'Gemini 管理后台 ↗' : '查看官方额度 ↗';
}
function isManagedQuota(quota: Quota | null): boolean {
  if (!quota) return false;
  if (quota.status === 'managed' || quota.quotaMode === 'managed') return true;
  return Boolean(quota.windows.length) && quota.windows.every(w => w.type === 'managed');
}
function managedBadgeLabel(planType?: string): string {
  if (planType && /team/i.test(planType)) return '团队配额';
  if (planType && /pay\s*as\s*you\s*go|payg/i.test(planType)) return '按量计费';
  return '企业配额';
}
/** "5h" / "7d" for the one-line form; model-scoped Claude weeks keep their model name. */
function shortWindowLabel(window: QuotaWindowData): string {
  const days = /^(\d+)\s*天(?:\s*\((.+?)(?:\s+only)?\))?/i.exec(window.bucket);
  if (days?.[2] && !/^all models$/i.test(days[2])) return days[2];
  const minutes = window.minutes || (window.type ? TYPE_MINUTES[window.type] : undefined);
  if (minutes) return minutes % 1440 === 0 ? `${minutes / 1440}d` : minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`;
  const hours = /^(\d+)\s*小时/.exec(window.bucket);
  if (hours) return `${hours[1]}h`;
  if (days) return `${days[1]}d`;
  return window.bucket.length > 8 ? window.bucket.slice(0, 8) + '…' : window.bucket;
}
type QuotaPill = { key: string; label: string; percent: number | null };
/** The entry closest to running out: what a pill with room for one entry shows. */
function tightestPill(pills: QuotaPill[]): QuotaPill | undefined {
  return pills.reduce<QuotaPill | undefined>((tightest, pill) => (
    pill.percent !== null && (!tightest || tightest.percent === null || pill.percent < tightest.percent) ? pill : tightest ?? pill
  ), undefined);
}
/** Used by AgentConnections. Guards identity across slow quota responses and keeps unavailable values distinct from zero. */
export function AccountQuota({
  id,
  embedded = false,
  floating = false,
  headerSlot = null,
  showUtilities = !embedded,
  compactOnOverlay = false,
}: {
  id?: string;
  embedded?: boolean;
  /**
   * Desktop chat: one line in the workspace header that opens the card below it, or, when the user
   * chose so, the card floating over the transcript's top-right corner. Never a full-width bar.
   */
  floating?: boolean;
  /** Desktop chat: the header element the one-line form goes into. */
  headerSlot?: HTMLElement | null;
  showUtilities?: boolean;
  /** Desktop chat: automatically folds the floating card into its pill while a side drawer narrows the pane. */
  compactOnOverlay?: boolean;
}) {
  const { settings: uiAppearance } = useUiAppearance();
  const inHeader = floating && (uiAppearance.quotaWidgetMode === 'auto' || uiAppearance.quotaWidgetMode === 'compact');
  // Not shown anywhere, so there is nothing to ask the provider for.
  const isHidden = floating && uiAppearance.quotaWidgetMode === 'hidden';
  // Whether the card under the header line is open. Not stored: a page always starts with the one line.
  const [isCardOpen, setIsCardOpen] = useState(false);
  // Set on the first opening. From then on the card is only hidden, as the dialogs of its buttons live inside it.
  const [hasOpenedCard, setHasOpenedCard] = useState(false);
  const headerPillRef = useRef<HTMLButtonElement>(null);
  const closeCard = useCallback(() => setIsCardOpen(false), []);
  const { panelRef: headerCardRef, style: headerCardStyle } = useAnchoredPanel({
    isOpen: inHeader && isCardOpen,
    onClose: closeCard,
    anchorRef: headerPillRef,
    width: 272,
    align: 'left',
  });
  // Keep the user’s compact quota preference across refreshes and account switches.
  const [collapsed, setCollapsed] = useState(() => { try { return localStorage.getItem('account-quota-collapsed') === 'true'; } catch { return false; } });
  // Temporary compact fold while a side drawer is open so the expanded card does not cover the narrowed transcript.
  const [prevCompactOnOverlay, setPrevCompactOnOverlay] = useState(compactOnOverlay);
  const [autoCollapsed, setAutoCollapsed] = useState(() => Boolean(compactOnOverlay));
  if (prevCompactOnOverlay !== compactOnOverlay) {
    setPrevCompactOnOverlay(compactOnOverlay);
    setAutoCollapsed(Boolean(compactOnOverlay));
  }
  const [prevQuotaMode, setPrevQuotaMode] = useState(uiAppearance.quotaWidgetMode);
  if (prevQuotaMode !== uiAppearance.quotaWidgetMode) {
    setPrevQuotaMode(uiAppearance.quotaWidgetMode);
    if (uiAppearance.quotaWidgetMode === 'expanded') {
      setCollapsed(false);
      setAutoCollapsed(false);
    }
  }
  const toggleCollapsed = () => setCollapsed(value => { const next = !value; try { localStorage.setItem('account-quota-collapsed', String(next)); } catch { /* Storage may be disabled. */ } return next; });
  const isFloatingCollapsed = collapsed || autoCollapsed;
  const toggleFloatingCollapsed = () => {
    if (isFloatingCollapsed) {
      setAutoCollapsed(false);
      setCollapsed(false);
      try { localStorage.setItem('account-quota-collapsed', 'false'); } catch { /* Storage may be disabled. */ }
    } else {
      setAutoCollapsed(false);
      setCollapsed(true);
      try { localStorage.setItem('account-quota-collapsed', 'true'); } catch { /* Storage may be disabled. */ }
    }
  };
  // Every snapshot carries the identity it was measured for.
  const [quota, setQuota] = useState<Quota | null>(null);
  // Manual refresh asks the native CLI; ordinary refresh can use its recent snapshot.
  const [revision, setRevision] = useState(0);
  // Disable duplicate refreshes while the current request is pending.
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!id || isHidden) return;
    let cancelled = false, inflight = false;
    const refresh = async (force: boolean) => {
      if (inflight) return; inflight = true; setBusy(true);
      try { const result = await readApiJson<Quota>(await api.agentConnections.quota(id, force)); if (!cancelled && result.connectionId === id) setQuota(result); }
      catch (error) { if (!cancelled) setQuota({ connectionId: id, status: 'unavailable', windows: [], reason: error instanceof Error ? error.message : '额度读取失败' }); }
      finally { inflight = false; if (!cancelled) setBusy(false); }
    };
    void refresh(revision > 0); const timer = setInterval(() => { if (!document.hidden) void refresh(false); }, 60000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [id, isHidden, revision]);
  const current = quota?.connectionId === id ? quota : null;
  const authExpired = Boolean(current && (current.status === 'auth_expired' || current.authExpired));
  const managed = !authExpired && isManagedQuota(current);
  // Group only windows returned for this account; Argon entitlement is never inferred.
  const groups = new Map<string, NonNullable<typeof current>['windows']>();
  if (id?.startsWith('antigravity:') && !managed && !authExpired) for (const window of current?.windows || []) {
    const name = window.model || window.bucket;
    groups.set(name, [...(groups.get(name) || []), window]);
  }
  const groupName = (name: string) => /^Gemini Models$/i.test(name)
    ? 'Gemini 模型'
    : /^Claude and GPT models$/i.test(name)
      ? 'Claude 与 GPT 模型'
      : /^Third-Party Models$/i.test(name)
        ? '第三方模型'
        : name;
  const order = (type?: string) => type === 'weekly' ? 0 : type === 'five_hour' ? 1 : 2;
  const windowLabel = (window: QuotaWindowData) => window.bucket + (window.minutes ? ` · ${window.minutes >= 1440 ? window.minutes / 1440 + ' 天' : window.minutes / 60 + ' 小时'}` : '');
  const renderManagedList = (compactList: boolean) => (
    <div aria-label="组织管理配额说明" className={compactList ? 'mt-1.5 space-y-1.5 border-t border-border/60 pt-2' : 'space-y-2'}>
      {(current?.windows || []).map((window, index) => (
        <div
          key={`${window.model || window.bucket}-${index}`}
          title={window.description || window.note || window.bucket}
          className={compactList ? 'rounded-lg bg-muted/45 px-2.5 py-1.5' : 'rounded-xl border border-border/70 bg-background px-3 py-2'}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-foreground/90">{groupName(window.model || window.bucket)}</span>
            <span className={window.included === false
              ? 'shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground'
              : 'shrink-0 rounded-full bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-400'}>
              {window.bucket}
            </span>
          </div>
          {window.note && <p className="mt-1 text-[11px] leading-4 text-muted-foreground">{window.note}</p>}
        </div>
      ))}
      {!current?.windows.length && (
        <p role="status" className="rounded-lg bg-muted/45 px-2.5 py-2 text-[11px] leading-4 text-muted-foreground">
          {current?.reason || '企业/团队共享配额由管理员统一管理，无个人百分比重置窗口。'}
        </p>
      )}
    </div>
  );
  if (floating) {
    if (isHidden) return null;
    const refresh = () => setRevision(value => value + 1);
    // One entry per agy group (its tightest window) keeps the line short; other providers show every window.
    const pills: QuotaPill[] = groups.size
      ? [...groups].map(([name, windows]) => {
        const known = windows.map(window => window.remainingPercent).filter((value): value is number => typeof value === 'number');
        return { key: name, label: /gemini/i.test(name) ? 'Gemini' : /claude/i.test(name) ? 'Claude/GPT' : groupName(name), percent: known.length ? Math.min(...known) : null };
      })
      : (current?.windows || []).map((window, index) => ({ key: `${window.bucket}-${index}`, label: shortWindowLabel(window), percent: window.remainingPercent }));
    const tightest = tightestPill(pills);
    const pillTitle = current?.checkedAt ? `剩余额度 · 更新于 ${new Date(current.checkedAt).toLocaleTimeString()}` : '剩余额度';
    const pillStatus = authExpired ? (
      <span className="flex shrink-0 items-center gap-1.5">
        <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500" />
        <span className="text-amber-700 dark:text-amber-400">授权已失效</span>
      </span>
    ) : managed ? (
      <span className="flex shrink-0 items-center gap-1.5">
        <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" />
        <span className="text-[10.5px] font-medium text-muted-foreground">Gemini</span>
        <span className="text-emerald-700 dark:text-emerald-400">{managedBadgeLabel(current?.planType)}</span>
      </span>
    ) : null;
    const hasActions = showUtilities || Boolean(id?.startsWith('codex:') || id?.startsWith('claude:'));
    const renderCard = (onFold: () => void) => <>
      <div className="flex items-center gap-1.5">
        <strong className="shrink-0 text-[13px] font-semibold text-foreground">剩余额度</strong>
        {current?.planType && <span className="min-w-0 truncate rounded-full bg-primary/10 px-2 py-0.5 text-[10.5px] font-medium text-primary">{current.planType}</span>}
        <span className="flex-1" />
        <button type="button" disabled={busy || !id} aria-label="刷新额度" title="刷新额度" onClick={refresh}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground disabled:opacity-50">
          <RefreshCw aria-hidden="true" className={`h-3.5 w-3.5 ${busy ? 'animate-spin' : ''}`} />
        </button>
        <button type="button" aria-expanded aria-label="收起账号额度" title="收起" onClick={onFold}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground">
          <ChevronUp aria-hidden="true" className="h-4 w-4" />
        </button>
      </div>
      {authExpired && (
        <p role="alert" className="mt-2 rounded-lg border border-amber-500/35 bg-amber-500/10 px-2.5 py-2 font-medium text-amber-700 dark:text-amber-400">
          {current?.reason || '授权已失效，请重新登录'}
        </p>
      )}
      {!authExpired && managed && renderManagedList(true)}
      {!authExpired && !managed && groups.size > 0 && <div className="mt-1.5 divide-y divide-border/60 border-t border-border/60" aria-label="agy 模型额度分组">
        {[...groups].map(([name, windows]) => <section key={name} className="pt-2">
          <h3 className="text-[10.5px] font-medium text-muted-foreground">{groupName(name)}</h3>
          {[...windows].sort((a, b) => order(a.type) - order(b.type)).map((window, index) => <QuotaWindow key={index} compact
            label={window.type === 'weekly' ? '每周' : window.type === 'five_hour' ? '5 小时' : window.type === 'daily' ? '每日' : window.bucket}
            remainingPercent={window.remainingPercent} resetsAt={window.resetsAt} />)}
        </section>)}
      </div>}
      {!authExpired && !managed && !groups.size && Boolean(current?.windows.length) && <div className="mt-1.5 divide-y divide-border/60 border-t border-border/60">
        {current?.windows.map((window, index) => <QuotaWindow key={`${window.bucket}-${index}`} compact label={windowLabel(window)} remainingPercent={window.remainingPercent} resetsAt={window.resetsAt} />)}
      </div>}
      {!authExpired && !managed && !current?.windows.length && <p role="status" className="mt-2 rounded-lg bg-muted/50 px-2.5 py-2 text-muted-foreground">{current?.reason || (busy ? '正在读取原生额度…' : '请选择账号')}</p>}
      {!authExpired && current?.overageBalance && (
        <AccountBalanceToggle
          balance={current.overageBalance}
          compact
          onUpdated={next => setQuota(prev => (prev && prev.connectionId === id ? { ...prev, overageBalance: next } : prev))}
        />
      )}
      {/* Normalizes the shared buttons to one chip size; flex-auto (content basis) lets a long reset label wrap to its own full-width row. */}
      {hasActions && <div
        data-testid="floating-quota-actions"
        className="mt-1 flex flex-wrap gap-1.5 border-t border-border/60 pt-2.5 [&>button]:h-7 [&>button]:flex-auto [&>button]:justify-center [&>button]:whitespace-nowrap [&>button]:rounded-lg [&>button]:border-border/70 [&>button]:bg-background [&>button]:px-2 [&>button]:text-[11px] [&>button]:font-medium"
      >
        {showUtilities && <EgressButton connectionId={id} />}
        {showUtilities && <MonitorButton />}
        {id?.startsWith('codex:') && <CodexResetButton connectionId={id.slice(6)} credits={current?.resetCredits} onReset={refresh} />}
        {id?.startsWith('claude:') && <ClaudeResetButton accountId={id.slice(7)} revision={revision} onReset={refresh} />}
      </div>}
      {(current?.checkedAt || current?.dashboardUrl) && <div className="mt-2 flex items-center justify-between gap-2 text-[10.5px] text-muted-foreground">
        {current?.dashboardUrl && ALLOWED_DASHBOARD_URLS.has(current.dashboardUrl)
          ? <a href={current.dashboardUrl} target="_blank" rel="noopener noreferrer" className="font-medium text-primary underline underline-offset-2">{dashboardLinkLabel(current.dashboardUrl)}</a>
          : <span />}
        {current?.checkedAt && <time dateTime={new Date(current.checkedAt).toISOString()} title={current.source}>更新于 {new Date(current.checkedAt).toLocaleTimeString()}</time>}
      </div>}
    </>;
    if (inHeader) {
      const headerPillText = authExpired ? '授权已失效' : managed
        ? managedBadgeLabel(current?.planType)
        : pills.map(pill => `${pill.label} ${pill.percent === null ? '未知' : `${pill.percent}%`}`).join('，');
      const headerPill = <>
        <button
          ref={headerPillRef}
          type="button"
          aria-haspopup="dialog"
          aria-expanded={isCardOpen}
          aria-label={`账号额度${headerPillText ? `：${headerPillText}` : ''}`}
          aria-busy={busy}
          title={pillTitle}
          onClick={() => { setHasOpenedCard(true); setIsCardOpen(value => !value); }}
          className={`flex h-8 shrink-0 items-center gap-2.5 whitespace-nowrap rounded-lg px-2 text-xs font-semibold transition-colors ${isCardOpen ? 'bg-accent' : 'hover:bg-accent/60'}`}
        >
          {pillStatus ?? (pills.length ? pills
            .filter(pill => uiAppearance.quotaWidgetMode === 'auto' || pill === tightest)
            .map(pill => (
              // A narrow header keeps the entry that runs out first.
              <span key={pill.key} className={`flex items-center gap-1 ${pill === tightest ? '' : 'workspace-header-wide'}`}>
                <span className="text-[11px] font-medium text-muted-foreground">{pill.label}</span>
                <span className={`tabular-nums ${quotaTone(pill.percent).text}`}>{pill.percent === null ? '—' : `${pill.percent}%`}</span>
              </span>
            )) : <span className="font-medium text-muted-foreground">额度</span>)}
        </button>
        {hasOpenedCard && createPortal(
          <section
            ref={headerCardRef}
            aria-label="当前账号额度"
            aria-busy={busy}
            hidden={!isCardOpen}
            data-escape-layer={isCardOpen ? '' : undefined}
            style={headerCardStyle}
            className="fixed z-[70] overflow-y-auto overscroll-contain rounded-2xl border border-border/70 bg-popover px-3 pb-2.5 pt-2 text-xs text-popover-foreground shadow-[0_14px_36px_-16px_rgba(0,0,0,0.32)]"
          >
            {renderCard(closeCard)}
          </section>,
          document.body,
        )}
      </>;
      return headerSlot ? createPortal(headerPill, headerSlot) : null;
    }
    // Parked inside the transcript column; the inset clears classic desktop scrollbars.
    const shell = 'absolute right-6 top-full z-20 mt-3 max-w-[calc(100%-2.5rem)] border border-border/70 bg-background/92 text-xs shadow-[0_14px_36px_-16px_rgba(0,0,0,0.32)] backdrop-blur-md';
    if (isFloatingCollapsed) {
      return <button
        type="button"
        aria-expanded={false}
        aria-label="展开账号额度"
        aria-busy={busy}
        title={pillTitle}
        onClick={toggleFloatingCollapsed}
        className={`${shell} flex h-8 items-center gap-2 overflow-hidden rounded-full pl-3 pr-1.5 font-semibold transition-colors hover:bg-background`}
      >
        <span className="scrollbar-hide flex min-w-0 items-center gap-2.5 overflow-x-auto whitespace-nowrap">
          {pillStatus ?? (pills.length ? pills.map(pill => {
            const tone = quotaTone(pill.percent);
            return <span key={pill.key} className="flex shrink-0 items-center gap-1.5">
              <span className="text-[10.5px] font-medium text-muted-foreground">{pill.label}</span>
              <span className={`tabular-nums ${tone.text}`}>{pill.percent === null ? '—' : `${pill.percent}%`}</span>
              <span aria-hidden="true" className="h-1 w-7 overflow-hidden rounded-full bg-muted"><span className={`block h-full rounded-full ${tone.fill}`} style={{ width: pill.percent === null ? '100%' : `${pill.percent}%` }} /></span>
            </span>;
          }) : <span className="font-medium text-muted-foreground">剩余额度</span>)}
        </span>
        <ChevronDown aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      </button>;
    }
    return <section aria-label="当前账号额度" aria-busy={busy} className={`${shell} max-h-[min(70vh,calc(100vh-11rem))] w-64 overflow-y-auto overscroll-contain rounded-2xl px-3 pb-2.5 pt-2`}>
      {renderCard(toggleFloatingCollapsed)}
    </section>;
  }
  if (embedded) {
    const hasProviderReset = Boolean(id?.startsWith('codex:') || id?.startsWith('claude:'));
    return (
      <div
        className="space-y-3 rounded-2xl border border-border/55 bg-card/85 p-3.5 text-xs shadow-sm"
        aria-label="当前账号额度"
        aria-busy={busy}
      >
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              aria-expanded={!collapsed}
              aria-label={collapsed ? '展开账号额度' : '收起账号额度'}
              onClick={toggleCollapsed}
              className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden text-left"
            >
              <strong className="shrink-0 text-[13px] font-semibold text-foreground">剩余额度</strong>
              {current?.planType && (
                <span className="min-w-0 truncate rounded-full bg-primary/10 px-2 py-0.5 text-[10.5px] font-medium text-primary">
                  {current.planType}
                </span>
              )}
              <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-muted/70 px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                {collapsed ? '展开' : '收起'}
                <ChevronDown
                  className={`h-3 w-3 transition-transform duration-200 ${collapsed ? '' : 'rotate-180'}`}
                  aria-hidden="true"
                />
              </span>
            </button>

            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                disabled={busy || !id}
                aria-label="刷新额度"
                className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full border border-border/70 bg-background px-2.5 text-[11px] font-medium text-foreground/85 transition-colors active:scale-95 hover:bg-muted/60 disabled:opacity-50"
                onClick={() => setRevision(value => value + 1)}
              >
                <RefreshCw className={`h-3 w-3 ${busy ? 'animate-spin' : ''}`} aria-hidden="true" />
                <span>刷新</span>
              </button>
              {showUtilities && <EgressButton connectionId={id} />}
              {showUtilities && <MonitorButton />}
            </div>
          </div>

          {hasProviderReset && (
            <div
              className="flex flex-wrap items-center justify-between gap-x-2.5 gap-y-1.5 border-t border-border/45 pt-2"
              data-testid="embedded-quota-actions"
            >
              {id?.startsWith('codex:') && (
                <CodexResetButton
                  connectionId={id.slice(6)}
                  credits={current?.resetCredits}
                  onReset={() => setRevision(value => value + 1)}
                  embedded
                />
              )}
              {id?.startsWith('claude:') && (
                <ClaudeResetButton
                  accountId={id.slice(7)}
                  revision={revision}
                  onReset={() => setRevision(value => value + 1)}
                  embedded
                />
              )}
            </div>
          )}
        </div>

        {!collapsed && (
          <div className="space-y-2.5">
            {authExpired && (
              <p className="rounded-xl border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs font-medium text-amber-700 dark:text-amber-400" role="alert">
                {current?.reason || '授权已失效，请重新登录'}
              </p>
            )}
            {!authExpired && managed && renderManagedList(false)}
            {!authExpired && !managed && groups.size > 0 && (
              <div className="space-y-2.5" aria-label="agy 模型额度分组">
                {[...groups].map(([name, windows]) => (
                  <section key={name} className="space-y-1.5">
                    <h3 className="px-0.5 text-[11px] font-medium text-muted-foreground">{groupName(name)}</h3>
                    <div className={windows.length > 1 ? 'grid grid-cols-2 gap-2' : 'grid grid-cols-1 gap-2'}>
                      {[...windows]
                        .sort((a, b) => order(a.type) - order(b.type))
                        .map((window, index) => (
                          <QuotaWindow
                            key={index}
                            label={
                              window.type === 'weekly'
                                ? '每周配额剩余'
                                : window.type === 'five_hour'
                                  ? '5 小时配额剩余'
                                  : window.type === 'daily'
                                    ? '每日配额剩余'
                                    : window.bucket
                            }
                            remainingPercent={window.remainingPercent}
                            resetsAt={window.resetsAt}
                          />
                        ))}
                    </div>
                  </section>
                ))}
              </div>
            )}

            {!authExpired && !managed && !groups.size && Boolean(current?.windows.length) && (
              <div className={current && current.windows.length > 1 ? 'grid grid-cols-2 gap-2' : 'grid grid-cols-1 gap-2'}>
                {current?.windows.map((window, index) => (
                  <QuotaWindow
                    key={`${window.bucket}-${index}`}
                    label={
                      window.bucket +
                      (window.minutes
                        ? ` · ${window.minutes >= 1440 ? window.minutes / 1440 + ' 天' : window.minutes / 60 + ' 小时'}`
                        : '')
                    }
                    remainingPercent={window.remainingPercent}
                    resetsAt={window.resetsAt}
                  />
                ))}
              </div>
            )}

            {!authExpired && !managed && !current?.windows.length && (
              <p className="rounded-xl bg-muted/40 px-3 py-2 text-xs text-muted-foreground" role="status">
                {current?.reason || (busy ? '正在读取原生额度…' : '请选择账号')}
              </p>
            )}

            {!authExpired && current?.overageBalance && (
              <AccountBalanceToggle
                balance={current.overageBalance}
                onUpdated={next => setQuota(prev => (prev && prev.connectionId === id ? { ...prev, overageBalance: next } : prev))}
              />
            )}

            {(current?.dashboardUrl || current?.checkedAt) && (
              <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-[11px] text-muted-foreground">
                {current?.checkedAt ? (
                  <time dateTime={new Date(current.checkedAt).toISOString()} title={current.source}>
                    更新于 {new Date(current.checkedAt).toLocaleTimeString()}
                  </time>
                ) : <span />}
                {current?.dashboardUrl &&
                  ALLOWED_DASHBOARD_URLS.has(current.dashboardUrl) && (
                    <a
                      href={current.dashboardUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="font-medium text-primary underline"
                    >
                      {dashboardLinkLabel(current.dashboardUrl)}
                    </a>
                  )}
              </div>
            )}
          </div>
        )}
      </div>
    );
  }

  return <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 border-b border-border bg-muted/30 px-2.5 py-1.5 text-xs sm:px-3 sm:py-2" aria-label="当前账号额度" aria-busy={busy}>
    <div className="flex w-full flex-wrap items-center gap-1.5 sm:gap-2">
      <strong className="shrink-0 text-xs">剩余额度{current?.planType ? ' · ' + current.planType : ''}</strong>
      <button type="button" aria-expanded={!collapsed} aria-label={collapsed ? '展开账号额度' : '收起账号额度'} className="h-7 shrink-0 rounded-md border border-border bg-background px-2 text-[11px] font-medium hover:bg-muted/60 sm:text-xs" onClick={toggleCollapsed}>{collapsed ? '展开 ▾' : '收起 ▴'}</button>
      {!collapsed && current?.checkedAt && <time className="hidden text-[11px] text-muted-foreground sm:inline" dateTime={new Date(current.checkedAt).toISOString()} title={current.source}>更新于 {new Date(current.checkedAt).toLocaleTimeString()}</time>}
      <div className="ml-auto flex flex-wrap items-center justify-end gap-1.5">
        <button type="button" disabled={busy || !id} className="h-7 shrink-0 rounded-md border border-border bg-background px-2 text-[11px] font-medium hover:bg-muted/60 disabled:opacity-50 sm:text-xs" onClick={() => setRevision(value => value + 1)}>刷新额度</button>
        {showUtilities && <EgressButton connectionId={id} />}
        {id?.startsWith('codex:') && <CodexResetButton connectionId={id.slice(6)} credits={current?.resetCredits} onReset={() => setRevision(value => value + 1)} />}
        {id?.startsWith('claude:') && <ClaudeResetButton accountId={id.slice(7)} revision={revision} onReset={() => setRevision(value => value + 1)} />}
        {showUtilities && <MonitorButton />}
      </div>
    </div>
    {!collapsed && <>
    {authExpired && <p role="alert" className="w-full rounded-md border border-amber-500/35 bg-amber-500/10 px-2.5 py-1.5 font-medium text-amber-700 dark:text-amber-400">{current?.reason || '授权已失效，请重新登录'}</p>}
    {!authExpired && managed && <div className="w-full">{renderManagedList(false)}</div>}
    {!authExpired && !managed && groups.size > 0 && <div className="flex w-full min-w-0 max-w-full snap-x gap-2 overflow-x-auto pb-0.5 sm:gap-3" aria-label="agy 模型额度分组">
      {[...groups].map(([name, windows]) => <section key={name} className="min-w-[17.5rem] flex-1 snap-start space-y-1 sm:min-w-[14rem] sm:space-y-1.5">
        <h3 className="px-0.5 text-[11px] font-medium text-muted-foreground sm:text-xs">{groupName(name)}</h3>
        <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-1">
          {[...windows].sort((a, b) => order(a.type) - order(b.type)).map((window, index) => <QuotaWindow key={index}
            label={window.type === 'weekly' ? '每周配额剩余' : window.type === 'five_hour' ? '5 小时配额剩余' : window.type === 'daily' ? '每日配额剩余' : window.bucket}
            remainingPercent={window.remainingPercent} resetsAt={window.resetsAt} />)}
        </div>
      </section>)}
    </div>}
    {!authExpired && !managed && !groups.size && Boolean(current?.windows.length) && <div className="grid w-full min-w-0 grid-cols-2 gap-1.5 sm:gap-2">
      {current?.windows.map((window, index) => <QuotaWindow key={`${window.bucket}-${index}`}
        label={window.bucket + (window.minutes ? ` · ${window.minutes >= 1440 ? window.minutes / 1440 + ' 天' : window.minutes / 60 + ' 小时'}` : '')}
        remainingPercent={window.remainingPercent} resetsAt={window.resetsAt} />)}
    </div>}
    {!authExpired && !managed && !current?.windows.length && <span className="text-muted-foreground" role="status">{current?.reason || (busy ? '正在读取原生额度…' : '请选择账号')}</span>}
    {!authExpired && current?.overageBalance && (
      <AccountBalanceToggle
        balance={current.overageBalance}
        onUpdated={next => setQuota(prev => (prev && prev.connectionId === id ? { ...prev, overageBalance: next } : prev))}
      />
    )}
    {current?.dashboardUrl && ALLOWED_DASHBOARD_URLS.has(current.dashboardUrl) && <a href={current.dashboardUrl} target="_blank" rel="noopener noreferrer" className="text-primary underline">{dashboardLinkLabel(current.dashboardUrl)}</a>}
    {current?.checkedAt && <time className="text-[10.5px] text-muted-foreground sm:hidden" dateTime={new Date(current.checkedAt).toISOString()} title={current.source}>更新于 {new Date(current.checkedAt).toLocaleTimeString()}</time>}
    </>}
  </div>;
}
