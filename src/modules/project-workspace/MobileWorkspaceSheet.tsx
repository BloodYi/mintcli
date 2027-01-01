import {
  ClipboardCheck,
  Folder,
  GitBranch,
  ListChecks,
  MessageSquare,
  MonitorPlay,
  Puzzle,
  Settings,
  SlidersHorizontal,
  Sparkles,
  SquarePen,
  Terminal,
  X,
  type LucideIcon,
} from 'lucide-react';
import type { Dispatch, SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';

import { PluginIcon, usePlugins } from '@/modules/plugins';
import { GIT_NAVIGATION, OPEN_DOT_ASSISTANT_EVENT, OPEN_WORKSPACE_CENTER_EVENT } from '@/shared/constants';
import type { AppTab, Project, ProjectSession, SettingsMainTab } from '@/shared/types';
import { Dialog, DialogContent, DialogTitle } from '@/shared/ui';
import { cn, getSessionTitle } from '@/shared/utils';

type BuiltInTab = {
  kind: 'builtin';
  id: AppTab;
  labelKey: string;
  icon: LucideIcon;
};

type PluginTab = {
  kind: 'plugin';
  id: AppTab;
  label: string;
  compactLabel: string;
  pluginName: string;
  iconFile: string;
};

type TabItem = BuiltInTab | PluginTab;

const BASE_TABS: BuiltInTab[] = [
  { kind: 'builtin', id: 'chat', labelKey: 'tabs.chat', icon: MessageSquare },
  { kind: 'builtin', id: 'shell', labelKey: 'tabs.shell', icon: Terminal },
  { kind: 'builtin', id: 'files', labelKey: 'tabs.files', icon: Folder },
  { kind: 'builtin', id: 'git', labelKey: 'tabs.git', icon: GitBranch },
  { kind: 'builtin', id: 'skills', labelKey: 'tabs.skills', icon: Sparkles },
];

const BROWSER_TAB: BuiltInTab = {
  kind: 'builtin',
  id: 'browser',
  labelKey: 'tabs.browser',
  icon: MonitorPlay,
};

const TASKS_TAB: BuiltInTab = {
  kind: 'builtin',
  id: 'tasks',
  labelKey: 'tabs.tasks',
  icon: ClipboardCheck,
};

function compactPluginLabel(displayName: string): string {
  const short = displayName.split(/\s*[·•|—-]\s*/)[0]?.trim();
  return short || displayName;
}

type MobileWorkspaceSheetProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  activeTab: AppTab;
  setActiveTab: Dispatch<SetStateAction<AppTab>>;
  selectedProject: Project;
  selectedSession: ProjectSession | null;
  shouldShowTasksTab: boolean;
  shouldShowBrowserTab: boolean;
  onStartNewSession?: () => void;
  onShowSettings?: (tab?: SettingsMainTab) => void;
  onOpenQuickSettings?: () => void;
  onToolsSlotChange: (node: HTMLDivElement | null) => void;
  onExportSlotChange: (node: HTMLDivElement | null) => void;
};

/**
 * Used by WorkspaceMain to open workspace views, network tools and quick actions on mobile.
 */
