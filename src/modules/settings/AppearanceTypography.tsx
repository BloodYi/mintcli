import { useLayoutEffect, useRef, useState } from 'react';
import { Check, Moon, Sun } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useAnimatedThemes } from '@/modules/animated-themes';
import SettingsCard from '@/modules/settings/SettingsCard';
import SettingsChoice from '@/modules/settings/SettingsChoice';
import SettingsRow from '@/modules/settings/SettingsRow';
import SettingsSection from '@/modules/settings/SettingsSection';
import { UI_TEXT_PALETTES } from '@/shared/constants';
import { useTheme } from '@/shared/context/ThemeContext';
import { UI_FONT_SCALE_OPTIONS, UI_FONT_WEIGHT_OPTIONS } from '@/shared/hooks/useUiAppearance';
import type { useUiAppearance } from '@/shared/hooks/useUiAppearance';
import type { UiTextColor, UiTextTone } from '@/shared/types';

const TONES: UiTextTone[] = ['theme', 'contrast', 'soft', 'warm', 'blue', 'green', 'plum', 'custom'];

// Measure the actual opaque sRGB swatches, including the active skin. A wallpaper
// has no single luminance, so it is deliberately excluded from this figure.
function luminance(color: string) {
  const channels = /^rgb\((\d+),\s*(\d+),\s*(\d+)\)$/.exec(color);
  if (!channels) return null;
  const [red, green, blue] = channels.slice(1).map((channel) => {
    const value = Number(channel) / 255;
    return value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4;
  });
  return .2126 * red + .7152 * green + .0722 * blue;
}

