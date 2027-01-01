import { useLayoutEffect, useRef, useState } from 'react';
import { ChevronRight, Search, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { APPEARANCE_PAGES, SETTINGS_MAIN_TABS } from '@/shared/constants';
import type { AppearancePage, SettingsMainTab } from '@/shared/types';

type SettingsSidebarProps = {
  activeTab: SettingsMainTab;
  onChange: (tab: SettingsMainTab, page?: AppearancePage, query?: string) => void;
};

const GROUPS: { name: string; tabs: SettingsMainTab[] }[] = [
  { name: 'personal', tabs: ['appearance', 'voice'] },
  { name: 'agents', tabs: ['agents', 'skills', 'api'] },
  { name: 'workspace', tabs: ['git', 'browser', 'tasks', 'plugins'] },
  { name: 'system', tabs: ['notifications', 'about'] },
];

// Index the translated controls as well as short aliases such as "UI" or "壁纸".
const APPEARANCE_FIELDS: Record<AppearancePage, string[]> = {
  theme: [
    'display.mode', 'display.skins', 'display.reading', 'display.bubbles', 'display.corners',
    'appearanceSettings.animatedThemes.title', 'appearanceSettings.animatedThemes.import',
  ],
  text: ['display.fontColor', 'display.fontSize', 'display.weight', 'display.density'],
  motion: ['display.gradient', 'display.speed', 'display.reduce', 'appearanceSettings.companion.title'],
  layout: [
    'display.width', 'display.sidebar', 'display.drawer', 'display.quota', 'display.compactTools',
    'display.sessionTabs', 'display.mobileNav', 'display.taskHome', 'display.showTimelineMinimap',
  ],
  preferences: [
    'display.enablePromptSuggestions', 'display.autoAdvanceNextThread', 'account.language',
    'appearanceSettings.projectSorting.label', 'appearanceSettings.keepProjectsExpanded.label',
    'appearanceSettings.codeEditor.title', 'appearanceSettings.codeEditor.wordWrap.label',
    'appearanceSettings.codeEditor.showMinimap.label', 'appearanceSettings.codeEditor.lineNumbers.label',
    'appearanceSettings.codeEditor.fontSize.label',
  ],
};

/** Settings uses the same searchable, grouped list for phone navigation and the desktop sidebar. */
export default function SettingsSidebar({ activeTab, onChange }: SettingsSidebarProps) {
  const { t } = useTranslation('settings');
  // Preserve the filter on the phone while a result is open.
  const [query, setQuery] = useState('');
  const search = useRef<HTMLInputElement>(null);
  const nav = useRef<HTMLElement>(null);
  const normalized = query.trim().toLowerCase();
  const matches = (text: string) => text.toLowerCase().includes(normalized);
  const pages = normalized ? APPEARANCE_PAGES.flatMap(({ id, keywords }) => {
    const title = t(`display.pages.${id}`);
    const field = APPEARANCE_FIELDS[id].map((key) => t(key)).find(matches);
    return field || matches(`${title} ${keywords}`) ? [{ id, label: field || title }] : [];
  }) : [];
  const groups = GROUPS.map(({ name, tabs }) => {
    const title = t(`navigation.${name}`);
    const items = SETTINGS_MAIN_TABS.filter(({ id, keywords }) =>
      tabs.includes(id) && (
        matches(`${title} ${t(`mainTabs.${id === 'api' ? 'apiTokens' : id}`)} ${keywords}`)
        || (id === 'appearance' && pages.length)
      ));
    return { title, items };
  }).filter(({ items }) => items.length);

  // The indicator moves between real row positions, including translated or wrapped rows.
  useLayoutEffect(() => {
    const container = nav.current;
    if (!container) return;
    const active = container.querySelector<HTMLElement>('[aria-current="page"]');
    const sync = () => {
      if (!active || !active.offsetHeight) {
        container.removeAttribute('data-positioned');
        return;
      }
      container.style.setProperty('--indicator-y', `${active.offsetTop}px`);
      container.style.setProperty('--indicator-height', `${active.offsetHeight}px`);
      container.dataset.positioned = 'true';
    };
    sync();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(sync);
    observer.observe(container);
    if (active) observer.observe(active);
    return () => observer.disconnect();
  }, [activeTab, normalized, t]);

  return (
    <aside className="settings-sidebar">
      <div className="settings-search">
        <Search size={16} aria-hidden />
        <input
          ref={search}
          type="search"
          aria-label={t('navigation.search')}
          placeholder={t('navigation.search')}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'Escape' && query) {
              event.preventDefault();
              event.stopPropagation();
              setQuery('');
            } else if (event.key === 'Enter' && groups.length) {
              event.preventDefault();
              onChange(groups[0].items[0].id, pages[0]?.id, normalized);
            }
          }}
        />
        {query && (
          <button type="button" aria-label={t('navigation.clear')} onClick={() => {
            setQuery('');
            search.current?.focus();
          }}><X size={15} aria-hidden /></button>
        )}
      </div>
      <nav ref={nav} aria-label={t('mainTabs.label')} className="settings-navigation">
        <span aria-hidden className="settings-indicator" />
        {!groups.length && <p role="status" className="px-3 py-5 text-sm text-muted-foreground">{t('navigation.empty')}</p>}
        {groups.map(({ title, items }) => (
          <section key={title}>
            <h3>{title}</h3>
            {items.map(({ id, icon: Icon }) => {
              const label = t(`mainTabs.${id === 'api' ? 'apiTokens' : id}`);
              return (
                <div key={id}>
                  <button
                    type="button"
                    aria-current={activeTab === id ? 'page' : undefined}
                    className="settings-nav-item"
                    onClick={() => onChange(id, id === 'appearance' ? pages[0]?.id : undefined, normalized)}
                  >
                    <Icon className="settings-nav-icon" />
                    <span>{label}</span>
                    <ChevronRight className="settings-nav-chevron" aria-hidden size={16} />
                  </button>
                  {id === 'appearance' && pages.map((page) => (
                    <button
                      key={page.id} type="button" className="settings-search-result"
                      onClick={() => onChange('appearance', page.id, normalized)}
                    >
                      {page.label}
                      <ChevronRight aria-hidden size={14} />
                    </button>
                  ))}
                </div>
              );
            })}
          </section>
        ))}
      </nav>
    </aside>
  );
}
