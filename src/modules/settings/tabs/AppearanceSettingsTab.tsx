import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { RotateCcw, Undo2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { AnimatedThemeSettings } from '@/modules/animated-themes';
import { LanguageSelector } from '@/modules/i18n';
import AppearanceMotion from '@/modules/settings/AppearanceMotion';
import AppearanceThemePicker from '@/modules/settings/AppearanceThemePicker';
import AppearanceTypography from '@/modules/settings/AppearanceTypography';
import SettingsCard from '@/modules/settings/SettingsCard';
import SettingsChoice from '@/modules/settings/SettingsChoice';
import SettingsRow from '@/modules/settings/SettingsRow';
import SettingsSection from '@/modules/settings/SettingsSection';
import SettingsToggle from '@/modules/settings/SettingsToggle';
import { APPEARANCE_PAGES } from '@/shared/constants';
import { useUiPreferences, useSetUiPreference } from '@/shared/context/UiPreferencesContext';
import { SIDEBAR_WIDTH_MAX, SIDEBAR_WIDTH_MIN, useSidebarWidth } from '@/shared/hooks/useSidebarWidth';
import { useUiAppearance, writeUiAppearance } from '@/shared/hooks/useUiAppearance';
import type { UiAppearanceSettings } from '@/shared/hooks/useUiAppearance';
import type { AppearancePage, CodeEditorSettingsState, ProjectSortOrder } from '@/shared/types';

type PreferencesProps = {
  projectSortOrder: ProjectSortOrder;
  onProjectSortOrderChange: (value: ProjectSortOrder) => void;
  codeEditorSettings: CodeEditorSettingsState;
  onCodeEditorWordWrapChange: (value: boolean) => void;
  onCodeEditorShowMinimapChange: (value: boolean) => void;
  onCodeEditorLineNumbersChange: (value: boolean) => void;
  onCodeEditorFontSizeChange: (value: string) => void;
};

function Preferences({
  projectSortOrder, onProjectSortOrderChange, codeEditorSettings, onCodeEditorWordWrapChange,
  onCodeEditorShowMinimapChange, onCodeEditorLineNumbersChange, onCodeEditorFontSizeChange,
}: PreferencesProps) {
  const { t } = useTranslation('settings');
  const preferences = useUiPreferences();
  const setPreference = useSetUiPreference();
  return (
    <>
      <SettingsSection title={t('account.language')}>
        <SettingsCard>
          <LanguageSelector />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t('appearanceSettings.keepProjectsExpanded.section', { defaultValue: 'Sidebar' })}>
        <SettingsCard divided>
          <SettingsRow
            label={t('appearanceSettings.projectSorting.label')}
            description={t('appearanceSettings.projectSorting.description')}
          >
            <select
              aria-label={t('appearanceSettings.projectSorting.label')}
              value={projectSortOrder}
              onChange={(event) => onProjectSortOrderChange(event.target.value as ProjectSortOrder)}
              className="settings-select"
            >
              <option value="name">{t('appearanceSettings.projectSorting.alphabetical')}</option>
              <option value="date">{t('appearanceSettings.projectSorting.recentActivity')}</option>
            </select>
          </SettingsRow>
          <SettingsRow
            label={t('appearanceSettings.keepProjectsExpanded.label', { defaultValue: 'Keep projects expanded' })}
            description={t('appearanceSettings.keepProjectsExpanded.description', { defaultValue: 'Open several projects together and remember them after reloading.' })}
          >
            <SettingsToggle
              checked={preferences.keepProjectsExpanded}
              onChange={(value) => setPreference('keepProjectsExpanded', value)}
              ariaLabel={t('appearanceSettings.keepProjectsExpanded.label', { defaultValue: 'Keep projects expanded' })}
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t('appearanceSettings.codeEditor.title')}>
        <SettingsCard divided>
          <SettingsRow
            label={t('appearanceSettings.codeEditor.wordWrap.label')}
            description={t('appearanceSettings.codeEditor.wordWrap.description')}
          >
            <SettingsToggle
              checked={codeEditorSettings.wordWrap}
              onChange={onCodeEditorWordWrapChange}
              ariaLabel={t('appearanceSettings.codeEditor.wordWrap.label')}
            />
          </SettingsRow>

          <SettingsRow
            label={t('appearanceSettings.codeEditor.showMinimap.label')}
            description={t('appearanceSettings.codeEditor.showMinimap.description')}
          >
            <SettingsToggle
              checked={codeEditorSettings.showMinimap}
              onChange={onCodeEditorShowMinimapChange}
              ariaLabel={t('appearanceSettings.codeEditor.showMinimap.label')}
            />
          </SettingsRow>

          <SettingsRow
            label={t('appearanceSettings.codeEditor.lineNumbers.label')}
            description={t('appearanceSettings.codeEditor.lineNumbers.description')}
          >
            <SettingsToggle
              checked={codeEditorSettings.lineNumbers}
              onChange={onCodeEditorLineNumbersChange}
              ariaLabel={t('appearanceSettings.codeEditor.lineNumbers.label')}
            />
          </SettingsRow>

          <SettingsRow
            label={t('appearanceSettings.codeEditor.fontSize.label')}
            description={t('appearanceSettings.codeEditor.fontSize.description')}
          >
            <select
              aria-label={t('appearanceSettings.codeEditor.fontSize.label')}
              value={codeEditorSettings.fontSize}
              onChange={(event) => onCodeEditorFontSizeChange(event.target.value)}
              className="settings-select"
            >
              <option value="10">10px</option>
              <option value="11">11px</option>
              <option value="12">12px</option>
              <option value="13">13px</option>
              <option value="14">14px</option>
              <option value="15">15px</option>
              <option value="16">16px</option>
              <option value="18">18px</option>
              <option value="20">20px</option>
            </select>
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>
    </>
  );
}

