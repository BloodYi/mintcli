import { CircleCheck, Puzzle, Settings2 } from 'lucide-react';
import type { Dispatch, SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';

import { ActionMenu } from '@/shared/ui';
import type { ActionMenuItem } from '@/shared/ui/ActionMenu';
import type { AppTab } from '@/shared/types';
import { cn } from '@/shared/utils';
import { usePlugins } from '@/modules/plugins';

type WorkspacePluginsMenuProps = {
  activeTab: AppTab;
  setActiveTab: Dispatch<SetStateAction<AppTab>>;
  onOpenPlugins: () => void;
};

/**
 * Rendered by WorkspaceHeader on desktop: one 插件 menu that opens any enabled plugin tab or the plugin settings,
 * so long plugin names no longer crowd and scroll the tab bar.
 */
export default function WorkspacePluginsMenu({ activeTab, setActiveTab, onOpenPlugins }: WorkspacePluginsMenuProps) {
  const { t } = useTranslation();
  const { plugins } = usePlugins();
  const enabled = plugins.filter((plugin) => plugin.enabled);
  const pluginActive = activeTab.startsWith('plugin:');
  const items: ActionMenuItem[] = enabled.map((plugin) => {
    const id = `plugin:${plugin.name}` as AppTab;
    return {
      key: id,
      label: plugin.displayName,
      description: id === activeTab ? '当前打开' : undefined,
      icon: id === activeTab ? CircleCheck : Puzzle,
      onSelect: () => setActiveTab(id),
    };
  });
  items.push({ key: 'manage', label: '管理插件…', icon: Settings2, showDividerBefore: items.length > 0, onSelect: onOpenPlugins });

  return (
    <ActionMenu
      label={t('settings:mainTabs.plugins')}
      ariaLabel="插件菜单"
      icon={Puzzle}
      items={items}
      portal
      variant="ghost"
      triggerClassName={cn(
        'workspace-header-menu h-8 shrink-0 gap-1.5 rounded-md px-2.5 text-xs font-medium [&>span]:hidden lg:[&>span]:inline',
        pluginActive ? 'bg-accent text-foreground' : 'text-muted-foreground hover:text-foreground',
      )}
      menuClassName="max-h-[min(70vh,30rem)] overflow-y-auto"
    />
  );
}
