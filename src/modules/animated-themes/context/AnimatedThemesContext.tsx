import { createContext, useCallback, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';

import { useTheme } from '@/shared/context/ThemeContext';
import type { AnimatedThemeId, ThemeMode } from '@/shared/types';

export type BackdropIntensity = 'standard' | 'subtle' | 'off';

type StoredDynamicThemes = {
  intensity: BackdropIntensity;
  customBackdrops: Partial<Record<AnimatedThemeId, File>>;
};

export type AnimatedThemesState = {
  activeTheme: AnimatedThemeId | null;
  intensity: BackdropIntensity;
  customBackdrops: Partial<Record<AnimatedThemeId, File>>;
  ready: boolean;
  setIntensity: (intensity: BackdropIntensity) => Promise<void>;
  uploadBackdrop: (id: AnimatedThemeId, file: File) => Promise<void>;
  resetBackdrop: (id: AnimatedThemeId) => Promise<void>;
};

export const AnimatedThemesContext = createContext<AnimatedThemesState | null>(null);

const EMPTY_STATE: StoredDynamicThemes = { intensity: 'standard', customBackdrops: {} };
const STORE = 'themes';
const STORAGE_KEY = 'dynamic-backdrops';
const MAX_MEDIA_BYTES = 64 * 1024 * 1024;

function isAnimatedThemeId(mode: ThemeMode): mode is AnimatedThemeId {
  return mode === 'bella' || mode === 'mygo' || mode === 'gbc' || mode === 'mujica' || mode === 'oregairu';
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('mintcli-animated-themes', 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE)) {
        request.result.createObjectStore(STORE);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function readState(): Promise<StoredDynamicThemes> {
  const database = await openDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const request = database.transaction(STORE).objectStore(STORE).get(STORAGE_KEY);
      request.onsuccess = () => {
        const saved = request.result as Partial<StoredDynamicThemes> | undefined;
        resolve({
          intensity: saved?.intensity ?? 'standard',
          customBackdrops: saved?.customBackdrops ?? {},
        });
      };
      request.onerror = () => reject(request.error);
    });
  } finally {
    database.close();
  }
}

async function writeState(update: (current: StoredDynamicThemes) => StoredDynamicThemes): Promise<StoredDynamicThemes> {
  const database = await openDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = database.transaction(STORE, 'readwrite');
      const store = transaction.objectStore(STORE);
      const request = store.get(STORAGE_KEY);
      let next: StoredDynamicThemes;
      request.onsuccess = () => {
        const saved = request.result as Partial<StoredDynamicThemes> | undefined;
        next = update({
          intensity: saved?.intensity ?? 'standard',
          customBackdrops: saved?.customBackdrops ?? {},
        });
        store.put(next, STORAGE_KEY);
      };
      transaction.oncomplete = () => resolve(next);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    database.close();
  }
}

function isSupportedBackdropFile(file: File): boolean {
  if (file.size === 0 || file.size > MAX_MEDIA_BYTES) return false;
  return /^(image\/(png|jpeg|webp|gif|avif)|video\/(mp4|webm))$/i.test(file.type)
    || /\.(png|jpe?g|webp|gif|avif|mp4|webm)$/i.test(file.name);
}

/** Mounted by project-workspace so settings and the dynamic theme backdrop share local media & intensity. */
export function AnimatedThemesProvider({ children }: { children: ReactNode }) {
  const { themeMode } = useTheme();
  const [state, setState] = useState<StoredDynamicThemes>(EMPTY_STATE);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let active = true;
    void readState()
      .then((saved) => {
        if (active) {
          setState(saved);
          setReady(true);
        }
      })
      .catch(() => {
        if (active) setReady(true);
      });
    return () => { active = false; };
  }, []);

  const setIntensity = useCallback(async (intensity: BackdropIntensity) => {
    setState(await writeState((current) => ({ ...current, intensity })));
  }, []);

  const uploadBackdrop = useCallback(async (id: AnimatedThemeId, file: File) => {
    if (!isSupportedBackdropFile(file)) {
      throw new Error('Unsupported backdrop media file');
    }
    setState(await writeState((current) => ({
      ...current,
      intensity: current.intensity === 'off' ? 'standard' : current.intensity,
      customBackdrops: { ...current.customBackdrops, [id]: file },
    })));
  }, []);

  const resetBackdrop = useCallback(async (id: AnimatedThemeId) => {
    setState(await writeState((current) => {
      const customBackdrops = { ...current.customBackdrops };
      delete customBackdrops[id];
      return { ...current, customBackdrops };
    }));
  }, []);

  const activeTheme: AnimatedThemeId | null = isAnimatedThemeId(themeMode) ? themeMode : null;

  const value = useMemo<AnimatedThemesState>(
    () => ({
      activeTheme,
      intensity: state.intensity,
      customBackdrops: state.customBackdrops,
      ready,
      setIntensity,
      uploadBackdrop,
      resetBackdrop,
    }),
    [activeTheme, state.intensity, state.customBackdrops, ready, setIntensity, uploadBackdrop, resetBackdrop],
  );

  return (
    <AnimatedThemesContext.Provider value={value}>
      {children}
    </AnimatedThemesContext.Provider>
  );
}
