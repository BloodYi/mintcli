import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, ChevronLeft, ChevronRight, Lock, Plus, RefreshCw, Settings2, ShieldAlert } from 'lucide-react';

import { Button, LLMProviderLogo } from '@/shared/ui';
import type { AgentConnectionChoice, AgentConnectionsCatalog } from '@/shared/types';
import { cn, formatCompactAccountLabel } from '@/shared/utils';
import { groupConnectionsByKind, providerIconBadgeClass, shouldInlineAccountBadge } from '@/modules/agent-connections/accountGroups';
import {
  isAuthExpiredSnapshot,
  isQuotaSupportedKind,
  summarizeGroupQuota,
  useShowSwitcherQuota,
  useSwitcherQuotas,
} from '@/modules/agent-connections/switcherQuota';
import { AccountQuotaInline, SwitcherQuotaToggle } from '@/modules/agent-connections/SwitcherQuotaUi';

type DesktopAccountSwitcherProps = {
  connections: AgentConnectionChoice[];
  active: AgentConnectionChoice | undefined;
  /** Kind → short provider label (Codex, Claude, agy…), shared with the account manager. */
  kindLabels: Record<string, string>;
  /** Item label suffix for API accounts (which agent they drive). */
  agentLabel: (item: AgentConnectionChoice) => string;
  /** True while a reply runs or a switch is pending; switching is refused then. */
  locked: boolean;
  /** Latest switch/manager feedback or catalog warning, shown in the menu header. */
  status: string;
  /** When plan tiers were last re-checked (first open of the day, or the refresh item). */
  entitlementCheck?: AgentConnectionsCatalog['entitlementCheck'];
  /** True while a manual entitlement refresh is running. */
  refreshing: boolean;
  onSelect: (id: string) => void;
  onManage: (item?: AgentConnectionChoice) => void;
  onAddForKind?: (kind?: string) => void;
  onRefreshEntitlements: () => void;
};

type PortalPosition = {
  top: number;
  left: number;
  maxHeight: number;
};

const MENU_WIDTH = 344;
const MENU_WIDTH_WITH_QUOTA = 368;

/** "今天 03:58" / "12-10 21:04" for the entitlement check line. */
function formatCheckTime(at: number): string {
  const date = new Date(at);
  const time = date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  return date.toDateString() === new Date().toDateString()
    ? `今天 ${time}`
    : `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${time}`;
}

/**
 * Used by the agent-connections module's AgentConnections in the desktop chat header: a compact chip with the active
 * account that opens a multi-page popover. Each provider (agy, Codex, Claude, …) lives in its own dedicated page
 * that opens on click, with quick lateral tabs between provider pages and an overview home view.
 */