/** The Text page in Appearance previews both modes while editing one account preference. */
export default function AppearanceTypography({ settings, update }: Pick<ReturnType<typeof useUiAppearance>, 'settings' | 'update'>) {
  const { t } = useTranslation('settings');
  const { isDarkMode, themeMode } = useTheme();
  const backdrop = useAnimatedThemes();
  const skin = themeMode === 'dark' || themeMode === 'light' || themeMode === 'system' ? undefined : themeMode;
  const preview = useRef<HTMLDivElement>(null);
  // Recalculate when either preview's text or background changes.
  const [ratios, setRatios] = useState<string[]>([]);
  // Users can edit the other mode without switching the entire application to it.
  const [mode, setMode] = useState<'light' | 'dark'>(isDarkMode ? 'dark' : 'light');
  // While dragging, only the sample changes. Commit the final color once on release.
  const [drag, setDrag] = useState<UiTextColor | null>(null);
  const color = drag ?? settings.customTextColor[mode];
  const commit = (next: UiTextColor) => {
    update('customTextColor', { ...settings.customTextColor, [mode]: next });
    setDrag(null);
  };
  const labels = (key: string) => t(`display.${key}`);

  useLayoutEffect(() => {
    if (!preview.current) return;
    setRatios(Array.from(preview.current.children, (node) => {
      const style = getComputedStyle(node);
      const text = luminance(style.color);
      const background = luminance(style.backgroundColor);
      if (text === null || background === null) return '';
      return ((Math.max(text, background) + .05) / (Math.min(text, background) + .05)).toFixed(1);
    }));
  }, [drag, mode, settings.customTextColor, settings.textTone, skin]);

  return (
    <>
      <div ref={preview} className="settings-text-preview" role="group" aria-label={labels('preview')}>
        {(['light', 'dark'] as const).map((variant, index) => {
          const Icon = variant === 'light' ? Sun : Moon;
          const sample = mode === variant ? drag : null;
          return (
            <div
              key={variant} className={variant === 'dark' ? 'dark' : ''}
              data-theme-scope={variant} data-theme-skin={skin}
              style={sample ? {
                color: `hsl(${sample.hue} ${sample.saturation}% ${sample.lightness}%)`,
              } : undefined}
            >
              <span>
                <Icon size={14} aria-hidden />{t(`appearanceSettings.theme.${variant}`)}
                {ratios[index] && (
                  <span className="settings-contrast" title={labels('contrast')}>
                    <span className="sr-only">{labels('contrast')} </span>{ratios[index]}∶1
                  </span>
                )}
              </span>
              <p>{labels('previewText')}</p>
              <small style={sample ? {
                color: `hsl(${sample.hue} ${sample.saturation / 2}% ${variant === 'light' ? 30 : 74}%)`,
              } : undefined}>{labels('previewDetail')}</small>
            </div>
          );
        })}
      </div>
      {backdrop?.activeTheme && backdrop.intensity !== 'off' && settings.readingMode === 'custom' && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
          {labels('wallpaperWarning')}
          <button type="button" className="min-h-11 text-foreground underline underline-offset-4"
            onClick={() => update('readingMode', 'standard')}>{labels('standardReading')}</button>
        </div>
      )}
      <SettingsSection title={labels('fontColor')} description={labels('fontHint')}>
        <div className="settings-tone-grid" role="group" data-setting-label={labels('fontColor')} aria-label={labels('fontColor')}>
          {TONES.map((tone) => {
            const selected = settings.textTone === tone;
            const palette = tone === 'theme' || tone === 'custom' ? undefined : UI_TEXT_PALETTES[tone];
            const custom = settings.customTextColor[isDarkMode ? 'dark' : 'light'];
            const ink = palette?.[isDarkMode ? 'dark' : 'light'][0];
            return (
              <button
                key={tone} type="button" aria-pressed={selected}
                onClick={() => update('textTone', tone)}
              >
                <span
                  aria-hidden className={isDarkMode ? 'settings-tone-sample dark' : 'settings-tone-sample'}
                  data-theme-scope={isDarkMode ? 'dark' : 'light'} data-theme-skin={skin}
                  style={{
                    color: ink ? `hsl(${ink})` : tone === 'custom'
                      ? `hsl(${custom.hue} ${custom.saturation}% ${custom.lightness}%)` : undefined,
                  }}
                >Aa</span>
                {labels(`tone.${tone}`)}
                {selected && <Check size={14} aria-hidden />}
              </button>
            );
          })}
        </div>
        {settings.textTone === 'custom' && (
          <SettingsCard className="settings-custom-color">
            <SettingsChoice
              label={labels('mode')} value={mode} onChange={setMode}
              options={(['light', 'dark'] as const).map((value) => ({ value, label: t(`appearanceSettings.theme.${value}`) }))}
            />
            <p className="text-xs leading-relaxed text-muted-foreground">{labels('customHint')}</p>
            {(['hue', 'saturation', 'lightness'] as const).map((channel) => (
              <label key={channel}>
                <span>{labels(channel)}</span>
                <input
                  type="range" aria-label={labels(channel)} data-channel={channel}
                  min={channel === 'lightness' ? (mode === 'light' ? 10 : 82) : 0}
                  max={channel === 'hue' ? 360 : channel === 'saturation' ? 40 : mode === 'light' ? 24 : 96}
                  value={color[channel]}
                  onPointerDown={(event) => {
                    event.currentTarget.setPointerCapture?.(event.pointerId);
                    setDrag(color);
                  }}
                  onChange={(event) => {
                    const next = { ...color, [channel]: Number(event.target.value) };
                    if (drag) setDrag(next);
                    else commit(next);
                  }}
                  onPointerUp={() => { if (drag) commit(drag); }}
                  onPointerCancel={() => setDrag(null)}
                  onBlur={() => { if (drag) commit(drag); }}
                />
                <output>{color[channel]}{channel === 'hue' ? '°' : '%'}</output>
              </label>
            ))}
          </SettingsCard>
        )}
      </SettingsSection>
      <SettingsSection title={labels('typography')}>
        <SettingsCard divided>
          <SettingsRow wideControl label={labels('fontSize')}>
            <SettingsChoice label={labels('fontSize')} value={settings.fontScale} options={UI_FONT_SCALE_OPTIONS}
              onChange={(value) => update('fontScale', value)} />
          </SettingsRow>
          <SettingsRow wideControl label={labels('weight')}>
            <SettingsChoice label={labels('weight')} value={settings.fontWeight} onChange={(value) => update('fontWeight', value)}
              options={UI_FONT_WEIGHT_OPTIONS.map(({ value }) => ({ value, label: labels(value === 'normal' ? 'standard' : value) }))} />
          </SettingsRow>
          <SettingsRow wideControl label={labels('density')}>
            <SettingsChoice label={labels('density')} value={settings.density} onChange={(value) => update('density', value)}
              options={(['compact', 'comfortable', 'spacious'] as const).map((value) => ({
                value, label: labels(value === 'comfortable' ? 'standard' : value),
              }))} />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>
    </>
  );
}
