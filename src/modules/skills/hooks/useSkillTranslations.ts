import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { api } from '@/shared/api';

export type SkillLangMode = 'zh' | 'original';

export type SkillTranslationEntry = {
  titleZh?: string;
  descriptionZh: string;
};

type TranslatableSkillItem = {
  key: string;
  name: string;
  description: string;
};

type TranslateApiResponse = {
  success?: boolean;
  data?: {
    translations?: Record<string, SkillTranslationEntry>;
    pendingKeys?: string[];
  };
};

const STORAGE_KEY = 'mintcli.skills.langMode';
const LANG_EVENT = 'mintcli:skills-lang-mode';

const clientCache = new Map<string, SkillTranslationEntry>();

function contentKey(name: string, description: string): string {
  return `${name.trim()}\n${description.trim()}`;
}

function readLangMode(): SkillLangMode {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return raw === 'original' ? 'original' : 'zh';
  } catch {
    return 'zh';
  }
}

function writeLangMode(mode: SkillLangMode): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, mode);
  } catch {
    // Ignore storage quota / private mode failures.
  }
  window.dispatchEvent(new CustomEvent(LANG_EVENT, { detail: mode }));
}

function looksEnglish(text: string): boolean {
  const cleaned = text.trim();
  if (!cleaned) return false;
  const latin = cleaned.match(/[A-Za-z]/g)?.length ?? 0;
  if (latin < 4) return false;
  const cjk = cleaned.match(/[\u4E00-\u9FFF]/g)?.length ?? 0;
  return cjk / (latin + cjk) < 0.25;
}

export function useSkillTranslations(items: TranslatableSkillItem[]) {
  const [langMode, setLangModeState] = useState<SkillLangMode>(readLangMode);
  const [overrides, setOverrides] = useState<Record<string, boolean>>({});
  const [version, setVersion] = useState(0);
  const [translatingCount, setTranslatingCount] = useState(0);
  const attemptedSignatureRef = useRef<string>('');

  const setLangMode = useCallback((mode: SkillLangMode) => {
    setLangModeState(mode);
    setOverrides({});
    writeLangMode(mode);
  }, []);

  useEffect(() => {
    const handler = (event: Event) => {
      const next = (event as CustomEvent<SkillLangMode>).detail;
      if (next === 'zh' || next === 'original') {
        setLangModeState(next);
        setOverrides({});
      }
    };
    window.addEventListener(LANG_EVENT, handler);
    return () => window.removeEventListener(LANG_EVENT, handler);
  }, []);

  const candidates = useMemo(
    () =>
      items.filter((item) => item.description.trim() && looksEnglish(item.description)),
    [items],
  );

  const signature = useMemo(
    () => candidates.map((item) => `${item.key}:${item.name}:${item.description.length}`).join('|'),
    [candidates],
  );

  useEffect(() => {
    if (!signature || candidates.length === 0) return;

    const uncached = candidates.filter(
      (item) => !clientCache.has(contentKey(item.name, item.description)),
    );
    if (uncached.length === 0) return;
    if (attemptedSignatureRef.current === signature) return;
    attemptedSignatureRef.current = signature;

    let cancelled = false;

    const run = async () => {
      const itemByKey = new Map(uncached.map((item) => [item.key, item]));

      try {
        // Phase 1: read instant server disk cache.
        const cacheResp = await api.providers.translateSkills(uncached, { cacheOnly: true });
        if (cancelled) return;
        let pendingItems = uncached;

        if (cacheResp.ok) {
          const payload = (await cacheResp.json()) as TranslateApiResponse;
          const cachedMap = payload?.data?.translations ?? {};
          let updated = false;
          for (const [key, entry] of Object.entries(cachedMap)) {
            const src = itemByKey.get(key);
            if (src && entry?.descriptionZh) {
              clientCache.set(contentKey(src.name, src.description), entry);
              updated = true;
            }
          }
          if (updated) setVersion((v) => v + 1);

          const pendingKeys = new Set(payload?.data?.pendingKeys ?? []);
          pendingItems = uncached.filter((item) => pendingKeys.has(item.key));
        }

        if (cancelled || pendingItems.length === 0) return;

        // Phase 2: automatically translate newly discovered English skills and persist on server.
        setTranslatingCount(pendingItems.length);
        const liveResp = await api.providers.translateSkills(pendingItems, { cacheOnly: false });
        if (cancelled) return;
        if (liveResp.ok) {
          const payload = (await liveResp.json()) as TranslateApiResponse;
          const liveMap = payload?.data?.translations ?? {};
          let updated = false;
          for (const [key, entry] of Object.entries(liveMap)) {
            const src = itemByKey.get(key);
            if (src && entry?.descriptionZh) {
              clientCache.set(contentKey(src.name, src.description), entry);
              updated = true;
            }
          }
          if (updated) setVersion((v) => v + 1);
        }
      } catch {
        // Non-fatal: keep original English if translation backend is unavailable.
      } finally {
        if (!cancelled) setTranslatingCount(0);
      }
    };

    void run();

    return () => {
      cancelled = true;
    };
  }, [candidates, signature]);

  const getTranslation = useCallback(
    (name: string, description: string): SkillTranslationEntry | null => {
      void version;
      if (!description.trim()) return null;
      return clientCache.get(contentKey(name, description)) ?? null;
    },
    [version],
  );

  const isShowingOriginal = useCallback(
    (key: string): boolean => {
      if (key in overrides) return Boolean(overrides[key]);
      return langMode === 'original';
    },
    [langMode, overrides],
  );

  const toggleItemOriginal = useCallback(
    (key: string) => {
      setOverrides((prev) => {
        const current = key in prev ? Boolean(prev[key]) : langMode === 'original';
        return { ...prev, [key]: !current };
      });
    },
    [langMode],
  );

  return {
    langMode,
    setLangMode,
    translatingCount,
    getTranslation,
    isShowingOriginal,
    toggleItemOriginal,
  };
}
