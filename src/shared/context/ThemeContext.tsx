import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';

import { THEME_SKINS } from '@/shared/constants';
import type { ThemeMode } from '@/shared/types';
import {
  readUserPreference,
  subscribeToUserPreferences,
  writeUserPreference,
} from '@/shared/userSettings';

export type SkinAppearance = 'system' | 'light' | 'dark';

type ThemeContextValue = {
  isDarkMode: boolean;
  toggleDarkMode: () => void;
  themeMode: ThemeMode;
  setThemeMode: (mode: ThemeMode) => void;
  skinAppearance: SkinAppearance;
  setSkinAppearance: (appearance: SkinAppearance) => void;
};

const ThemeContext = createContext<ThemeContextValue | null>(null);
const SKIN_APPEARANCE_KEY = 'mintcli-skin-appearance';

const readStoredSkinAppearance = (): SkinAppearance => {
  try {
    const raw = localStorage.getItem(SKIN_APPEARANCE_KEY);
    if (raw === 'light' || raw === 'dark' || raw === 'system') return raw;
  } catch {
    // Ignore storage access errors in restricted contexts.
  }
  return 'system';
};

/** Reads a built-in mode or installed skin from the preference mirror. */
const readStoredThemeMode = (): ThemeMode => {
  const savedTheme = readUserPreference<string | null>('theme', null);
  if (savedTheme === 'dark' || savedTheme === 'light') return savedTheme;
  return THEME_SKINS.find((skin) => skin.id === savedTheme)?.id ?? 'system';
};

/** Whether the OS currently asks for a dark appearance; false when unknown. */
const prefersDarkAppearance = (): boolean =>
  Boolean(window.matchMedia?.('(prefers-color-scheme: dark)').matches);

/** The base appearance for each colour theme. */
const getAppearance = (mode: ThemeMode) =>
  THEME_SKINS.find((skin) => skin.id === mode)?.appearance ?? mode;

/** The colour a mode resolves to right now. */
const resolveIsDarkMode = (mode: ThemeMode, skinAppearance: SkinAppearance): boolean => {
  const appearance = getAppearance(mode);
  if (appearance !== 'system') return appearance === 'dark';
  const isSkin = THEME_SKINS.some((skin) => skin.id === mode);
  if (isSkin && skinAppearance !== 'system') return skinAppearance === 'dark';
  return prefersDarkAppearance();
};

export const useTheme = () => {
  const context = useContext(ThemeContext);
  if (!context) {
    throw new Error('useTheme must be used within a ThemeProvider');
  }
  return context;
};

/** Mounted once by App so every module can read and switch the colour theme through useTheme. */
export const ThemeProvider = ({ children }: { children: ReactNode }) => {
  // The mode the user chose, not the colour it currently resolves to: only the
  // mode is persisted, and `system` has to keep tracking the OS afterwards.
  // Read synchronously from the preference mirror so the very first paint is
  // already the right colour.
  const [themeMode, setThemeModeState] = useState<ThemeMode>(readStoredThemeMode);
  const [skinAppearance, setSkinAppearanceState] = useState<SkinAppearance>(readStoredSkinAppearance);
  // The resolved colour. It is not derivable from `themeMode` alone, because
  // under `system` it changes when the OS does, with no state change here.
  const [isDarkMode, setIsDarkMode] = useState(() => resolveIsDarkMode(readStoredThemeMode(), readStoredSkinAppearance()));

  // The theme now lives in auth.db, so a change made on another device (or in
  // another tab) arrives through the preference store rather than a re-render.
  useEffect(() => subscribeToUserPreferences(() => {
    const storedMode = readStoredThemeMode();
    setThemeModeState(storedMode);
    setIsDarkMode(resolveIsDarkMode(storedMode, readStoredSkinAppearance()));
  }), []);

  // Applying the theme to the document and persisting it are deliberately
  // separate. Persisting from here would also fire on mount — before the stored
  // theme had been fetched — writing this device's system default over the
  // theme the user actually chose on another one.
  useEffect(() => {
    const root = document.documentElement;
    const skin = THEME_SKINS.find(({ id }) => id === themeMode);
    root.classList.toggle('dark', isDarkMode);
    if (skin) {
      root.dataset.themeSkin = skin.id;
    } else {
      delete root.dataset.themeSkin;
    }

    // The browser chrome follows the selected skin's background.
    document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]')
      ?.setAttribute('content', isDarkMode ? 'black-translucent' : 'default');
    const background = skin && getComputedStyle(root).getPropertyValue('--background').trim();
    document.querySelector('meta[name="theme-color"]')
      ?.setAttribute('content', background ? `hsl(${background})` : isDarkMode ? '#141414' : '#f6f4ef');
  }, [isDarkMode, themeMode]);

  // Listen for system theme changes
  useEffect(() => {
    if (!window.matchMedia) return;

    const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    const handleChange = (e: MediaQueryListEvent) => {
      // Re-read rather than close over `themeMode`: a change that arrived from
      // another device lands in the store first, and only `system` follows the OS.
      const storedMode = readStoredThemeMode();
      const storedSkinAppearance = readStoredSkinAppearance();
      const isSkin = THEME_SKINS.some((skin) => skin.id === storedMode);
      if (getAppearance(storedMode) === 'system' && (!isSkin || storedSkinAppearance === 'system')) {
        setIsDarkMode(e.matches);
      }
    };

    mediaQuery.addEventListener('change', handleChange);
    return () => mediaQuery.removeEventListener('change', handleChange);
  }, []);

  // The only writer: a theme is stored because the user picked it, never
  // because this device happened to start on one.
  const setThemeMode = useCallback((mode: ThemeMode) => {
    writeUserPreference('theme', mode);
    setThemeModeState(mode);
    setIsDarkMode(resolveIsDarkMode(mode, readStoredSkinAppearance()));
  }, []);

  const setSkinAppearance = useCallback((appearance: SkinAppearance) => {
    try {
      localStorage.setItem(SKIN_APPEARANCE_KEY, appearance);
    } catch {
      // Ignore storage write errors.
    }
    setSkinAppearanceState(appearance);
    setIsDarkMode(resolveIsDarkMode(readStoredThemeMode(), appearance));
  }, []);

  // Kept for the callers that only offer a light/dark switch: choosing either
  // one is an explicit choice, so it leaves `system` behind exactly as before.
  const toggleDarkMode = useCallback(() => {
    setIsDarkMode((previous) => {
      const next = !previous;
      const currentMode = readStoredThemeMode();
      const currentSkin = THEME_SKINS.find((skin) => skin.id === currentMode);
      if (currentSkin && currentSkin.appearance === 'system') {
        const nextAppearance: SkinAppearance = next ? 'dark' : 'light';
        try {
          localStorage.setItem(SKIN_APPEARANCE_KEY, nextAppearance);
        } catch {
          // Ignore storage write errors.
        }
        setSkinAppearanceState(nextAppearance);
        return next;
      }
      writeUserPreference('theme', next ? 'dark' : 'light');
      setThemeModeState(next ? 'dark' : 'light');
      return next;
    });
  }, []);

  // A fresh object here would re-render every consumer in the app on any
  // render of this provider, theme change or not.
  const value = useMemo<ThemeContextValue>(
    () => ({ isDarkMode, toggleDarkMode, themeMode, setThemeMode, skinAppearance, setSkinAppearance }),
    [isDarkMode, toggleDarkMode, themeMode, setThemeMode, skinAppearance, setSkinAppearance],
  );

  return (
    <ThemeContext.Provider value={value}>
      {children}
    </ThemeContext.Provider>
  );
};
