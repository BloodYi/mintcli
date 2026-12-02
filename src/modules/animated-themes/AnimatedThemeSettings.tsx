import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { BackdropIntensity } from '@/modules/animated-themes/context/AnimatedThemesContext';
import { useAnimatedThemes } from '@/modules/animated-themes/context/useAnimatedThemes';
import { useTheme, type SkinAppearance } from '@/shared/context/ThemeContext';
import type { AnimatedThemeId } from '@/shared/types';
import { Button } from '@/shared/ui';

const PACKS = ['bella', 'mygo'] as const satisfies readonly AnimatedThemeId[];
const INTENSITIES: readonly BackdropIntensity[] = ['standard', 'subtle', 'off'];
const APPEARANCES: readonly SkinAppearance[] = ['light', 'dark', 'system'];

/** Used by AppearanceSettingsTab to configure Bilibili-style dynamic theme modes, brightness, and custom media. */
export default function AnimatedThemeSettings() {
  const { t } = useTranslation('settings', { keyPrefix: 'appearanceSettings.animatedThemes' });
  const { t: tTheme } = useTranslation('settings', { keyPrefix: 'appearanceSettings.theme' });
  const { themeMode, setThemeMode, skinAppearance, setSkinAppearance } = useTheme();
  const context = useAnimatedThemes();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  if (!context) return null;
  const { intensity, customBackdrops, ready, setIntensity, uploadBackdrop, resetBackdrop } = context;

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setFailed(false);
    try {
      await action();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  const handleUpload = (id: AnimatedThemeId, file: File | undefined) => {
    if (!file) return;
    void run(async () => {
      await uploadBackdrop(id, file);
      setThemeMode(id);
    });
  };

  return (
    <section className="space-y-3" aria-labelledby="animated-theme-title">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id="animated-theme-title" className="text-sm font-semibold text-muted-foreground">{t('title')}</h3>
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-lg border border-border bg-card p-0.5" role="group" aria-label={t('appearanceLabel')}>
            {APPEARANCES.map((mode) => (
              <button
                key={mode}
                type="button"
                aria-pressed={skinAppearance === mode}
                onClick={() => setSkinAppearance(mode)}
                className="rounded-md px-2.5 py-1 text-xs font-medium text-muted-foreground hover:text-foreground aria-pressed:bg-primary/15 aria-pressed:text-primary"
              >
                {tTheme(mode)}
              </button>
            ))}
          </div>
          <div className="inline-flex rounded-lg border border-border bg-card p-0.5" role="group" aria-label={t('intensityLabel')}>
            {INTENSITIES.map((level) => (
              <button
                key={level}
                type="button"
                disabled={busy}
                aria-pressed={intensity === level}
                onClick={() => void run(() => setIntensity(level))}
                className="rounded-md px-2.5 py-1 text-xs font-medium text-muted-foreground hover:text-foreground aria-pressed:bg-primary/15 aria-pressed:text-primary"
              >
                {t(`intensity.${level}`)}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="divide-y divide-border rounded-lg border border-border bg-card">
        {PACKS.map((id) => {
          const custom = customBackdrops[id];
          const active = themeMode === id;
          return (
            <div key={id} className="flex flex-wrap items-center justify-between gap-2 p-3">
              <div className="min-w-0">
                <h4 className="text-sm font-medium text-foreground">{t(id)}</h4>
                <p className="max-w-96 truncate text-xs text-muted-foreground">
                  {custom?.name ?? t('builtinReady')}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant={active ? 'outline' : 'secondary'}
                  size="sm"
                  disabled={busy || active}
                  onClick={() => setThemeMode(id)}
                >
                  {t(active ? 'activeTheme' : 'useTheme')}
                </Button>
                {custom && (
                  <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => void run(() => resetBackdrop(id))}>
                    {t('restoreBuiltin')}
                  </Button>
                )}
                <label className="inline-flex cursor-pointer items-center rounded-md border border-border px-3 py-1.5 text-xs font-medium hover:bg-accent focus-within:ring-2 focus-within:ring-ring">
                  <input
                    type="file"
                    accept="image/png,image/jpeg,image/webp,image/gif,image/avif,video/mp4,video/webm"
                    className="sr-only"
                    aria-label={`${t('import')} · ${t(id)}`}
                    disabled={busy || !ready}
                    onChange={(event) => {
                      handleUpload(id, event.currentTarget.files?.[0]);
                      event.currentTarget.value = '';
                    }}
                  />
                  {t(custom ? 'replace' : 'import')}
                </label>
              </div>
            </div>
          );
        })}
      </div>

      {busy && <p role="status" className="text-xs text-muted-foreground">{t('importing')}</p>}
      {failed && <p role="alert" className="text-xs text-destructive">{t('importFailed')}</p>}
      <p className="text-xs text-muted-foreground">{t('localStorage')}</p>
    </section>
  );
}
