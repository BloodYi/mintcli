import { Check, Monitor, Moon, Sun } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { THEME_SKINS } from '@/shared/constants';
import { useTheme } from '@/shared/context/ThemeContext';
import { cn } from '@/shared/utils';

const SKIN_APPEARANCES = [
  { id: 'system', icon: Monitor, labelKey: 'appearanceSettings.theme.auto' },
  { id: 'light', icon: Sun, labelKey: 'appearanceSettings.theme.light' },
  { id: 'dark', icon: Moon, labelKey: 'appearanceSettings.theme.dark' },
] as const;

const DYNAMIC_COVERS = {
  bella: { light: 'themes/bella-light-4k-cover.webp', dark: 'themes/bella-dark-4k-cover.webp' },
  bellaSunset: { light: 'themes/bellaSunset.webp', dark: 'themes/bellaSunset.webp' },
  aris: { light: 'themes/aris-desktop.webp', dark: 'themes/aris-desktop.webp' },
  mygo: { light: 'themes/mygo-light-4k-cover.webp', dark: 'themes/mygo-dark-4k-cover.webp' },
  gbc: { light: 'themes/gbc-light-4k-cover.webp', dark: 'themes/gbc-dark-4k-cover.webp' },
  oregairu: { light: 'themes/oregairu-v2-light.webp', dark: 'themes/oregairu-v2-dark.webp' },
  mujica: { light: 'themes/mujica-light-4k-cover.webp', dark: 'themes/mujica-dark-4k-cover.webp' },
} as const;

/** Used by AppearanceSettingsTab to preview and apply MintCLI's installed themes. */
export default function AppearanceThemePicker() {
  const { t } = useTranslation('settings');
  const { isDarkMode, themeMode, setThemeMode, skinAppearance, setSkinAppearance } = useTheme();
  const variant = isDarkMode ? 'dark' : 'light';

  const selectedSkin = THEME_SKINS.find((skin) => skin.id === themeMode);
  const mode = selectedSkin ? skinAppearance : themeMode;
  const skins = [null, ...THEME_SKINS];

  return (
    <div className="settings-stack">
      <div className="settings-mode">
        <h3>{t('display.mode')}</h3>
        <div className="settings-options" role="group" aria-label={t('display.mode')}>
          {SKIN_APPEARANCES.map(({ id, icon: Icon, labelKey }) => (
            <button type="button" key={id} aria-pressed={mode === id} onClick={() => {
              setSkinAppearance(id);
              if (!selectedSkin) setThemeMode(id);
            }}>
              <Icon size={15} aria-hidden />{t(labelKey)}
            </button>
          ))}
        </div>
      </div>
      <section className="space-y-3">
        <h3 className="settings-section-title">{t('display.skins')}</h3>
        <div className="settings-theme-grid" role="group" aria-label={t('display.skins')}>
          {skins.map((skin) => {
            const cover = skin && skin.id in DYNAMIC_COVERS
              ? DYNAMIC_COVERS[skin.id as keyof typeof DYNAMIC_COVERS][variant] : null;
            const selected = skin ? themeMode === skin.id : !selectedSkin;
            const label = skin ? t(`appearanceSettings.skins.${skin.label}`) : t('display.default');
            return (
              <button
                key={skin?.id ?? 'default'} type="button" className="settings-theme"
                aria-pressed={selected} title={label}
                onClick={() => {
                  if (!selectedSkin && (mode === 'light' || mode === 'dark' || mode === 'system')) {
                    setSkinAppearance(mode);
                  }
                  if (skin) setThemeMode(skin.id);
                  else if (selectedSkin) setThemeMode(skinAppearance);
                }}
              >
                <span
                  aria-hidden
                  data-theme-scope={variant}
                  data-theme-skin={skin?.id}
                  className={cn('settings-theme-window', isDarkMode && 'dark')}
                >
                  {cover && <img src={`${import.meta.env.BASE_URL}${cover}`} loading="lazy" alt="" />}
                  <span className="settings-theme-rail"><i /><i /><i /></span>
                  <span className="settings-theme-lines"><i /><i /><i /></span>
                  {selected && <span className="settings-theme-check"><Check size={13} strokeWidth={3} /></span>}
                </span>
                <span className="settings-theme-name">
                  <span>{label}</span>
                  {cover && <span aria-hidden className="settings-live-dot" title={t('appearanceSettings.skins.dynamicBadge')} />}
                </span>
              </button>
            );
          })}
        </div>
        <p className="text-xs text-muted-foreground">
          {t('appearanceSettings.skins.sources')}{' '}
          <a href="https://github.com/yuhaojie217/antigravity-community-kit" target="_blank" rel="noreferrer" className="underline underline-offset-2 hover:text-foreground">Antigravity Community Kit</a>
        </p>
      </section>
    </div>
  );
}
