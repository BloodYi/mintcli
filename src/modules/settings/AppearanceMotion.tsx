import { useState, useSyncExternalStore } from 'react';
import { ChevronRight, Palette, RotateCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { readCompanionMode, subscribeCompanionMode, writeCompanionMode } from '@/modules/animated-themes';
import SettingsCard from '@/modules/settings/SettingsCard';
import SettingsChoice from '@/modules/settings/SettingsChoice';
import SettingsRow from '@/modules/settings/SettingsRow';
import SettingsSection from '@/modules/settings/SettingsSection';
import SettingsToggle from '@/modules/settings/SettingsToggle';
import { useSettingsMedia } from '@/modules/settings/hooks/useSettingsMedia';
import type { useUiAppearance } from '@/shared/hooks/useUiAppearance';

/** The Motion page previews settings transitions without needing to leave the page. */
export default function AppearanceMotion({ settings, update }: Pick<ReturnType<typeof useUiAppearance>, 'settings' | 'update'>) {
  const { t } = useTranslation('settings');
  const labels = (key: string) => t(`display.${key}`);
  const systemReduced = useSettingsMedia('(prefers-reduced-motion: reduce)');
  const reduced = systemReduced || settings.reducedMotion;
  const companionMode = useSyncExternalStore(subscribeCompanionMode, readCompanionMode);
  // Remount only the sample on replay, leaving focus on the activating control.
  const [replay, setReplay] = useState(0);
  return (
    <>
      <div className="settings-motion-demo">
        <div key={`${replay}-${settings.slideMotion}-${settings.accentGradient}`} className="settings-motion-sample settings-pane-enter">
          <Palette aria-hidden size={18} />
          {labels('preview')}
          <ChevronRight className="ml-auto" size={16} aria-hidden />
        </div>
        <button type="button" disabled={reduced || settings.slideMotion === 'off'} onClick={() => setReplay((count) => count + 1)}>
          <RotateCw aria-hidden size={14} />{labels('replay')}
        </button>
      </div>
      <SettingsSection title={labels('motionTitle')}>
        <SettingsCard divided>
          <SettingsRow wideControl label={labels('gradient')} description={labels('gradientHint')}>
            <SettingsChoice label={labels('gradient')} value={settings.accentGradient} onChange={(value) => update('accentGradient', value)}
              options={(['off', 'soft', 'vivid'] as const).map((value) => ({ value, label: labels(value === 'soft' ? 'tone.soft' : value) }))} />
          </SettingsRow>
          <SettingsRow wideControl label={labels('speed')} description={reduced ? labels(systemReduced ? 'systemReduced' : 'reduced') : undefined}>
            <SettingsChoice label={labels('speed')} value={settings.slideMotion} onChange={(value) => update('slideMotion', value)}
              disabled={reduced} options={(['off', 'fast', 'normal', 'slow'] as const).map((value) => ({
                value, label: labels(value === 'normal' ? 'standard' : value),
              }))} />
          </SettingsRow>
          <SettingsRow label={labels('reduce')} description={labels('reduceHint')}>
            <SettingsToggle ariaLabel={labels('reduce')} checked={settings.reducedMotion} onChange={(value) => update('reducedMotion', value)} />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title={t('appearanceSettings.companion.title')}>
        <SettingsCard>
          <SettingsRow wideControl label={t('appearanceSettings.companion.modeLabel')} description={t('appearanceSettings.companion.description')}>
            <SettingsChoice label={t('appearanceSettings.companion.title')} value={companionMode} onChange={writeCompanionMode}
              options={(['dynamic', 'static', 'off'] as const).map((value) => ({ value, label: t(`appearanceSettings.companion.${value}`) }))} />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>
    </>
  );
}
