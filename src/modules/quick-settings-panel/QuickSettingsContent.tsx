import {
  Bold,
  Brain,
  Eye,
  Mic,
  Monitor,
  Moon,
  Smartphone,
  Sun,
  Type,
  type LucideIcon,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { DarkModeToggle } from '@/shared/ui';
import { LanguageSelector } from '@/modules/i18n';
import { SETTING_ROW_CLASS } from '@/shared/constants';
import { useIsTouchMobileOrTablet } from '@/shared/hooks/useDeviceSettings';
import {
  UI_FONT_SCALE_OPTIONS,
  UI_FONT_WEIGHT_OPTIONS,
  useUiAppearance,
} from '@/shared/hooks/useUiAppearance';
import type { PreferenceToggleKey, QuickSettingsPreferences } from '@/shared/types';
import QuickSettingsSection from '@/modules/quick-settings-panel/QuickSettingsSection';
import QuickSettingsToggleRow from '@/modules/quick-settings-panel/QuickSettingsToggleRow';

/** Declarative description of one quick settings toggle row - its preference key, translation key and icon - so the rows can be rendered from a list instead of hand-written. */
type PreferenceToggleItem = {
  key: PreferenceToggleKey;
  labelKey: string;
  icon: LucideIcon;
};

const TOOL_DISPLAY_TOGGLES: PreferenceToggleItem[] = [
  {
    key: 'showRawParameters',
    labelKey: 'quickSettings.showRawParameters',
    icon: Eye,
  },
  {
    key: 'showThinking',
    labelKey: 'quickSettings.showThinking',
    icon: Brain,
  },
];

const INPUT_SETTING_TOGGLES: PreferenceToggleItem[] = [
  {
    key: 'voiceEnabled',
    labelKey: 'quickSettings.voiceEnabled',
    icon: Mic,
  },
];

type QuickSettingsContentProps = {
  isDarkMode: boolean;
  preferences: QuickSettingsPreferences;
  onPreferenceChange: (key: PreferenceToggleKey, value: boolean) => void;
};

/** Rendered by QuickSettingsPanelView to show the drawer's appearance, tool display and input preference rows. */
export default function QuickSettingsContent({
  isDarkMode,
  preferences,
  onPreferenceChange,
}: QuickSettingsContentProps) {
  const { t } = useTranslation('settings');
  const { settings: uiAppearance, update: updateUiAppearance } = useUiAppearance();
  const isTouchMobileOrTablet = useIsTouchMobileOrTablet();
  const inputSettingToggles = preferences.voiceEnabled
    ? INPUT_SETTING_TOGGLES
    : INPUT_SETTING_TOGGLES.filter(({ key }) => key !== 'voiceEnabled');

  const renderToggleRows = (items: PreferenceToggleItem[]) => (
    items.map(({ key, labelKey, icon }) => (
      <QuickSettingsToggleRow
        key={key}
        label={t(labelKey)}
        icon={icon}
        checked={preferences[key]}
        onCheckedChange={(value) => onPreferenceChange(key, value)}
      />
    ))
  );

  return (
    <div className="flex-1 space-y-6 overflow-y-auto overflow-x-hidden bg-background p-4">
      <QuickSettingsSection title={t('quickSettings.sections.appearance')}>
        <div className={SETTING_ROW_CLASS}>
          <span className="flex items-center gap-2 text-sm text-foreground">
            {isDarkMode ? (
              <Moon className="h-4 w-4 text-muted-foreground" />
            ) : (
              <Sun className="h-4 w-4 text-muted-foreground" />
            )}
            {t('quickSettings.darkMode')}
          </span>
          <DarkModeToggle />
        </div>
        <div className="space-y-2">
          <span className="text-sm">阅读模式</span>
          <div className="grid grid-cols-3 gap-1" role="group" aria-label="阅读模式">
            {([['custom', '个性化'], ['standard', '标准'], ['minimal', '极简']] as const).map(([key, label]) => (
              <button type="button" key={key} aria-pressed={uiAppearance.readingMode === key}
                className="min-h-10 rounded-lg border text-xs aria-pressed:border-primary aria-pressed:bg-primary/10 aria-pressed:text-primary"
                onClick={() => updateUiAppearance('readingMode', key)}>{label}</button>
            ))}
          </div>
        </div>
        <LanguageSelector compact />
        <div className="space-y-1.5 rounded-lg border border-border/50 bg-muted/30 p-3">
          <div className="flex items-center justify-between text-sm text-foreground">
            <span className="flex items-center gap-2">
              <Type className="h-4 w-4 text-muted-foreground" />
              字体大小
            </span>
            <span className="text-xs text-muted-foreground">
              {UI_FONT_SCALE_OPTIONS.find((item) => item.value === uiAppearance.fontScale)?.label ?? '100%'}
            </span>
          </div>
          <div className="grid grid-cols-5 gap-1" role="group" aria-label="快速调整字体大小">
            {UI_FONT_SCALE_OPTIONS.map((option) => (
              <button
                key={option.value}
                type="button"
                aria-pressed={uiAppearance.fontScale === option.value}
                onClick={() => updateUiAppearance('fontScale', option.value)}
                className="rounded-md border border-transparent py-1 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-background/80 hover:text-foreground aria-pressed:border-primary/40 aria-pressed:bg-primary/15 aria-pressed:text-primary"
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>
        <div className="space-y-1.5 rounded-lg border border-border/50 bg-muted/30 p-3">
          <div className="flex items-center justify-between text-sm text-foreground">
            <span className="flex items-center gap-2">
              <Bold className="h-4 w-4 text-muted-foreground" />
              字体加粗
            </span>
          </div>
          <div className="grid grid-cols-3 gap-1" role="group" aria-label="快速调整字体加粗">
            {UI_FONT_WEIGHT_OPTIONS.map((option) => (
              <button
                key={option.value}
                type="button"
                aria-pressed={uiAppearance.fontWeight === option.value}
                onClick={() => updateUiAppearance('fontWeight', option.value)}
                className="rounded-md border border-transparent py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-background/80 hover:text-foreground aria-pressed:border-primary/40 aria-pressed:bg-primary/15 aria-pressed:text-primary"
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>
      </QuickSettingsSection>

      <QuickSettingsSection title={t('quickSettings.sections.toolDisplay')}>
        {renderToggleRows(TOOL_DISPLAY_TOGGLES)}
      </QuickSettingsSection>

      <QuickSettingsSection title={t('quickSettings.sections.inputSettings')}>
        <div className={SETTING_ROW_CLASS}>
          <span className="flex items-center gap-2 text-sm text-foreground">
            {isTouchMobileOrTablet ? (
              <Smartphone className="h-4 w-4 text-muted-foreground" />
            ) : (
              <Monitor className="h-4 w-4 text-muted-foreground" />
            )}
            {t('quickSettings.enterKeyBehavior', { defaultValue: '回车键行为' })}
          </span>
          <span className="rounded-md border border-border/60 bg-background/80 px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
            {isTouchMobileOrTablet
              ? t('quickSettings.enterBehaviorTouch', { defaultValue: 'Enter 换行' })
              : t('quickSettings.enterBehaviorDesktop', { defaultValue: 'Enter 发送' })}
          </span>
        </div>
        <p className="ml-3 text-xs text-muted-foreground">
          {t('quickSettings.enterKeyBehaviorDescription', {
            defaultValue: '按设备自动适配：电脑按 Enter 直接发送（Shift+Enter 换行），手机和平板按 Enter 换行（点击发送按钮或按 Ctrl+Enter 发送）。',
          })}
        </p>
        {renderToggleRows(inputSettingToggles)}
      </QuickSettingsSection>
    </div>
  );
}