export default function MobileWorkspaceSheet({
  open,
  onOpenChange,
  activeTab,
  setActiveTab,
  selectedProject,
  selectedSession,
  shouldShowTasksTab,
  shouldShowBrowserTab,
  onStartNewSession,
  onShowSettings,
  onOpenQuickSettings,
  onToolsSlotChange,
  onExportSlotChange,
}: MobileWorkspaceSheetProps) {
  const { t } = useTranslation();
  const { plugins } = usePlugins();
  const builtInTabs: BuiltInTab[] = [
    ...BASE_TABS,
    ...(shouldShowBrowserTab ? [BROWSER_TAB] : []),
    ...(shouldShowTasksTab ? [TASKS_TAB] : []),
  ];

  const pluginTabs: PluginTab[] = plugins
    .filter((plugin) => plugin.enabled)
    .map((plugin) => ({
      kind: 'plugin',
      id: `plugin:${plugin.name}` as AppTab,
      label: plugin.displayName,
      compactLabel: compactPluginLabel(plugin.displayName),
      pluginName: plugin.name,
      iconFile: plugin.icon,
    }));

  const tabs: TabItem[] = [...builtInTabs, ...pluginTabs];
  const sessionTitle = selectedSession ? getSessionTitle(selectedSession) : t('mainContent.newSession');
  const gridColsClass = tabs.length <= 4 ? 'grid-cols-4' : 'grid-cols-3';

  const closeAndRun = (action?: () => void) => {
    onOpenChange(false);
    action?.();
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-mobile-sheet="true"
        wrapperClassName="items-end p-0"
        animationClassName="animate-bottom-sheet-content-show"
        className="flex max-h-[84dvh] w-full max-w-none flex-col overflow-hidden rounded-b-none rounded-t-[26px] border-x-0 border-b-0 border-t border-border/70 bg-background/[0.98] p-0 shadow-2xl"
      >
        <DialogTitle className="sr-only">工作区与工具菜单</DialogTitle>

        {/* Tactile sheet drag indicator + session header */}
        <div className="flex-shrink-0 px-4 pb-3 pt-2.5">
          <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-muted-foreground/25" aria-hidden="true" />
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0 flex-1">
              <p className="truncate text-[15px] font-semibold tracking-tight text-foreground">
                {sessionTitle}
              </p>
              <p className="mt-0.5 truncate text-xs text-muted-foreground">
                {selectedProject.displayName}
              </p>
            </div>
            <button
              type="button"
              onClick={() => onOpenChange(false)}
              aria-label={t('common:buttons.close', { defaultValue: '关闭' })}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-muted/70 text-muted-foreground transition-colors active:scale-95 hover:bg-muted hover:text-foreground"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Scrollable sheet sections */}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-4 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
          {/* Section 1: Workspace views */}
          <section aria-label={t('tabs.views', { defaultValue: '工作区视图' })} className="space-y-2">
            <h3 className="px-1 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
              {t('tabs.views', { defaultValue: '工作区视图' })}
            </h3>
            <div
              role="tablist"
              aria-label={t('tabs.views', { defaultValue: 'Workspace views' })}
              className={cn('grid gap-2', gridColsClass)}
            >
              {tabs.map((tab, index) => {
                const isActive = tab.id === activeTab;
                const fullLabel = tab.kind === 'builtin' ? t(tab.labelKey) : tab.label;
                const displayLabel = tab.kind === 'builtin' ? fullLabel : tab.compactLabel;

                return (
                  <button
                    key={`${tab.id}-${index}`}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    title={fullLabel}
                    onClick={() => {
                      setActiveTab(tab.id);
                      onOpenChange(false);
                    }}
                    className={cn(
                      'flex flex-col items-center justify-center gap-1.5 rounded-2xl border px-2 py-2.5 text-center transition-all active:scale-[0.97]',
                      isActive
                        ? 'border-primary/35 bg-primary/10 text-primary shadow-sm'
                        : 'border-border/50 bg-muted/35 text-foreground/80 hover:bg-muted/60',
                    )}
                  >
                    {tab.kind === 'builtin' ? (
                      <tab.icon className="h-[18px] w-[18px] shrink-0" strokeWidth={isActive ? 2.2 : 1.75} />
                    ) : (
                      <PluginIcon
                        pluginName={tab.pluginName}
                        iconFile={tab.iconFile}
                        className="flex h-[18px] w-[18px] shrink-0 items-center justify-center [&>svg]:h-full [&>svg]:w-full"
                      />
                    )}
                    <span className="w-full truncate text-[11.5px] font-medium leading-tight">
                      {displayLabel}
                    </span>
                  </button>
                );
              })}
            </div>
          </section>

          {/* Network and monitoring tools */}
          {activeTab === 'chat' && (
            <section aria-label="网络与监控" className="space-y-2">
              <h3 className="px-1 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                网络与监控
              </h3>
              <div
                ref={onToolsSlotChange}
                className="grid grid-cols-2 gap-2.5 empty:hidden"
              />
            </section>
          )}

          {/* Quick actions and export slot */}
          <section className="space-y-2">
            <h3 className="px-1 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
              快捷操作
            </h3>
            <div className="flex flex-wrap items-center gap-2">
              {onStartNewSession && (
                <button
                  type="button"
                  onClick={() => closeAndRun(() => {
                    setActiveTab('chat');
                    onStartNewSession();
                  })}
                  className="inline-flex h-10 flex-1 items-center justify-center gap-1.5 rounded-xl border border-border/55 bg-muted/35 px-2.5 text-xs font-medium text-foreground transition-colors active:scale-[0.98] hover:bg-muted/60"
                >
                  <SquarePen className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <span className="truncate">{t('mainContent.newSession', { defaultValue: '新对话' })}</span>
                </button>
              )}

              {/* Both open in the workspace header, which also holds them on the desktop. */}
              {[
                { ...GIT_NAVIGATION[0], icon: GitBranch },
                { event: OPEN_WORKSPACE_CENTER_EVENT, label: '任务中心', icon: ListChecks },
                { event: OPEN_DOT_ASSISTANT_EVENT, label: 'Dot 助手', icon: Sparkles },
              ].map(({ event, label, icon: Icon }) => (
                <button
                  key={event}
                  type="button"
                  onClick={() => closeAndRun(() => window.dispatchEvent(new Event(event)))}
                  className="inline-flex h-10 flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-xl border border-border/55 bg-muted/35 px-2.5 text-xs font-medium text-foreground transition-colors active:scale-[0.98] hover:bg-muted/60"
                >
                  <Icon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <span className="truncate">{label}</span>
                </button>
              ))}

              {onOpenQuickSettings && (
                <button
                  type="button"
                  onClick={() => closeAndRun(onOpenQuickSettings)}
                  className="inline-flex h-10 flex-1 items-center justify-center gap-1.5 rounded-xl border border-border/55 bg-muted/35 px-2.5 text-xs font-medium text-foreground transition-colors active:scale-[0.98] hover:bg-muted/60"
                >
                  <SlidersHorizontal className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <span className="truncate">快捷设置</span>
                </button>
              )}

              {onShowSettings && (
                <button
                  type="button"
                  onClick={() => closeAndRun(() => onShowSettings())}
                  className="inline-flex h-10 flex-1 items-center justify-center gap-1.5 rounded-xl border border-border/55 bg-muted/35 px-2.5 text-xs font-medium text-foreground transition-colors active:scale-[0.98] hover:bg-muted/60"
                >
                  <Settings className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <span className="truncate">{t('common:buttons.settings', { defaultValue: '设置' })}</span>
                </button>
              )}

              {onShowSettings && (
                <button
                  type="button"
                  onClick={() => closeAndRun(() => onShowSettings('plugins'))}
                  className="inline-flex h-10 flex-1 items-center justify-center gap-1.5 rounded-xl border border-border/55 bg-muted/35 px-2.5 text-xs font-medium text-foreground transition-colors active:scale-[0.98] hover:bg-muted/60"
                >
                  <Puzzle className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <span className="truncate">{t('settings:mainTabs.plugins')}</span>
                </button>
              )}

              {/* Export menu portals here when chat has messages */}
              <div ref={onExportSlotChange} className="shrink-0 empty:hidden" />
            </div>
          </section>
        </div>
      </DialogContent>
    </Dialog>
  );
}
