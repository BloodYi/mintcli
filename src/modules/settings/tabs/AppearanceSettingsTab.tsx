import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useUiPreferences, useSetUiPreference } from '@/shared/context/UiPreferencesContext';
import {
  UI_FONT_SCALE_OPTIONS,
  UI_FONT_WEIGHT_OPTIONS,
  useUiAppearance,
} from '@/shared/hooks/useUiAppearance';
import type { CodeEditorSettingsState, ProjectSortOrder } from '@/shared/types';
import {
  AnimatedThemeSettings,
  readCompanionMode,
  subscribeCompanionMode,
  writeCompanionMode,
  type CompanionMode,
} from '@/modules/animated-themes';
import { LanguageSelector } from '@/modules/i18n';
import AppearanceThemePicker from '@/modules/settings/AppearanceThemePicker';
import SettingsCard from '@/modules/settings/SettingsCard';
import SettingsRow from '@/modules/settings/SettingsRow';
import SettingsSection from '@/modules/settings/SettingsSection';
import SettingsToggle from '@/modules/settings/SettingsToggle';

type AppearanceSettingsTabProps = {
  projectSortOrder: ProjectSortOrder;
  onProjectSortOrderChange: (value: ProjectSortOrder) => void;
  codeEditorSettings: CodeEditorSettingsState;
  onCodeEditorWordWrapChange: (value: boolean) => void;
  onCodeEditorShowMinimapChange: (value: boolean) => void;
  onCodeEditorLineNumbersChange: (value: boolean) => void;
  onCodeEditorFontSizeChange: (value: string) => void;
};

/** Rendered by Settings for the "appearance" tab, covering theme, project sorting and code editor preferences. */
export default function AppearanceSettingsTab({
  projectSortOrder,
  onProjectSortOrderChange,
  codeEditorSettings,
  onCodeEditorWordWrapChange,
  onCodeEditorShowMinimapChange,
  onCodeEditorLineNumbersChange,
  onCodeEditorFontSizeChange,
}: AppearanceSettingsTabProps) {
  const { t } = useTranslation('settings');
  const preferences = useUiPreferences();
  const setPreference = useSetUiPreference();
  const { settings: uiAppearance, update: updateUiAppearance } = useUiAppearance();
  const [companionMode, setCompanionMode] = useState<CompanionMode>(readCompanionMode);

  useEffect(() => subscribeCompanionMode(setCompanionMode), []);

  return (
    <div className="space-y-8">
      <SettingsSection title={t('appearanceSettings.theme.label')}>
        <SettingsCard>
          <AppearanceThemePicker />
        </SettingsCard>
      </SettingsSection>

      <AnimatedThemeSettings />

      <SettingsSection title="字体与阅读">
        <SettingsCard divided>
          <SettingsRow
            wideControl
            label="界面与聊天字体大小"
            description="实时缩放聊天消息、侧边栏与全局文字大小（与「UI 调整」中的字体缩放同步）。"
          >
            <div
              className="flex flex-wrap rounded-lg border border-border bg-card p-0.5"
              role="group"
              aria-label="界面与聊天字体大小"
            >
              {UI_FONT_SCALE_OPTIONS.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={uiAppearance.fontScale === option.value}
                  onClick={() => updateUiAppearance('fontScale', option.value)}
                  className="min-h-9 flex-auto whitespace-nowrap rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground aria-pressed:bg-primary/15 aria-pressed:text-primary"
                >
                  {option.label}
                </button>
              ))}
            </div>
          </SettingsRow>

          <SettingsRow
            wideControl
            label="字体加粗"
            description="提高聊天正文与界面文字粗细，在动态壁纸或高分屏下更清晰易读。"
          >
            <div
              className="flex flex-wrap rounded-lg border border-border bg-card p-0.5"
              role="group"
              aria-label="字体加粗"
            >
              {UI_FONT_WEIGHT_OPTIONS.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={uiAppearance.fontWeight === option.value}
                  onClick={() => updateUiAppearance('fontWeight', option.value)}
                  className="min-h-9 flex-auto whitespace-nowrap rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground aria-pressed:bg-primary/15 aria-pressed:text-primary"
                >
                  {option.label}
                </button>
              ))}
            </div>
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t('appearanceSettings.companion.title', { defaultValue: '桌边搭子（微进度陪伴）' })}>
        <SettingsCard>
          <SettingsRow
            wideControl
            label={t('appearanceSettings.companion.modeLabel', { defaultValue: '显示方式' })}
            description={t('appearanceSettings.companion.description', { defaultValue: '在输入框桌边显示工作状态小搭子，统一适配 Antigravity、Codex 与 Claude Code' })}
          >
            <div className="flex flex-wrap rounded-lg border border-border bg-card p-0.5" role="group" aria-label={t('appearanceSettings.companion.title', { defaultValue: '桌边搭子' })}>
              {(['dynamic', 'static', 'off'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={companionMode === mode}
                  onClick={() => writeCompanionMode(mode)}
                  className="min-h-9 flex-auto whitespace-nowrap rounded-md px-2 py-1 text-xs font-medium text-muted-foreground hover:text-foreground aria-pressed:bg-primary/15 aria-pressed:text-primary"
                >
                  {t(`appearanceSettings.companion.${mode}`, {
                    defaultValue: mode === 'dynamic' ? '动态动画' : mode === 'static' ? '静态换装' : '关闭',
                  })}
                </button>
              ))}
            </div>
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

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
              value={projectSortOrder}
              onChange={(event) => onProjectSortOrderChange(event.target.value as ProjectSortOrder)}
              className="w-full touch-manipulation rounded-lg border border-input bg-card p-2.5 text-sm text-foreground focus:border-primary focus:ring-1 focus:ring-primary sm:w-36"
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
              value={codeEditorSettings.fontSize}
              onChange={(event) => onCodeEditorFontSizeChange(event.target.value)}
              className="w-full touch-manipulation rounded-lg border border-input bg-card p-2.5 text-sm text-foreground focus:border-primary focus:ring-1 focus:ring-primary sm:w-28"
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
    </div>
  );
}
