import { ListChecks, ChevronDown, ChevronLeft, ChevronRight, Search, SlidersHorizontal, Sparkles, SquarePen } from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';

import type { AgentConnectionChoice, AppTab, LLMProvider, Project, ProjectSession } from '@/shared/types';
import { LLMProviderLogo } from '@/shared/ui';
import { cn, formatCompactAccountLabel } from '@/shared/utils';
import MobileMenuButton from '@/modules/project-workspace/MobileMenuButton';
import WorkspaceConnectionStatus from '@/modules/project-workspace/WorkspaceConnectionStatus';
import WorkspacePluginsMenu from '@/modules/project-workspace/WorkspacePluginsMenu';
import WorkspaceTabs from '@/modules/project-workspace/WorkspaceTabs';
import WorkspaceTitle from '@/modules/project-workspace/WorkspaceTitle';
import ProjectPortsAndScriptsPopover from '@/modules/project-workspace/ProjectPortsAndScriptsPopover';
import HostResourcesPopover from '@/modules/project-workspace/HostResourcesPopover';

const WorkspaceCenter = lazy(() => import('@/modules/project-workspace/WorkspaceCenter'));
const DotAssistantDrawer = lazy(async () => ({
  default: (await import('@/modules/chatgpt-dots')).DotAssistantDrawer,
}));

type WorkspaceHeaderProps = {
  onNotifications?: () => void;
  activeTab: AppTab;
  setActiveTab: Dispatch<SetStateAction<AppTab>>;
  selectedProject: Project;
  selectedSession: ProjectSession | null;
  shouldShowTasksTab: boolean;
  shouldShowBrowserTab: boolean;
  isMobile: boolean;
  onMenuClick: () => void;
  /** Opens the dedicated mobile Account & Quota sheet from the top-center pill. */
  onOpenMobileAccount?: () => void;
  mobileAccountOpen?: boolean;
  /** Active account choice shown in the mobile top-center account pill. */
  activeAccount?: AgentConnectionChoice | null;
  activeProvider?: LLMProvider;
  /** Opens the dedicated mobile Workspace & Tools sheet from the top-right button. */
  onOpenMobileControls?: () => void;
  mobileControlsOpen?: boolean;
  onStartNewSession?: () => void;
  onOpenPlugins?: () => void;
  onOpenContentSearch?: () => void;
  /** Desktop only: receives the header element the chat's account switcher portals into. */
  onDesktopAccountSlotChange?: (element: HTMLDivElement | null) => void;
  /** Persists a new title for a session; resolves false when the backend refuses it. */
  onRenameSession: (sessionId: string, summary: string) => Promise<boolean>;
};

