import { Bell, Bot, GitBranch, Info, Key, ListChecks, Mic, MonitorPlay, Palette, Puzzle, SlidersHorizontal } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/shared/utils';
import { PillBar, Pill } from '@/shared/ui';
import type { SettingsMainTab } from '@/shared/types';

type SettingsSidebarProps = {
  activeTab: SettingsMainTab;
  onChange: (tab: SettingsMainTab) => void;
};

type NavItem = {
  id: SettingsMainTab;
  labelKey: string;
  icon: typeof Bot;
};

const NAV_ITEMS: NavItem[] = [
  { id: 'agents', labelKey: 'mainTabs.agents', icon: Bot },
  { id: 'appearance', labelKey: 'mainTabs.appearance', icon: Palette },
  { id: 'ui', labelKey: 'mainTabs.ui', icon: SlidersHorizontal },
  { id: 'git', labelKey: 'mainTabs.git', icon: GitBranch },
  { id: 'api', labelKey: 'mainTabs.apiTokens', icon: Key },
  { id: 'voice', labelKey: 'mainTabs.voice', icon: Mic },
  { id: 'tasks', labelKey: 'mainTabs.tasks', icon: ListChecks },
  { id: 'browser', labelKey: 'mainTabs.browser', icon: MonitorPlay },
  { id: 'plugins', labelKey: 'mainTabs.plugins', icon: Puzzle },
  { id: 'notifications', labelKey: 'mainTabs.notifications', icon: Bell },
  { id: 'about', labelKey: 'mainTabs.about', icon: Info },
];

/** Rendered by Settings to switch between the settings dialog's main sections. */
export default function SettingsSidebar({ activeTab, onChange }: SettingsSidebarProps) {
  const { t } = useTranslation('settings');

  // The query is local to this settings dialog. It never loads hidden panels.
  const [query, setQuery] = useState('');
  const groups = [
    ['外观与布局', 'appearance', 'ui'], ['账号与模型', 'agents', 'api'],
    ['工作区', 'git', 'browser'], ['自动化', 'tasks', 'notifications'],
    ['输入', 'voice'], ['扩展与系统', 'plugins', 'about'],
  ];
  const aliases: Record<string, string> = {
    ui: '阅读模式 极简 字体 字号 工具栏 手机 导航 标签 密度 reading layout',
    appearance: '壁纸 主题 语言 皮肤 背景 编辑器 wallpaper theme',
    agents: '引擎 账号 模型 权限 codex claude agent', api: '令牌 密钥 API key',
    notifications: '推送 提醒 通知 push', tasks: '任务 task', voice: '语音 麦克风',
    browser: '浏览器 预览', plugins: '插件 扩展', git: '分支 工作树', about: '版本 更新',
  };
  const visible = NAV_ITEMS.filter(({ id, labelKey }) =>
    [id, t(labelKey), aliases[id], groups.find((group) => group.includes(id))?.[0]]
      .join(' ').toLowerCase().includes(query.trim().toLowerCase()));
  const search = (
    <div className="p-2">
      <input type="search" aria-label="搜索设置" placeholder="搜索设置，如阅读模式"
        className="w-full rounded-lg border bg-background px-3 py-2 text-base md:text-sm"
        value={query} onChange={(event) => setQuery(event.target.value)} />
      {!visible.length && <span role="status" className="text-xs text-muted-foreground">没有匹配项</span>}
    </div>
  );

  return (
    <>
      {/* Desktop sidebar */}
      <aside className="hidden w-56 flex-shrink-0 border-r border-border bg-muted/30 md:flex md:flex-col">
        {search}
        <nav className="min-h-0 overflow-y-auto px-2 pb-3">
          {groups.map(([label, ...ids]) => {
            const items = visible.filter((item) => ids.includes(item.id));
            return items.length > 0 && <section key={label}>
            <h3 className="px-3 pb-1 pt-3 text-xs text-muted-foreground">{label}</h3>
            {items.map((item) => {
            const Icon = item.icon;
            const isActive = activeTab === item.id;

            return (
              <button
                key={item.id}
                onClick={() => onChange(item.id)}
                className={cn(
                  'flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm font-medium transition-colors duration-150',
                  isActive
                    ? 'bg-accent text-accent-foreground'
                    : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground active:bg-accent/50',
                )}
              >
                <Icon className="h-4 w-4 flex-shrink-0" />
                {t(item.labelKey, { defaultValue: item.id === 'ui' ? 'UI 调整' : item.id })}
              </button>
            );
          })}
          </section>;
          })}
        </nav>
      </aside>

      {/* Mobile horizontal nav — pill bar */}
      <div className="flex-shrink-0 border-b border-border px-3 py-2 md:hidden">
        {search}
        <PillBar className="scrollbar-hide w-full overflow-x-auto">
          {visible.map((item) => {
            const Icon = item.icon;

            return (
              <Pill
                key={item.id}
                isActive={activeTab === item.id}
                onClick={() => onChange(item.id)}
                className="flex-shrink-0"
              >
                <Icon className="h-3.5 w-3.5" />
                {t(item.labelKey, { defaultValue: item.id === 'ui' ? 'UI 调整' : item.id })}
              </Pill>
            );
          })}
        </PillBar>
      </div>
    </>
  );
}
