import { useMemo, useSyncExternalStore } from 'react';

/** Used by Settings and Appearance to follow orientation and system motion changes while open. */
export function useSettingsMedia(query: string) {
  const media = useMemo(() => typeof window !== 'undefined' ? window.matchMedia?.(query) : undefined, [query]);
  return useSyncExternalStore(
    (listener) => {
      media?.addEventListener?.('change', listener);
      return () => media?.removeEventListener?.('change', listener);
    },
    () => media?.matches ?? false,
    () => false,
  );
}