/** Rendered by WorkspaceMain to show the workspace title and chat connection status alongside the scrollable tab bar. */
export default function WorkspaceHeader({
  activeTab,
  setActiveTab,
  selectedProject,
  selectedSession,
  shouldShowTasksTab,
  shouldShowBrowserTab,
  isMobile,
  onMenuClick,
  onOpenMobileAccount,
  mobileAccountOpen = false,
  activeAccount = null,
  activeProvider,
  onOpenMobileControls,
  mobileControlsOpen = false,
  onStartNewSession,
  onOpenPlugins,
  onOpenContentSearch,
  onNotifications,
  onDesktopAccountSlotChange,
  onRenameSession,
}: WorkspaceHeaderProps) {
  const { t } = useTranslation();
  // The center only loads on demand, including on mobile.
  const [center, setCenter] = useState(false);
  const [dotOpen, setDotOpen] = useState(false);

  useEffect(() => {
    const handleOpenDot = () => setDotOpen(true);
    window.addEventListener('mintcli:open-dot-assistant', handleOpenDot);
    return () => window.removeEventListener('mintcli:open-dot-assistant', handleOpenDot);
  }, []);

  const dotButton = (
    <>
      <button
        type="button"
        aria-label="打开 Dot 控制助手"
        title="Dot（GPT 项目控制助手）"
        onClick={() => setDotOpen((prev) => !prev)}
        className={cn(
          'flex shrink-0 items-center justify-center rounded-full border transition-all active:scale-95',
          isMobile
            ? 'h-9 w-9 border-emerald-500/40 bg-emerald-500/10 text-emerald-600 shadow-sm backdrop-blur-md hover:bg-emerald-500/20 dark:text-emerald-300'
            : 'h-8 gap-1.5 border-emerald-500/40 bg-emerald-500/10 px-2.5 text-xs font-medium text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300',
          dotOpen && 'ring-2 ring-emerald-500/40',
        )}
      >
        <Sparkles className={isMobile ? 'h-4 w-4' : 'h-3.5 w-3.5'} />
        {!isMobile && <span className="workspace-header-extra">Dot</span>}
      </button>
      {dotOpen && (
        <Suspense fallback={null}>
          <DotAssistantDrawer
            isOpen={dotOpen}
            isMobile={isMobile}
            selectedProject={selectedProject}
            selectedSession={selectedSession}
            onClose={() => setDotOpen(false)}
          />
        </Suspense>
      )}
    </>
  );

  const centerButton = <>
    <button type="button" aria-label="任务中心" title="任务中心" onClick={() => setCenter(true)}
      className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border bg-background/90 hover:bg-accent">
      <ListChecks size={17} />
    </button>
    {center && <Suspense fallback={<span role="status">…</span>}>
      <WorkspaceCenter key={selectedProject.projectId} project={selectedProject} session={selectedSession}
        close={() => setCenter(false)} chat={() => setActiveTab('chat')} notifications={onNotifications} />
    </Suspense>}
  </>;
  const scrollRef = useRef<HTMLDivElement>(null);
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);
  const hasOverflow = canScrollLeft || canScrollRight;

  const updateScrollState = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    setCanScrollLeft(el.scrollLeft > 2);
    setCanScrollRight(el.scrollLeft < el.scrollWidth - el.clientWidth - 2);
  }, []);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    updateScrollState();

    const observer = new ResizeObserver(updateScrollState);
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);

    return () => observer.disconnect();
  }, [updateScrollState]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    const handleWheel = (event: WheelEvent) => {
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;

      const maxScrollLeft = el.scrollWidth - el.clientWidth;
      const canMove = event.deltaY < 0 ? el.scrollLeft > 0 : el.scrollLeft < maxScrollLeft;
      if (!canMove) return;

      event.preventDefault();
      const lineMultiplier = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 20 : 1;
      el.scrollBy({ left: event.deltaY * lineMultiplier, behavior: 'auto' });
    };

    el.addEventListener('wheel', handleWheel, { passive: false });
    return () => el.removeEventListener('wheel', handleWheel);
  }, []);

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      const activeTabElement = scrollRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
      activeTabElement?.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
      updateScrollState();
    });

    return () => window.cancelAnimationFrame(frame);
  }, [activeTab, updateScrollState]);

  const scrollTabs = (direction: -1 | 1) => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollBy({ left: direction * Math.max(180, el.clientWidth * 0.65), behavior: 'smooth' });
  };

  if (isMobile) {
    const isFloatingChatHeader = activeTab === 'chat';
    const showAccountPill = isFloatingChatHeader && Boolean(onOpenMobileAccount);
    const pillProvider = activeAccount?.provider ?? selectedSession?.__provider ?? activeProvider;
    const accountLabel = formatCompactAccountLabel(activeAccount);

    return (
      <header
        data-mobile-floating-header={isFloatingChatHeader ? 'true' : undefined}
        className={cn(
          'z-20 flex-shrink-0 px-3 transition-colors',
          isFloatingChatHeader
            ? 'pointer-events-none absolute inset-x-0 top-0 bg-gradient-to-b from-background/95 via-background/75 to-transparent pb-3 pt-[max(0.625rem,env(safe-area-inset-top))]'
            : 'pwa-header-safe border-b border-border/50 bg-background/95 py-2 backdrop-blur-md',
        )}
      >
        <div className="flex h-10 min-w-0 items-center justify-between gap-2">
          {/* Left: Sidebar / conversation list trigger */}
          <MobileMenuButton
            onMenuClick={onMenuClick}
            className="pointer-events-auto flex h-9 w-9 items-center justify-center rounded-full border border-border/50 bg-background/80 p-0 text-foreground/80 shadow-sm backdrop-blur-md transition-all active:scale-95 hover:bg-accent/70 hover:text-foreground"
          />

          {/* Center: On chat tab, dedicated Account & Quota switcher pill; on other tabs, current view title */}
          {showAccountPill ? (
            <button
              type="button"
              onClick={onOpenMobileAccount}
              aria-expanded={mobileAccountOpen}
              aria-label="切换账号与查看额度"
              title={activeAccount ? `${activeAccount.name}${activeAccount.email && activeAccount.email !== activeAccount.name ? ` · ${activeAccount.email}` : ''}` : '账号与额度'}
              className={cn(
                'pointer-events-auto flex h-9 min-w-0 max-w-[calc(100%-10rem)] items-center gap-1.5 rounded-full border px-3 shadow-sm backdrop-blur-md transition-all active:scale-[0.98]',
                mobileAccountOpen
                  ? 'border-primary/40 bg-primary/10 text-primary'
                  : 'border-border/50 bg-background/80 text-foreground hover:bg-accent/60',
              )}
            >
              {pillProvider && (
                <LLMProviderLogo provider={pillProvider} className="h-3.5 w-3.5 shrink-0" />
              )}
              <span className="truncate text-[13px] font-semibold leading-tight">
                {accountLabel}
              </span>
              <WorkspaceConnectionStatus />
              <ChevronDown
                className={cn(
                  'h-3.5 w-3.5 shrink-0 text-muted-foreground/75 transition-transform duration-200',
                  mobileAccountOpen && 'rotate-180',
                )}
              />
            </button>
          ) : (
            <div
              role={onOpenMobileControls ? 'button' : undefined}
              tabIndex={onOpenMobileControls ? 0 : undefined}
              aria-expanded={onOpenMobileControls ? mobileControlsOpen : undefined}
              aria-label={onOpenMobileControls ? '切换工作区视图' : undefined}
              onClick={(event) => {
                if (!onOpenMobileControls) return;
                if ((event.target as HTMLElement).closest('input')) return;
                onOpenMobileControls();
              }}
              onKeyDown={(event) => {
                if (!onOpenMobileControls) return;
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  onOpenMobileControls();
                }
              }}
              className={cn(
                'pointer-events-auto flex h-9 min-w-0 max-w-[calc(100%-10rem)] items-center gap-1.5 rounded-full border border-border/50 bg-background/80 px-3 shadow-sm backdrop-blur-md transition-all',
                onOpenMobileControls && 'cursor-pointer active:scale-[0.98] hover:bg-accent/60',
              )}
            >
              <WorkspaceTitle
                activeTab={activeTab}
                selectedProject={selectedProject}
                selectedSession={selectedSession}
                shouldShowTasksTab={shouldShowTasksTab}
                compact
                onRenameSession={onRenameSession}
              />
              <WorkspaceConnectionStatus />
              {onOpenMobileControls && (
                <ChevronDown
                  className={cn(
                    'h-3.5 w-3.5 shrink-0 text-muted-foreground/75 transition-transform duration-200',
                    mobileControlsOpen && 'rotate-180',
                  )}
                />
              )}
            </div>
          )}

          {/* Right: Dot + Center + New Chat + Workspace & Tools Menu trigger */}
          <div className="pointer-events-auto flex shrink-0 items-center gap-1.5">
            {dotButton}
            {centerButton}
            {onStartNewSession && (
              <button
                type="button"
                onClick={() => {
                  setActiveTab('chat');
                  onStartNewSession();
                }}
                aria-label={t('mainContent.newSession', { defaultValue: '新对话' })}
                title={t('mainContent.newSession', { defaultValue: '新对话' })}
                className="flex h-9 w-9 items-center justify-center rounded-full border border-border/50 bg-background/80 text-foreground/80 shadow-sm backdrop-blur-md transition-all active:scale-95 hover:bg-accent/70 hover:text-foreground"
              >
                <SquarePen className="h-4 w-4" />
              </button>
            )}

            {onOpenMobileControls && (
              <button
                type="button"
                onClick={onOpenMobileControls}
                aria-expanded={mobileControlsOpen}
                aria-label="打开控制菜单"
                title="工作区视图、节点与监控菜单"
                className={cn(
                  'relative flex h-9 w-9 items-center justify-center rounded-full border shadow-sm backdrop-blur-md transition-all active:scale-95',
                  mobileControlsOpen
                    ? 'border-primary/40 bg-primary/10 text-primary'
                    : 'border-border/50 bg-background/80 text-foreground/80 hover:bg-accent/70 hover:text-foreground',
                )}
              >
                <SlidersHorizontal className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>
      </header>
    );
  }

  return (
    <header className="workspace-header pwa-header-safe relative z-30 flex-shrink-0 border-b border-border/60 bg-background/95 px-3 py-1.5 backdrop-blur-sm sm:px-4 sm:py-2">
      <div className="flex min-w-0 flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-3">
        {/* The tabs take the width they need; the title and account share the rest. */}
        <div className={cn('flex min-w-0 items-center gap-2 sm:min-w-[16rem] sm:flex-[1_1_0%]', onDesktopAccountSlotChange && activeTab === 'chat' ? 'sm:max-w-[40rem]' : 'sm:max-w-[24rem]')}>
          {isMobile && <MobileMenuButton onMenuClick={onMenuClick} />}
          <WorkspaceTitle
            activeTab={activeTab}
            selectedProject={selectedProject}
            selectedSession={selectedSession}
            shouldShowTasksTab={shouldShowTasksTab}
            onRenameSession={onRenameSession}
          />
          <WorkspaceConnectionStatus />
          {centerButton}
          {dotButton}
          {/* The account switcher only matters beside the conversation, so the slot hides on other tabs. */}
          {onDesktopAccountSlotChange && (
            <div ref={onDesktopAccountSlotChange} className={cn('min-w-0 shrink-[2] items-center', activeTab === 'chat' ? 'flex' : 'hidden')} />
          )}
        </div>

        <div className="-mx-3 flex min-w-0 items-center justify-end gap-2 sm:ml-auto sm:mr-0 sm:flex-initial">
          <div className="relative ml-auto w-fit max-w-full min-w-0">
            {canScrollLeft && (
              <div className="pointer-events-none absolute inset-y-0 left-0 z-10 w-12 bg-gradient-to-r from-background via-background/90 to-transparent" />
            )}
            <div
              ref={scrollRef}
              onScroll={updateScrollState}
              className={cn(
                'scrollbar-hide max-w-full scroll-smooth overflow-x-auto overscroll-x-contain px-3 [-webkit-overflow-scrolling:touch]',
                hasOverflow ? 'sm:px-9' : 'sm:pl-3 sm:pr-0',
              )}
            >
              <WorkspaceTabs
                activeTab={activeTab}
                setActiveTab={setActiveTab}
                shouldShowTasksTab={shouldShowTasksTab}
                shouldShowBrowserTab={shouldShowBrowserTab}
              />
            </div>
            {canScrollRight && (
              <div className="pointer-events-none absolute inset-y-0 right-0 z-10 w-12 bg-gradient-to-l from-background via-background/90 to-transparent" />
            )}

            {canScrollLeft && (
              <button
                type="button"
                onClick={() => scrollTabs(-1)}
                aria-label={t('navigation.scrollTabsLeft', { defaultValue: 'Scroll tabs left' })}
                className="absolute left-1 top-1/2 z-20 hidden h-7 w-7 -translate-y-1/2 items-center justify-center rounded-md border border-border/70 bg-background/95 text-muted-foreground shadow-sm outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary/60 sm:flex"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
            )}
            {canScrollRight && (
              <button
                type="button"
                onClick={() => scrollTabs(1)}
                aria-label={t('navigation.scrollTabsRight', { defaultValue: 'Scroll tabs right' })}
                className="absolute right-1 top-1/2 z-20 hidden h-7 w-7 -translate-y-1/2 items-center justify-center rounded-md border border-border/70 bg-background/95 text-muted-foreground shadow-sm outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary/60 sm:flex"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            )}
          </div>

          {onOpenContentSearch && (
            <button
              type="button"
              onClick={onOpenContentSearch}
              title="全项目代码全文搜索 (Ctrl/Cmd+Shift+F)"
              aria-label="全项目代码全文搜索"
              className="hidden h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-border bg-background/90 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground sm:inline-flex"
            >
              <Search className="h-3.5 w-3.5" />
            </button>
          )}
          <HostResourcesPopover project={selectedProject} />
          <ProjectPortsAndScriptsPopover project={selectedProject} />
          {onOpenPlugins && (
            <WorkspacePluginsMenu activeTab={activeTab} setActiveTab={setActiveTab} onOpenPlugins={onOpenPlugins} />
          )}
        </div>
      </div>
    </header>
  );
}
