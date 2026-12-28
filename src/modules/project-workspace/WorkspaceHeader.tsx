import { ChevronDown, ChevronLeft, ChevronRight, SlidersHorizontal, SquarePen } from 'lucide-react';
import { Suspense, useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';

import type { AgentConnectionChoice, AppTab, LLMProvider, Project, ProjectSession } from '@/shared/types';
import { AnimatedThemeActionsSlot } from '@/modules/animated-themes';
import { DotAssistantDrawer } from '@/modules/chatgpt-dots';
import { OPEN_DOT_ASSISTANT_EVENT, OPEN_HOST_RESOURCES_EVENT, OPEN_WORKSPACE_CENTER_EVENT } from '@/shared/constants';
import { LLMProviderLogo } from '@/shared/ui';
import { lazyPanel } from '@/shared/ui/lazyPanel';
import { cn, formatCompactAccountLabel, getSessionTitle } from '@/shared/utils';
import { createReplyDraftStore, ReplyDrafts } from '@/modules/project-workspace/replyDraftStore';
import MobileMenuButton from '@/modules/project-workspace/MobileMenuButton';
import WorkspaceConnectionStatus from '@/modules/project-workspace/WorkspaceConnectionStatus';
import WorkspaceTabs from '@/modules/project-workspace/WorkspaceTabs';
import WorkspaceTitle from '@/modules/project-workspace/WorkspaceTitle';
import WorkspaceToolsMenu from '@/modules/project-workspace/WorkspaceToolsMenu';
import ProjectPortsAndScriptsPanel from '@/modules/project-workspace/ProjectPortsAndScriptsPanel';
import HostResourcesPanel from '@/modules/project-workspace/HostResourcesPanel';

const WorkspaceCenter = lazyPanel(() => import('@/modules/project-workspace/WorkspaceCenter'));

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
  /** Desktop only: receives the header element the chat's account switcher and quota portal into. */
  onDesktopAccountSlotChange?: (element: HTMLDivElement | null) => void;
  /** Desktop only: receives the header element beside the title that the chat's export button portals into. */
  onExportSlotChange?: (element: HTMLDivElement | null) => void;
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
  onExportSlotChange,
  onRenameSession,
}: WorkspaceHeaderProps) {
  const { t } = useTranslation();
  // The center only loads on demand, including on mobile.
  const [centerOpen, setCenterOpen] = useState(false);
  const [dotOpen, setDotOpen] = useState(false);
  // Panels opened from the tools menu, which hang below its button.
  const [hostResourcesOpen, setHostResourcesOpen] = useState(false);
  const [portsOpen, setPortsOpen] = useState(false);
  const toolsRef = useRef<HTMLDivElement>(null);
  const closeHostResources = useCallback(() => setHostResourcesOpen(false), []);
  const closePorts = useCallback(() => setPortsOpen(false), []);

  // The phone's workspace sheet and the sidebar's pressure warning open these from outside the header.
  useEffect(() => {
    const openCenter = () => setCenterOpen(true);
    const openDot = () => setDotOpen(true);
    const openHostResources = () => setHostResourcesOpen(true);
    window.addEventListener(OPEN_WORKSPACE_CENTER_EVENT, openCenter);
    window.addEventListener(OPEN_DOT_ASSISTANT_EVENT, openDot);
    window.addEventListener(OPEN_HOST_RESOURCES_EVENT, openHostResources);
    return () => {
      window.removeEventListener(OPEN_WORKSPACE_CENTER_EVENT, openCenter);
      window.removeEventListener(OPEN_DOT_ASSISTANT_EVENT, openDot);
      window.removeEventListener(OPEN_HOST_RESOURCES_EVENT, openHostResources);
    };
  }, []);

  // Keep unsent replies in this signed-in workspace only.
  const [replyDrafts] = useState(createReplyDraftStore);
  const openPanels = (
    <>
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
      {centerOpen && (
        <Suspense fallback={<span role="status">…</span>}>
          <ReplyDrafts.Provider value={replyDrafts}>
          <WorkspaceCenter key={selectedProject.projectId} project={selectedProject} session={selectedSession}
            onClose={() => setCenterOpen(false)} chat={() => setActiveTab('chat')} notifications={onNotifications} />
          </ReplyDrafts.Provider>
        </Suspense>
      )}
      {hostResourcesOpen && (
        <HostResourcesPanel project={selectedProject} onClose={closeHostResources} anchorRef={toolsRef} />
      )}
    </>
  );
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
          'mobile-workspace-header z-20 flex-shrink-0 px-3 transition-colors',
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
                'pointer-events-auto flex h-9 min-w-0 max-w-[calc(100%-8rem)] items-center gap-1.5 rounded-full border px-3 shadow-sm backdrop-blur-md transition-all active:scale-[0.98]',
                mobileAccountOpen
                  ? 'border-primary/40 bg-primary/10 text-primary'
                  : 'border-border/50 bg-background/80 text-foreground hover:bg-accent/60',
              )}
            >
              {pillProvider && (
                <LLMProviderLogo provider={pillProvider} className="h-3.5 w-3.5 shrink-0" />
              )}
              <span className="truncate text-[13px] font-semibold leading-tight">
                {selectedSession && (
                  <span className="block truncate text-xs">{getSessionTitle(selectedSession)}</span>
                )}
                <span className={selectedSession ? 'block truncate text-[10px] text-muted-foreground' : undefined}>
                  {accountLabel}
                </span>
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
                'pointer-events-auto flex h-9 min-w-0 max-w-[calc(100%-8rem)] items-center gap-1.5 rounded-full border border-border/50 bg-background/80 px-3 shadow-sm backdrop-blur-md transition-all',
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

          {/* Right: New Chat + Workspace & Tools Menu trigger. The sheet behind it also opens the task center and Dot. */}
          <div className="pointer-events-auto flex shrink-0 items-center gap-1.5">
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
            <AnimatedThemeActionsSlot />
          </div>
        </div>
        {openPanels}
      </header>
    );
  }

  return (
    <header className="workspace-header pwa-header-safe relative z-30 flex-shrink-0 border-b border-border/60 bg-background/95 px-3 py-1.5 backdrop-blur-sm sm:px-4 sm:py-2">
      <div className="workspace-header-row flex min-w-0 flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-3">
        {/* The tabs take the width they need; the title, account and quota share the rest. */}
        <div className="flex min-w-0 items-center gap-2 sm:min-w-[16rem] sm:flex-[1_1_0%]">
          <WorkspaceTitle
            activeTab={activeTab}
            selectedProject={selectedProject}
            selectedSession={selectedSession}
            shouldShowTasksTab={shouldShowTasksTab}
            onRenameSession={onRenameSession}
          />
          {onExportSlotChange && (
            <div ref={onExportSlotChange} className={cn('shrink-0 empty:hidden', activeTab === 'chat' ? 'flex' : 'hidden')} />
          )}
          <WorkspaceConnectionStatus />
          {/* Account and quota only matter beside the conversation, so the slot hides on other tabs. */}
          {onDesktopAccountSlotChange && (
            <div ref={onDesktopAccountSlotChange} className={cn('min-w-0 shrink-[2] items-center gap-0.5', activeTab === 'chat' ? 'flex' : 'hidden')} />
          )}
        </div>

        <div className="workspace-views -mx-3 flex min-w-0 items-center justify-end gap-2 sm:ml-auto sm:mr-0 sm:flex-initial">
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

          <ProjectPortsAndScriptsPanel project={selectedProject} isOpen={portsOpen} onClose={closePorts} anchorRef={toolsRef} />
          <div ref={toolsRef} className="flex shrink-0">
            <WorkspaceToolsMenu
              activeTab={activeTab}
              setActiveTab={setActiveTab}
              onOpenCenter={() => setCenterOpen(true)}
              onOpenDotAssistant={() => setDotOpen(true)}
              onOpenContentSearch={onOpenContentSearch}
              onOpenHostResources={() => setHostResourcesOpen(true)}
              onOpenPortsAndScripts={() => setPortsOpen(true)}
              onOpenPlugins={onOpenPlugins}
            />
          </div>
        </div>
        <AnimatedThemeActionsSlot />
      </div>
      {openPanels}
    </header>
  );
}
