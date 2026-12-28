import { Check, Monitor, Moon, Sun } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { THEME_SKINS } from '@/shared/constants';
import { useTheme } from '@/shared/context/ThemeContext';
import { cn } from '@/shared/utils';

const BUILT_IN_MODES = [
  { id: 'light', icon: Sun },
  { id: 'dark', icon: Moon },
  { id: 'system', icon: Monitor },
] as const;

const SKIN_APPEARANCES = [
  { id: 'light', icon: Sun, labelKey: 'appearanceSettings.theme.light' },
  { id: 'dark', icon: Moon, labelKey: 'appearanceSettings.theme.dark' },
  { id: 'system', icon: Monitor, labelKey: 'appearanceSettings.theme.auto' },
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

  return (
    <div className="space-y-3 p-3 sm:p-4" role="group" aria-label={t('appearanceSettings.theme.label')}>
      <div className="grid grid-cols-3 gap-2">
        {BUILT_IN_MODES.map(({ id, icon: Icon }) => (
          <button
            key={id}
            type="button"
            aria-pressed={themeMode === id}
            onClick={() => setThemeMode(id)}
            className="flex min-h-10 flex-wrap items-center justify-center gap-1.5 rounded-lg border border-border bg-card px-2 py-2 text-xs font-medium text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring aria-pressed:border-primary aria-pressed:bg-accent sm:text-sm"
          >
            <Icon aria-hidden="true" className="h-4 w-4 shrink-0" />
            {t(`appearanceSettings.theme.${id}`)}
          </button>
        ))}
      </div>

      <div className="grid grid-cols-2 gap-2 sm:gap-3">
        {THEME_SKINS.map((skin) => {
          const dynamicCover = 'animated' in skin && skin.animated && skin.id in DYNAMIC_COVERS
            ? DYNAMIC_COVERS[skin.id as keyof typeof DYNAMIC_COVERS]
            : null;
          const isDynamic = dynamicCover !== null;
          const supportsDualMode = skin.appearance === 'system';
          const selected = themeMode === skin.id;
          return (
            <div
              key={skin.id}
              className={cn(
                'min-w-0 overflow-hidden rounded-lg border bg-card p-1.5 transition-colors',
                selected ? 'border-primary' : 'border-border',
              )}
            >
              <button
                type="button"
                aria-pressed={selected}
                onClick={() => setThemeMode(skin.id)}
                className="block w-full text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span
                  aria-hidden="true"
                  data-theme-skin={skin.id}
                  className={cn(
                    'relative flex h-16 overflow-hidden rounded-md border border-border bg-background sm:h-20',
                    supportsDualMode && isDarkMode && 'dark',
                  )}
                >
                  {dynamicCover && (
                    <img
                      src={`${import.meta.env.BASE_URL}${dynamicCover[variant]}`}
                      loading={skin.id === 'oregairu' ? 'lazy' : undefined}
                      alt=""
                      className="pointer-events-none absolute inset-0 h-full w-full object-cover object-[68%_24%] opacity-70"
                    />
                  )}
                  <span className="relative flex w-[31%] shrink-0 flex-col gap-1.5 border-r border-border bg-card/85 p-2">
                    <span className="h-1 w-3/4 rounded-full bg-primary" />
                    <span className="h-1 w-full rounded-full bg-muted-foreground/40" />
                    <span className="h-1 w-3/4 rounded-full bg-muted-foreground/40" />
                  </span>
                  <span className="relative flex min-w-0 flex-1 flex-col items-start justify-center gap-1.5 px-2.5">
                    <span className="h-1 w-2/3 rounded-full bg-foreground/60" />
                    <span className="h-1 w-1/2 rounded-full bg-muted-foreground/50" />
                    <span className="mt-1 h-2.5 w-1/3 self-end rounded-full bg-primary" />
                  </span>
                </span>
                <span className="flex min-h-8 items-center justify-between gap-1 px-1.5 pt-1 text-xs font-medium text-foreground sm:text-sm">
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate">{t(`appearanceSettings.skins.${skin.label}`)}</span>
                    {isDynamic && (
                      <span className="shrink-0 rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-semibold leading-none text-primary">
                        {t('appearanceSettings.skins.dynamicBadge')}
                      </span>
                    )}
                  </span>
                  <Check aria-hidden="true" className={cn('h-4 w-4 shrink-0 text-primary', !selected && 'invisible')} />
                </span>
              </button>

              {supportsDualMode && (
                // Each dual-mode skin chooses its own light, dark or automatic (follow the OS) appearance here.
                <div className="mt-1 grid grid-cols-3 gap-1 px-1 pb-0.5">
                  {SKIN_APPEARANCES.map(({ id: appearance, icon: Icon, labelKey }) => (
                    <button
                      key={appearance}
                      type="button"
                      aria-pressed={selected && skinAppearance === appearance}
                      onClick={() => {
                        setSkinAppearance(appearance);
                        setThemeMode(skin.id);
                      }}
                      className="flex min-w-0 items-center justify-center gap-1 rounded-md border border-border/80 px-1 py-1 text-[11px] font-medium text-muted-foreground hover:bg-accent hover:text-foreground aria-pressed:border-primary aria-pressed:bg-primary/15 aria-pressed:text-primary"
                    >
                      {/* Two theme cards per row leave too little room for icon + label on phones; the label alone fits. */}
                      <Icon aria-hidden="true" className="hidden h-3 w-3 shrink-0 sm:block" />
                      <span className="truncate">{t(labelKey)}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <p className="flex flex-wrap gap-x-2 gap-y-1 px-1 text-xs text-muted-foreground">
        {t('appearanceSettings.skins.sources')}
        <a href="https://github.com/yuhaojie217/antigravity-community-kit" target="_blank" rel="noreferrer" className="underline underline-offset-2 hover:text-foreground">Antigravity Community Kit</a>
      </p>
    </div>
  );
}
