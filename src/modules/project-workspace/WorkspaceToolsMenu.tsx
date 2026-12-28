import { GitBranch, Activity, AlertTriangle, CircleCheck, LayoutGrid, ListChecks, Puzzle, Radio, Search, Settings2, Sparkles } from 'lucide-react';
import type { Dispatch, SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';

import { GIT_NAVIGATION } from '@/shared/constants';
import { usePlugins } from '@/modules/plugins';
import { useHostResources } from '@/shared/hooks/useHostResources';
import type { AppTab } from '@/shared/types';
import { ActionMenu } from '@/shared/ui';
import type { ActionMenuItem } from '@/shared/ui/ActionMenu';
import { cn } from '@/shared/utils';

type WorkspaceToolsMenuProps = {
  activeTab: AppTab;
  setActiveTab: Dispatch<SetStateAction<AppTab>>;
  onOpenCenter: () => void;
  onOpenDotAssistant: () => void;
  onOpenContentSearch?: () => void;
  onOpenHostResources: () => void;
  onOpenPortsAndScripts: () => void;
  onOpenPlugins?: () => void;
};

/**
 * Rendered by WorkspaceHeader on desktop: one menu, with names, for everything that is opened now and then.
 * Each of these used to be a button of its own beside the tabs. A host under pressure still shows on the closed menu.
 */
export default function WorkspaceToolsMenu({
  activeTab,
  setActiveTab,
  onOpenCenter,
  onOpenDotAssistant,
  onOpenContentSearch,
  onOpenHostResources,
  onOpenPortsAndScripts,
  onOpenPlugins,
}: WorkspaceToolsMenuProps) {
  const { t } = useTranslation();
  const { plugins } = usePlugins();
  const { snapshot } = useHostResources();
  const isUnderPressure = Boolean(snapshot && snapshot.pressure !== 'normal');
  const isPluginOpen = activeTab.startsWith('plugin:');

  const items: ActionMenuItem[] = [
    { key: 'center', label: '任务中心', description: '进行中的任务、待办与通知', icon: ListChecks, onSelect: onOpenCenter },
    { key: 'dot', label: 'Dot 控制助手', description: 'GPT 项目控制助手', icon: Sparkles, onSelect: onOpenDotAssistant },
  ];
  for (const { event, label } of GIT_NAVIGATION) {
    items.push({ key: event, label, icon: GitBranch, onSelect: () => window.dispatchEvent(new Event(event)) });
  }
  if (onOpenContentSearch) {
    items.push({ key: 'search', label: '全文搜索代码', badge: 'Ctrl/⌘ Shift F', icon: Search, onSelect: onOpenContentSearch });
  }
  items.push(
    {
      key: 'host',
      label: '主机资源',
      badge: snapshot ? `CPU ${snapshot.cpu.usagePercent}% · 内存 ${Math.round(snapshot.memory.usedPercent)}%` : undefined,
      description: snapshot?.warnings[0],
      icon: isUnderPressure ? AlertTriangle : Activity,
      onSelect: onOpenHostResources,
    },
    { key: 'ports', label: '端口与项目脚本', icon: Radio, onSelect: onOpenPortsAndScripts },
  );

  const enabledPlugins = plugins.filter((plugin) => plugin.enabled);
  for (const [index, plugin] of enabledPlugins.entries()) {
    const id = `plugin:${plugin.name}` as AppTab;
    items.push({
      key: id,
      label: plugin.displayName,
      description: id === activeTab ? '当前打开' : undefined,
      icon: id === activeTab ? CircleCheck : Puzzle,
      showDividerBefore: index === 0,
      section: index === 0 ? t('settings:mainTabs.plugins') : undefined,
      onSelect: () => setActiveTab(id),
    });
  }
  if (onOpenPlugins) {
    items.push({
      key: 'manage-plugins',
      label: '管理插件…',
      icon: Settings2,
      showDividerBefore: enabledPlugins.length === 0,
      onSelect: onOpenPlugins,
    });
  }

  return (
    <ActionMenu
      label="工具"
      ariaLabel={isUnderPressure ? '工具菜单，主机资源紧张' : '工具菜单'}
      triggerContent={(
        <>
          <span className="relative">
            <LayoutGrid className="h-4 w-4" />
            {isUnderPressure && (
              <span
                aria-hidden="true"
                className={cn(
                  'absolute -right-1 -top-1 h-2 w-2 rounded-full ring-2 ring-background',
                  snapshot?.pressure === 'critical' ? 'bg-red-500' : 'bg-amber-500',
                )}
              />
            )}
          </span>
          <span className="workspace-header-label">工具</span>
        </>
      )}
      items={items}
      portal
      maxHeight={560}
      variant="ghost"
      triggerClassName={cn(
        'h-8 shrink-0 gap-1.5 rounded-md px-2 text-xs font-medium',
        isPluginOpen ? 'bg-accent text-foreground' : 'text-muted-foreground hover:text-foreground',
      )}
    />
  );
}
