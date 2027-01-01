import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { BackdropIntensity } from '@/modules/animated-themes/context/AnimatedThemesContext';
import { useAnimatedThemes } from '@/modules/animated-themes/context/useAnimatedThemes';
import { useTheme } from '@/shared/context/ThemeContext';
import type { AnimatedThemeId } from '@/shared/types';
import { Button } from '@/shared/ui';

const PACKS = ['bella', 'bellaSunset', 'aris', 'mygo', 'gbc', 'mujica', 'oregairu'] as const satisfies readonly AnimatedThemeId[];
const PACK_DESCRIPTIONS: Partial<Record<AnimatedThemeId, string>> = {
  aris: 'arisReady',
  bellaSunset: 'bellaSunsetReady',
  oregairu: 'oregairuReady',
};
const INTENSITIES: readonly BackdropIntensity[] = ['standard', 'subtle', 'off'];

/**
 * Used by AppearanceSettingsTab for what only the dynamic themes have: backdrop intensity and custom media.
 * Choosing a theme and its light/dark/auto appearance lives in AppearanceThemePicker, not here.
 */
export default function AnimatedThemeSettings() {
  const { t } = useTranslation('settings', { keyPrefix: 'appearanceSettings.animatedThemes' });
  const { t: tSkin } = useTranslation('settings', { keyPrefix: 'appearanceSettings.skins' });
  const { setThemeMode } = useTheme();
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
          <div className="settings-options" role="group" aria-label={t('intensityLabel')}>
            {INTENSITIES.map((level) => (
              <button
                key={level}
                type="button"
                disabled={busy}
                aria-pressed={intensity === level}
                onClick={() => void run(() => setIntensity(level))}
              >
                {t(`intensity.${level}`)}
              </button>
            ))}
          </div>
        </div>
      </div>

      <details className="settings-backdrop-options rounded-xl border border-border bg-card">
        <summary className="cursor-pointer px-4 py-3 text-sm font-medium">{t('import')}</summary>
        <div className="divide-y divide-border border-t border-border">
          {PACKS.map((id) => {
            const custom = customBackdrops[id];
            return (
              <div key={id} className="flex flex-wrap items-center justify-between gap-2 p-3">
                <div className="min-w-0">
                  <h4 className="text-sm font-medium text-foreground">{tSkin(id)}</h4>
                  <p className="max-w-full break-words text-xs text-muted-foreground">
                    {custom?.name ?? t(PACK_DESCRIPTIONS[id] ?? 'builtinReady')}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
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
                      aria-label={`${t('import')} · ${tSkin(id)}`}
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
      </details>

      {busy && <p role="status" className="text-xs text-muted-foreground">{t('importing')}</p>}
      {failed && <p role="alert" className="text-xs text-destructive">{t('importFailed')}</p>}
      <p className="text-xs text-muted-foreground">{t('localStorage')}</p>
    </section>
  );
}