export function DesktopAccountSwitcher({
  connections,
  active,
  kindLabels,
  agentLabel,
  locked,
  status,
  entitlementCheck,
  refreshing,
  onSelect,
  onManage,
  onAddForKind,
  onRefreshEntitlements,
}: DesktopAccountSwitcherProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [activeKind, setActiveKind] = useState<string | null>(null);
  const [navDirection, setNavDirection] = useState<'root' | 'forward' | 'back'>('root');
  const [portalPosition, setPortalPosition] = useState<PortalPosition | null>(null);
  const [showQuota, setShowQuota] = useShowSwitcherQuota();

  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const restoreFocusRef = useRef(false);
  const focusMenuOnOpenRef = useRef(false);
  const wasOpenRef = useRef(false);
  const menuId = useId();

  const usable = useMemo(
    () => connections.filter(item => item.authorized || item.id === active?.id),
    [connections, active?.id],
  );
  const pendingCount = connections.length - usable.length;
  const verifyCount = useMemo(
    () => usable.filter(item => item.verification?.required).length,
    [usable],
  );
  const groups = useMemo(
    () => groupConnectionsByKind(usable, active, kindLabels),
    [usable, active, kindLabels],
  );
  const currentGroup = useMemo(
    () => (activeKind ? groups.find(group => group.kind === activeKind) ?? null : null),
    [activeKind, groups],
  );
  const hasQuotaSupportedAccount = useMemo(
    () => usable.some(item => isQuotaSupportedKind(item.kind)),
    [usable],
  );
  const {
    quotas,
    loading: quotasLoading,
    refreshing: quotasRefreshing,
    progress: quotasProgress,
    now: quotaNow,
    refresh: refreshQuotas,
  } = useSwitcherQuotas(isOpen && showQuota && hasQuotaSupportedAccount);

  const closeMenu = useCallback((restoreFocus = false) => {
    restoreFocusRef.current = restoreFocus;
    setIsOpen(false);
    setPortalPosition(null);
    setActiveKind(null);
    setNavDirection('root');
  }, []);

  const openProviderPage = useCallback((kind: string) => {
    setNavDirection('forward');
    setActiveKind(kind);
  }, []);

  const returnToOverview = useCallback(() => {
    setNavDirection('back');
    setActiveKind(null);
  }, []);

  useEffect(() => {
    if (!isOpen) return;

    const handleOutsideClick = (event: MouseEvent) => {
      const target = event.target as Node;
      if (
        rootRef.current
        && !rootRef.current.contains(target)
        && !menuRef.current?.contains(target)
      ) {
        closeMenu(false);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        closeMenu(true);
        return;
      }
      if ((event.key === 'Backspace' || event.key === 'ArrowLeft') && activeKind) {
        const target = event.target as HTMLElement | null;
        if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) {
          return;
        }
        event.preventDefault();
        returnToOverview();
      }
    };

    document.addEventListener('mousedown', handleOutsideClick);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleOutsideClick);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen, activeKind, closeMenu, returnToOverview]);

  useEffect(() => {
    if (!isOpen) return;

    const closeOnViewportChange = (event: Event) => {
      if (event.type === 'scroll' && event.target instanceof Node && menuRef.current?.contains(event.target)) {
        return;
      }
      closeMenu(false);
    };
    window.addEventListener('resize', closeOnViewportChange);
    window.addEventListener('scroll', closeOnViewportChange, true);
    return () => {
      window.removeEventListener('resize', closeOnViewportChange);
      window.removeEventListener('scroll', closeOnViewportChange, true);
    };
  }, [isOpen, closeMenu]);

  useEffect(() => {
    if (isOpen) {
      wasOpenRef.current = true;
      if (focusMenuOnOpenRef.current) {
        const menu = menuRef.current;
        const firstItem = menu?.querySelector<HTMLButtonElement>('[role="menuitem"]:not([disabled])');
        (firstItem ?? menu)?.focus();
      }
      return;
    }

    if (wasOpenRef.current) {
      wasOpenRef.current = false;
      if (restoreFocusRef.current) {
        triggerRef.current?.focus();
      }
      restoreFocusRef.current = false;
    }
  }, [isOpen]);

  const toggleMenu = () => {
    if (isOpen) {
      closeMenu(false);
      return;
    }

    if (triggerRef.current) {
      const rect = triggerRef.current.getBoundingClientRect();
      const viewportHeight = window.innerHeight || 800;
      const viewportWidth = window.innerWidth || 1280;
      const targetWidth = showQuota && hasQuotaSupportedAccount ? MENU_WIDTH_WITH_QUOTA : MENU_WIDTH;
      const clampedWidth = Math.min(targetWidth, viewportWidth - 16);
      const spaceBelow = viewportHeight - rect.bottom - 12;
      const spaceAbove = rect.top - 12;
      const openAbove = spaceBelow < 260 && spaceAbove > spaceBelow;
      const maxHeight = Math.min(540, Math.max(220, openAbove ? spaceAbove : spaceBelow));
      const top = openAbove ? Math.max(8, rect.top - maxHeight - 8) : rect.bottom + 8;
      const left = Math.max(8, Math.min(rect.left, viewportWidth - clampedWidth - 8));
      setPortalPosition({ top, left, maxHeight });
    }
    setActiveKind(null);
    setNavDirection('root');
    setIsOpen(true);
  };

  const handleAccountSelect = (item: AgentConnectionChoice) => {
    const isActive = item.id === active?.id;
    const blocked = Boolean(item.verification?.blocked);
    if (isActive || (locked && !isActive)) return;
    closeMenu(true);
    if (blocked) {
      onManage(item);
      return;
    }
    onSelect(item.id);
  };

  const handleManage = (item?: AgentConnectionChoice) => {
    closeMenu(true);
    onManage(item);
  };

  const handleAdd = (kind?: string) => {
    closeMenu(true);
    if (onAddForKind) onAddForKind(kind);
    else onManage();
  };

  const activeEmail = active?.email && active.email !== active.name ? active.email : '';
  const activeKindLabel = active ? (kindLabels[active.kind] || active.kind) : '';
  const title = active
    ? [activeKindLabel, active.name, activeEmail, active.subscriptionTier].filter(Boolean).join(' · ')
    : '请添加或选择账号';

  const manageSuffix = [
    pendingCount > 0 ? `${pendingCount} 个待登录` : '',
    verifyCount > 0 ? `${verifyCount} 个需验证` : '',
  ]
    .filter(Boolean)
    .join('，')
    .replace(/^(.+)$/, '（$1）');

  const checkSubtitle = entitlementCheck
    ? `上次检查：${formatCheckTime(entitlementCheck.checkedAt)}${entitlementCheck.trigger === 'daily' ? '（每日首次打开）' : ''}`
    : '每天首次打开时自动检查';

  const pageAnimClass = navDirection === 'forward'
    ? 'account-page-forward'
    : navDirection === 'back'
      ? 'account-page-back'
      : '';

  const activeMenuWidth = showQuota && hasQuotaSupportedAccount ? MENU_WIDTH_WITH_QUOTA : MENU_WIDTH;
  const clampedMenuLeft = portalPosition
    ? Math.max(
        8,
        Math.min(
          portalPosition.left,
          (typeof window !== 'undefined' ? window.innerWidth || 1280 : 1280)
            - Math.min(activeMenuWidth, (typeof window !== 'undefined' ? window.innerWidth || 1280 : 1280) - 16)
            - 8,
        ),
      )
    : 8;

  const menu = isOpen && portalPosition && (
    <div
      ref={menuRef}
      id={menuId}
      role="menu"
      aria-label={currentGroup ? `${currentGroup.label} 账号列表` : '切换账号'}
      tabIndex={-1}
      data-escape-layer
      className={cn(
        'account-popover-enter fixed z-[70] flex max-w-[calc(100vw-16px)] flex-col overflow-hidden overscroll-contain',
        showQuota && hasQuotaSupportedAccount ? 'w-[368px]' : 'w-[344px]',
        'rounded-2xl border border-border/80 bg-popover text-popover-foreground',
        'shadow-[0_14px_42px_-10px_rgba(0,0,0,0.16),0_4px_14px_-4px_rgba(0,0,0,0.08)]',
        'dark:shadow-[0_18px_48px_-8px_rgba(0,0,0,0.55),0_0_0_1px_rgba(255,255,255,0.06)]',
      )}
      style={{
        top: portalPosition.top,
        left: clampedMenuLeft,
        maxHeight: portalPosition.maxHeight,
      }}
    >
      {currentGroup ? (
        <div key={`page-${currentGroup.kind}`} className={cn('flex min-h-0 flex-1 flex-col', pageAnimClass)}>
          {/* Provider page header */}
          <div className="shrink-0 border-b border-border/70 bg-muted/25 px-2.5 pb-2.5 pt-2">
            <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-1.5">
              <button
                type="button"
                aria-label="返回账号分类"
                onClick={returnToOverview}
                className="inline-flex h-7 shrink-0 justify-self-start items-center gap-0.5 rounded-lg px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
              >
                <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
                <span>返回</span>
              </button>

              <div className="flex min-w-0 items-center justify-center gap-1.5 px-1">
                <span aria-hidden="true" className="inline-flex shrink-0">
                  <LLMProviderLogo provider={currentGroup.provider} className="h-4 w-4 shrink-0" />
                </span>
                <span className="truncate text-[13.5px] font-semibold text-foreground">{currentGroup.label}</span>
                <span className="shrink-0 rounded-full bg-muted px-1.5 py-px text-[10px] font-semibold tabular-nums text-muted-foreground">
                  {currentGroup.accounts.length}
                </span>
              </div>

              <div className="flex shrink-0 items-center justify-self-end gap-1">
                {isQuotaSupportedKind(currentGroup.kind) && (
                  <SwitcherQuotaToggle checked={showQuota} onChange={setShowQuota} />
                )}
                <button
                  type="button"
                  aria-label={`添加 ${currentGroup.label} 账号`}
                  title={`添加 ${currentGroup.label} 账号`}
                  onClick={() => handleAdd(currentGroup.kind)}
                  className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            </div>

            {groups.length > 1 && (
              <div
                role="tablist"
                aria-label="切换账号平台页面"
                className="mt-2 flex items-center gap-1 overflow-x-auto rounded-xl bg-muted/70 p-1"
              >
                {groups.map((group) => {
                  const isCurrentTab = group.kind === currentGroup.kind;
                  return (
                    <button
                      key={group.kind}
                      type="button"
                      role="tab"
                      aria-selected={isCurrentTab}
                      onClick={() => {
                        if (group.kind !== currentGroup.kind) {
                          setNavDirection('forward');
                          setActiveKind(group.kind);
                        }
                      }}
                      className={cn(
                        'flex min-w-0 flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg px-2 py-1.5 text-xs font-medium transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/50',
                        isCurrentTab
                          ? 'bg-background text-foreground shadow-sm ring-1 ring-border/60'
                          : 'text-muted-foreground hover:bg-background/45 hover:text-foreground',
                      )}
                    >
                      <span aria-hidden="true" className="inline-flex shrink-0">
                        <LLMProviderLogo provider={group.provider} className="h-3.5 w-3.5 shrink-0" />
                      </span>
                      <span className="truncate">{group.label}</span>
                      <span
                        className={cn(
                          'shrink-0 text-[10px] tabular-nums',
                          isCurrentTab ? 'text-muted-foreground' : 'opacity-65',
                        )}
                      >
                        {group.accounts.length}
                      </span>
                      {group.hasActive && (
                        <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-primary" />
                      )}
                    </button>
                  );
                })}
              </div>
            )}

            {showQuota && isQuotaSupportedKind(currentGroup.kind) && (
              <div className="mt-2 flex items-center justify-between gap-2 px-1 text-[10.5px] leading-4 text-muted-foreground">
                <span className="truncate">
                  {currentGroup.kind === 'antigravity' ? '仅显示 Gemini 额度与刷新' : '额度与刷新倒计时'}
                  {quotasRefreshing && quotasProgress && quotasProgress.total > 0
                    ? ` · 刷新 ${Math.min(quotasProgress.done, quotasProgress.total)}/${quotasProgress.total}`
                    : ''}
                </span>
                <button
                  type="button"
                  aria-label="刷新列表额度"
                  title="刷新所有账号额度与状态"
                  disabled={quotasRefreshing || quotasLoading}
                  onClick={() => {
                    refreshQuotas();
                    if (currentGroup.kind === 'antigravity' && !refreshing) {
                      onRefreshEntitlements();
                    }
                  }}
                  className="inline-flex h-5 shrink-0 items-center gap-1 rounded-md px-1.5 text-[10.5px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
                >
                  <RefreshCw
                    className={cn('h-3 w-3', (quotasRefreshing || quotasLoading) && 'animate-spin text-primary')}
                    aria-hidden="true"
                  />
                  <span>刷新</span>
                </button>
              </div>
            )}

            {locked && (
              <div className="mt-2 flex items-center gap-1.5 rounded-lg bg-muted/75 px-2.5 py-1.5 text-[11px] text-muted-foreground">
                <Lock className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span>回复生成中，结束后才能切换账号</span>
              </div>
            )}
          </div>

          {/* Dedicated provider account list */}
          <div className="account-scroll min-h-0 flex-1 space-y-1 overflow-y-auto overscroll-contain p-2">
            {currentGroup.accounts.map((item) => {
              const isActive = item.id === active?.id;
              const blocked = Boolean(item.verification?.blocked);
              const expired = Boolean(item.authExpired || isAuthExpiredSnapshot(quotas[item.id]));
              const label = `${item.name}${agentLabel(item)}`;
              const badge = blocked ? '需验证' : expired ? '授权已失效' : item.subscriptionTier || undefined;
              const inlineBadge = shouldInlineAccountBadge(label, badge);
              const distinctEmail = item.email && item.email !== item.name ? item.email : '';
              const verifyNote = item.verification?.required
                ? (blocked ? 'Google 要求验证，点击去验证' : '需要 Google 验证')
                : '';
              const isDisabled = locked && !isActive;
              const hasSecondRow = Boolean(
                (!inlineBadge && badge)
                || distinctEmail
                || !item.authorized
                || verifyNote
                || isActive,
              );

              return (
                <button
                  key={item.id}
                  type="button"
                  role="menuitem"
                  disabled={isDisabled}
                  aria-current={isActive ? 'true' : undefined}
                  onClick={() => handleAccountSelect(item)}
                  className={cn(
                    'group flex w-full items-start gap-2.5 rounded-xl px-2.5 py-2.5 text-left transition-all duration-150',
                    'focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/50',
                    isActive
                      ? 'cursor-default bg-primary/[0.08] ring-1 ring-inset ring-primary/25'
                      : isDisabled
                        ? 'cursor-not-allowed opacity-50'
                        : blocked
                          ? 'hover:bg-amber-500/10'
                          : 'hover:bg-accent/75 active:scale-[0.995]',
                  )}
                >
                  <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center">
                    {isActive ? (
                      <span className="flex h-5 w-5 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-xs">
                        <Check className="h-3 w-3" strokeWidth={2.75} aria-hidden="true" />
                      </span>
                    ) : blocked ? (
                      <span className="flex h-5 w-5 items-center justify-center rounded-full bg-amber-500/15 text-amber-600 dark:text-amber-400">
                        <ShieldAlert className="h-3.5 w-3.5" aria-hidden="true" />
                      </span>
                    ) : (
                      <span className="h-[18px] w-[18px] rounded-full border-[1.5px] border-muted-foreground/35 transition-colors group-hover:border-primary/65" />
                    )}
                  </span>

                  <span className="min-w-0 flex-1">
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span
                        className="min-w-0 flex-1 truncate text-[13px] font-medium leading-5 text-foreground"
                        title={label}
                      >
                        {label}
                      </span>
                      {inlineBadge && badge && (
                        <span
                          className={cn(
                            'shrink-0 rounded-full px-2 py-px text-[10px] font-semibold leading-4',
                            blocked || expired
                              ? 'bg-amber-500/15 text-amber-700 ring-1 ring-inset ring-amber-500/20 dark:text-amber-400'
                              : isActive
                                ? 'bg-primary/12 text-primary ring-1 ring-inset ring-primary/20'
                                : 'bg-muted/90 text-muted-foreground ring-1 ring-inset ring-border/60',
                          )}
                        >
                          {badge}
                        </span>
                      )}
                    </span>

                    {hasSecondRow && (
                      <span className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[11.5px] leading-4 text-muted-foreground">
                        {!inlineBadge && badge && (
                          <span
                            className={cn(
                              'inline-flex max-w-full items-center truncate rounded-full px-2 py-px text-[10px] font-semibold leading-4',
                              blocked || expired
                                ? 'bg-amber-500/15 text-amber-700 ring-1 ring-inset ring-amber-500/20 dark:text-amber-400'
                                : isActive
                                  ? 'bg-primary/12 text-primary ring-1 ring-inset ring-primary/20'
                                  : 'bg-muted/90 text-muted-foreground ring-1 ring-inset ring-border/60',
                            )}
                          >
                            {badge}
                          </span>
                        )}
                        {distinctEmail && (
                          <span className="min-w-0 truncate" title={distinctEmail}>
                            {distinctEmail}
                          </span>
                        )}
                        {!item.authorized && (
                          <span className="text-amber-600 dark:text-amber-400">待登录</span>
                        )}
                        {verifyNote && (
                          <span className="text-amber-700 dark:text-amber-400">{verifyNote}</span>
                        )}
                        {isActive && (
                          <span className="inline-flex items-center gap-1 font-medium text-primary">
                            <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-primary" />
                            <span>当前使用</span>
                          </span>
                        )}
                      </span>
                    )}

                    {showQuota && (
                      <AccountQuotaInline
                        kind={item.kind}
                        snapshot={quotas[item.id]}
                        now={quotaNow}
                        loading={quotasLoading || quotasRefreshing}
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

          {/* Provider page footer */}
          <div className="flex shrink-0 items-center justify-between gap-1 border-t border-border/70 bg-muted/15 px-2 py-1.5">
            <button
              type="button"
              role="menuitem"
              onClick={() => handleAdd(currentGroup.kind)}
              className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-foreground/85 transition-colors hover:bg-accent hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
            >
              <Plus className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
              <span>添加 {currentGroup.label} 账号</span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => handleManage(currentGroup.activeAccount || currentGroup.accounts[0])}
              className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
            >
              <Settings2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>管理账号</span>
            </button>
          </div>
        </div>
      ) : (
        <div key="page-overview" className={cn('flex min-h-0 flex-1 flex-col', pageAnimClass)}>
          {/* Overview header: active account summary */}
          <div className="shrink-0 border-b border-border/70 bg-muted/25 px-3.5 py-3">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                <span>当前账号</span>
              </span>
              {active?.verification?.required ? (
                <span className="shrink-0 rounded-full bg-amber-500/15 px-2 py-px text-[10px] font-semibold leading-4 text-amber-700 ring-1 ring-inset ring-amber-500/20 dark:text-amber-400">
                  需验证
                </span>
              ) : (active?.authExpired || (active && isAuthExpiredSnapshot(quotas[active.id]))) ? (
                <span className="shrink-0 rounded-full bg-amber-500/15 px-2 py-px text-[10px] font-semibold leading-4 text-amber-700 ring-1 ring-inset ring-amber-500/20 dark:text-amber-400">
                  授权已失效
                </span>
              ) : active?.subscriptionTier ? (
                <span
                  className="max-w-[165px] truncate rounded-full bg-primary/12 px-2 py-px text-[10px] font-semibold leading-4 text-primary ring-1 ring-inset ring-primary/15"
                  title={active.subscriptionTier}
                >
                  {active.subscriptionTier}
                </span>
              ) : null}
            </div>

            {active ? (
              <div className="mt-2 flex min-w-0 items-center gap-2.5" title={title}>
                <span
                  aria-hidden="true"
                  className={cn(
                    'flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border',
                    providerIconBadgeClass(active.kind, true),
                  )}
                >
                  <LLMProviderLogo provider={active.provider} className="h-[18px] w-[18px]" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="shrink-0 rounded-md bg-muted px-1.5 py-0.5 text-[10px] font-semibold leading-none text-muted-foreground">
                      {activeKindLabel}
                    </span>
                    <span className="min-w-0 truncate text-[13.5px] font-semibold leading-5 text-foreground">
                      {active.name}
                    </span>
                  </div>
                  {activeEmail && (
                    <p className="mt-0.5 truncate text-xs text-muted-foreground">{activeEmail}</p>
                  )}
                  {showQuota && (
                    <AccountQuotaInline
                      kind={active.kind}
                      snapshot={quotas[active.id]}
                      now={quotaNow}
                      loading={quotasLoading || quotasRefreshing}
                      blocked={Boolean(active.verification?.blocked)}
                      authorized={active.authorized}
                      authExpired={Boolean(active.authExpired || isAuthExpiredSnapshot(quotas[active.id]))}
                      showProviderHint
                    />
                  )}
                </div>
              </div>
            ) : (
              <p className="mt-2 text-sm font-medium text-foreground">请添加或选择账号</p>
            )}

            {locked && (
              <div className="mt-2 flex items-center gap-1.5 rounded-lg bg-muted/75 px-2.5 py-1.5 text-[11px] text-muted-foreground">
                <Lock className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span>回复生成中，结束后才能切换账号</span>
              </div>
            )}
            {status && (
              <p role="status" className="mt-2 rounded-lg bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-700 dark:text-amber-400">
                {status}
              </p>
            )}
          </div>

          {/* Overview body: one dedicated openable page per provider */}
          <div className="account-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 py-2">
            <div className="flex items-center justify-between gap-2 px-2 pb-1.5 pt-0.5">
              <span className="text-[11px] font-medium text-muted-foreground">按平台切换</span>
              <div className="flex items-center gap-2">
                <span className="text-[11px] tabular-nums text-muted-foreground/80">
                  {usable.length} 个可用
                </span>
                {hasQuotaSupportedAccount && (
                  <SwitcherQuotaToggle checked={showQuota} onChange={setShowQuota} />
                )}
              </div>
            </div>

            {groups.length === 0 ? (
              <div className="rounded-xl border border-dashed border-border/80 bg-muted/20 px-3 py-5 text-center text-xs text-muted-foreground">
                暂无已授权账号，请从下方添加或管理账号
              </div>
            ) : (
              <div className="space-y-1">
                {groups.map((group) => (
                  <button
                    key={group.kind}
                    type="button"
                    role="menuitem"
                    aria-haspopup="menu"
                    onClick={() => openProviderPage(group.kind)}
                    className={cn(
                      'group flex w-full items-center gap-3 rounded-xl px-2.5 py-2.5 text-left transition-all duration-150',
                      'focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/50',
                      group.hasActive
                        ? 'bg-primary/[0.06] ring-1 ring-inset ring-primary/20 hover:bg-primary/[0.11]'
                        : 'hover:bg-accent/75 active:scale-[0.995]',
                    )}
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        'flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border transition-colors',
                        providerIconBadgeClass(group.kind, group.hasActive),
                      )}
                    >
                      <LLMProviderLogo provider={group.provider} className="h-[18px] w-[18px]" />
                    </span>

                    <span className="min-w-0 flex-1">
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span className="truncate text-[13.5px] font-semibold leading-5 text-foreground">
                          {group.label}
                        </span>
                        {group.hasActive && (
                          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-primary/12 px-1.5 py-px text-[10px] font-semibold leading-4 text-primary">
                            <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-primary" />
                            <span>当前</span>
                          </span>
                        )}
                        {group.verifyCount > 0 && (
                          <span className="shrink-0 rounded-full bg-amber-500/15 px-1.5 py-px text-[10px] font-semibold leading-4 text-amber-700 dark:text-amber-400">
                            {group.verifyCount} 需验证
                          </span>
                        )}
                      </span>
                      <span className="mt-0.5 block truncate text-xs leading-4 text-muted-foreground">
                        {group.preview}
                      </span>
                      {showQuota && isQuotaSupportedKind(group.kind) && (
                        group.accounts.length === 1 ? (
                          <AccountQuotaInline
                            kind={group.kind}
                            snapshot={quotas[group.accounts[0].id]}
                            now={quotaNow}
                            loading={quotasLoading || quotasRefreshing}
                            blocked={Boolean(group.accounts[0].verification?.blocked)}
                            authorized={group.accounts[0].authorized}
                            authExpired={Boolean(group.accounts[0].authExpired || isAuthExpiredSnapshot(quotas[group.accounts[0].id]))}
                            showProviderHint
                          />
                        ) : (() => {
                          const summary = summarizeGroupQuota(group.kind, group.accounts, quotas, quotaNow);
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
                      <ChevronRight
                        className="h-4 w-4 text-muted-foreground/70 transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-foreground"
                        aria-hidden="true"
                      />
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Overview footer: always-visible actions */}
          <div className="shrink-0 space-y-0.5 border-t border-border/70 bg-muted/15 p-1.5">
            <button
              type="button"
              role="menuitem"
              disabled={refreshing}
              onClick={() => {
                if (!refreshing) {
                  onRefreshEntitlements();
                  if (showQuota) refreshQuotas();
                }
              }}
              className={cn(
                'flex w-full items-start gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors',
                'focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/50',
                refreshing ? 'cursor-not-allowed opacity-60' : 'hover:bg-accent/75',
              )}
            >
              <RefreshCw
                className={cn('mt-0.5 h-4 w-4 shrink-0 text-muted-foreground', refreshing && 'animate-spin text-primary')}
                aria-hidden="true"
              />
              <span className="min-w-0 flex-1">
                <span className="block text-[13px] font-medium leading-4 text-foreground">
                  {refreshing ? '正在检查账号权益…' : '重新检查账号权益'}
                </span>
                <span className="mt-0.5 block truncate text-[11px] leading-4 text-muted-foreground">
                  {checkSubtitle}
                </span>
              </span>
            </button>

            <button
              type="button"
              role="menuitem"
              onClick={() => handleManage(active)}
              className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] font-medium text-foreground transition-colors hover:bg-accent/75 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
            >
              <Settings2 className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">管理账号…{manageSuffix}</span>
            </button>

            <button
              type="button"
              role="menuitem"
              onClick={() => handleAdd()}
              className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] font-medium text-foreground transition-colors hover:bg-accent/75 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
            >
              <Plus className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">添加账号 / API</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );

  return (
    <div ref={rootRef} className="relative inline-flex min-w-0">
      <Button
        ref={triggerRef}
        type="button"
        variant="ghost"
        size="sm"
        className="h-8 min-w-0 max-w-[20rem] gap-1.5 rounded-full border border-border/60 bg-muted/40 px-2.5 text-xs font-medium hover:bg-muted"
        aria-label="切换账号"
        aria-haspopup="menu"
        aria-expanded={isOpen}
        aria-controls={isOpen ? menuId : undefined}
        onClick={(event) => {
          focusMenuOnOpenRef.current = event.detail === 0;
          toggleMenu();
        }}
      >
        {active && (
          <span aria-hidden="true" className="inline-flex shrink-0">
            <LLMProviderLogo provider={active.provider} className="h-3.5 w-3.5 shrink-0" />
          </span>
        )}
        <span className="min-w-0 truncate" title={title}>
          {active ? formatCompactAccountLabel(active) : '选择账号'}
        </span>
        {active?.subscriptionTier && !active.verification?.blocked && !active.authExpired && (
          <span className="workspace-header-extra shrink-0 rounded-full bg-primary/10 px-1.5 py-px text-[10px] font-semibold leading-4 text-primary">
            {active.subscriptionTier}
          </span>
        )}
        {active?.authExpired && !active.verification?.required && (
          <span className="shrink-0 rounded-full bg-amber-500/15 px-1.5 py-px text-[10px] font-semibold leading-4 text-amber-700 dark:text-amber-400">
            授权已失效
          </span>
        )}
        {active?.verification?.required && (
          <span className="shrink-0 rounded-full bg-amber-500/15 px-1.5 py-px text-[10px] font-semibold leading-4 text-amber-700 dark:text-amber-400">
            需验证
          </span>
        )}
        {active && !active.authorized && (
          <span className="shrink-0 text-[10px] text-amber-600 dark:text-amber-400">待登录</span>
        )}
        {status && <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500" />}
        <ChevronDown
          className={cn('h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform duration-150', isOpen && 'rotate-180')}
          aria-hidden="true"
        />
      </Button>

      {typeof document !== 'undefined' ? createPortal(menu, document.body) : menu}
    </div>
  );
}