type AppearanceSettingsTabProps = PreferencesProps & {
  page: AppearancePage;
  onPageChange: (page: AppearancePage) => void;
  highlight?: { query: string } | null;
};

/** Settings consolidates theme, typography, motion, layout and editing preferences in this panel. */
export default function AppearanceSettingsTab({ page, onPageChange, highlight, ...preferences }: AppearanceSettingsTabProps) {
  const { t } = useTranslation('settings');
  const labels = (key: string) => t(`display.${key}`);
  const { settings, update, reset } = useUiAppearance();
  const { width, setWidth, resetWidth } = useSidebarWidth();
  const panel = useRef<HTMLDivElement>(null);
  const id = useId();
  // Retain a reset snapshot briefly so a single accidental tap can be undone.
  const [undo, setUndo] = useState<{ settings: UiAppearanceSettings; width: number } | null>(null);
  useEffect(() => {
    if (!undo) return;
    const timer = window.setTimeout(() => setUndo(null), 5000);
    return () => window.clearTimeout(timer);
  }, [undo]);

  useLayoutEffect(() => {
    if (!highlight?.query || !panel.current) return;
    const match = Array.from(panel.current.querySelectorAll<HTMLElement>('[data-setting-label], h3, summary'))
      .find((element) => (element.dataset.settingLabel || element.textContent)?.toLowerCase().includes(highlight.query));
    if (!match) return;
    const frame = requestAnimationFrame(() => match.scrollIntoView?.({ block: 'center' }));
    match.classList.add('settings-found');
    const timer = window.setTimeout(() => match.classList.remove('settings-found'), 1200);
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(timer);
      match.classList.remove('settings-found');
    };
  }, [highlight, page]);

  const toggles = (keys: readonly ('compactTools' | 'sessionTabs' | 'mobileNav' | 'taskHome' | 'showTimelineMinimap' | 'enablePromptSuggestions' | 'autoAdvanceNextThread')[]) => (
    <SettingsCard divided>
      {keys.map((key) => (
        <SettingsRow key={key} label={labels(key)} description={labels(`${key}Hint`)}>
          <SettingsToggle ariaLabel={labels(key)} checked={settings[key]} onChange={(value) => update(key, value)} />
        </SettingsRow>
      ))}
    </SettingsCard>
  );

  return (
    <div className="settings-appearance">
      <div className="settings-tabs" role="tablist" aria-label={t('mainTabs.appearance')}>
        {APPEARANCE_PAGES.map(({ id: item }, index) => (
          <button
            key={item} type="button" role="tab" id={`${id}-${item}`}
            aria-controls={`${id}-panel`} aria-selected={page === item} tabIndex={page === item ? 0 : -1}
            onClick={() => onPageChange(item)}
            onKeyDown={(event) => {
              const last = APPEARANCE_PAGES.length - 1;
              const target = { ArrowLeft: index === 0 ? last : index - 1, ArrowRight: index === last ? 0 : index + 1,
                Home: 0, End: last }[event.key];
              if (target === undefined) return;
              event.preventDefault();
              const next = APPEARANCE_PAGES[target].id;
              onPageChange(next);
              document.getElementById(`${id}-${next}`)?.focus();
            }}
          >{labels(`pages.${item}`)}</button>
        ))}
      </div>
      <div ref={panel} id={`${id}-panel`} role="tabpanel" aria-labelledby={`${id}-${page}`} tabIndex={0}>
        <div key={page} className="settings-stack settings-pane-enter">
          {page === 'theme' && (
            <>
              <AppearanceThemePicker />
              <SettingsSection title={labels('chat')}>
                <SettingsCard divided>
                  <SettingsRow wideControl label={labels('reading')} description={labels('readingHint')}>
                    <SettingsChoice label={labels('reading')} value={settings.readingMode}
                      onChange={(value) => update('readingMode', value)}
                      options={(['custom', 'standard', 'minimal'] as const).map((value) => ({
                        value, label: labels(value === 'custom' ? 'personal' : value),
                      }))} />
                  </SettingsRow>
                  <SettingsRow label={labels('bubbles')} description={labels('bubblesHint')}>
                    <SettingsToggle checked={settings.showMessageBubbles} onChange={(value) => update('showMessageBubbles', value)} ariaLabel={labels('bubbles')} />
                  </SettingsRow>
                  <SettingsRow wideControl label={labels('corners')}>
                    <SettingsChoice label={labels('corners')} value={settings.cornerRadius}
                      onChange={(value) => update('cornerRadius', value)}
                      options={(['sharp', 'default', 'rounded'] as const).map((value) => ({ value, label: labels(value) }))} />
                  </SettingsRow>
                </SettingsCard>
              </SettingsSection>
              <AnimatedThemeSettings />
            </>
          )}
          {page === 'text' && <AppearanceTypography settings={settings} update={update} />}
          {page === 'motion' && <AppearanceMotion settings={settings} update={update} />}
          {page === 'layout' && (
            <>
              <SettingsSection title={labels('dimensions')}>
                <SettingsCard divided>
                  <SettingsRow wideControl label={labels('width')}>
                    <SettingsChoice label={labels('width')} value={settings.chatWidth} onChange={(value) => update('chatWidth', value)}
                      options={[
                        { value: 'narrow', label: `${labels('narrow')} (736px)` },
                        { value: 'standard', label: `${labels('standard')} (868px)` },
                        { value: 'wide', label: `${labels('wide')} (1152px)` },
                        { value: 'full', label: labels('full') },
                      ]} />
                  </SettingsRow>
                  <SettingsRow wideControl label={`${labels('sidebar')}（${width}px）`}>
                    <div className="settings-width-control">
                      <input type="range" aria-label={labels('sidebar')} min={SIDEBAR_WIDTH_MIN} max={SIDEBAR_WIDTH_MAX}
                        step={1} value={width} onChange={(event) => setWidth(Number(event.target.value))} />
                      <button type="button" onClick={resetWidth}>{labels('default')}</button>
                    </div>
                  </SettingsRow>
                  <SettingsRow wideControl label={labels('drawer')} description={labels('drawerHint')}>
                    <SettingsChoice label={labels('drawer')} value={settings.rightDrawerWidth} onChange={(value) => update('rightDrawerWidth', value)}
                      options={[
                        { value: 'narrow', label: `${labels('compact')} (320px)` },
                        { value: 'medium', label: `${labels('standard')} (368px)` },
                        { value: 'wide', label: `${labels('wide')} (480px)` },
                      ]} />
                  </SettingsRow>
                  <SettingsRow wideControl label={labels('quota')}>
                    <SettingsChoice label={labels('quota')} value={settings.quotaWidgetMode} onChange={(value) => update('quotaWidgetMode', value)}
                      options={(['auto', 'compact', 'expanded', 'hidden'] as const).map((value) => ({
                        value, label: labels(value === 'hidden' ? value : `${value}Quota`),
                      }))} />
                  </SettingsRow>
                </SettingsCard>
              </SettingsSection>
              <SettingsSection title={labels('shortcuts')}>
                {toggles(['compactTools', 'sessionTabs', 'mobileNav', 'taskHome', 'showTimelineMinimap'])}
              </SettingsSection>
            </>
          )}
          {page === 'preferences' && (
            <>
              <SettingsSection title={labels('behavior')}>
                {toggles(['enablePromptSuggestions', 'autoAdvanceNextThread'])}
              </SettingsSection>
              <Preferences {...preferences} />
            </>
          )}
        </div>
      </div>
      <div className="settings-reset">
        <p>{labels('resetHint')}</p>
        <button type="button" onClick={() => {
          if (undo) {
            writeUiAppearance(undo.settings);
            setWidth(undo.width);
            setUndo(null);
          } else {
            setUndo({ settings, width });
            reset();
            resetWidth();
          }
        }}>
          {undo ? <Undo2 size={15} aria-hidden /> : <RotateCcw size={15} aria-hidden />}
          {labels(undo ? 'undo' : 'reset')}
        </button>
      </div>
    </div>
  );
}
