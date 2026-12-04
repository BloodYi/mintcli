import * as React from 'react';

import {
  getCachedThinkingTranslation,
  getCachedThinkingTranslationMeta,
  shouldAutoTranslateThinking,
  translateThinkingText,
} from '@/modules/antigravity';
import type { ThinkTranslateResultMeta } from '@/modules/antigravity';
import { readStoredUiPreferences } from '@/shared/uiPreferences';
import { subscribeToUserPreferences } from '@/shared/userSettings';

/**
 * The global auto-translate toggle (Settings → Plugins → translation). It is
 * stored as `agyThinkTranslate` for compatibility but applies to every CLI.
 */
export function useAutoTranslateEnabled(): boolean {
  const [enabled, setEnabled] = React.useState(() => readStoredUiPreferences().agyThinkTranslate);
  React.useEffect(
    () =>
      subscribeToUserPreferences(() => {
        setEnabled(readStoredUiPreferences().agyThinkTranslate);
      }),
    [],
  );
  return enabled;
}

type UseTextTranslationOptions = {
  /** Auto-translate toggle state. */
  autoEnabled: boolean;
  /** False while the text is still streaming, exporting, or off-screen. */
  ready: boolean;
  /** Called when an automatic translation starts. */
  onAutoStart?: () => void;
};

export type TextTranslationState = {
  cleaned: string;
  translated: string | null;
  showingTranslation: boolean;
  translating: boolean;
  error: string | null;
  meta: ThinkTranslateResultMeta | null;
  /** True when auto-translate would act on this text (it contains English prose). */
  isAutoCandidate: boolean;
  /** Button action: translate, or flip between original and translation. */
  toggle: () => void;
};

/**
 * Used by ThinkingTranslateBlock and MessageComponent: one translation state
 * machine for thinking blocks and assistant replies, sharing the client cache.
 */
export function useTextTranslation(
  text: string,
  { autoEnabled, ready, onAutoStart }: UseTextTranslationOptions,
): TextTranslationState {
  const cleaned = text.trim();
  const [translated, setTranslated] = React.useState<string | null>(() =>
    cleaned ? getCachedThinkingTranslation(cleaned) : null,
  );
  const [showTranslated, setShowTranslated] = React.useState<boolean>(() => Boolean(translated));
  const [translating, setTranslating] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const mountedRef = React.useRef(true);
  const prevTextRef = React.useRef(cleaned);
  const autoTriedTextRef = React.useRef<string | null>(null);
  const onAutoStartRef = React.useRef(onAutoStart);
  // Declared before the auto-translate effect, so it always sees the latest callback.
  React.useEffect(() => {
    onAutoStartRef.current = onAutoStart;
  });

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Text changed (streaming, or the row was reused): pick up any cached translation.
  React.useEffect(() => {
    if (prevTextRef.current === cleaned) return;
    prevTextRef.current = cleaned;
    const cached = cleaned ? getCachedThinkingTranslation(cleaned) : null;
    setTranslated(cached);
    setShowTranslated(Boolean(cached));
    setError(null);
    autoTriedTextRef.current = null;
  }, [cleaned]);

  const runTranslate = React.useCallback(async () => {
    if (!cleaned || translating) return;
    setTranslating(true);
    setError(null);
    try {
      const result = await translateThinkingText(cleaned);
      if (!mountedRef.current || prevTextRef.current !== cleaned) return;
      setTranslated(result);
      setShowTranslated(true);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : '翻译失败');
    } finally {
      if (mountedRef.current) setTranslating(false);
    }
  }, [cleaned, translating]);

  const isAutoCandidate = React.useMemo(
    () => Boolean(cleaned) && shouldAutoTranslateThinking(cleaned),
    [cleaned],
  );

  React.useEffect(() => {
    if (!autoEnabled || !ready || !isAutoCandidate) return;
    if (translated !== null || translating) return;
    if (autoTriedTextRef.current === cleaned) return;
    autoTriedTextRef.current = cleaned;
    onAutoStartRef.current?.();
    void runTranslate();
  }, [autoEnabled, cleaned, isAutoCandidate, ready, runTranslate, translated, translating]);

  const toggle = React.useCallback(() => {
    if (translating) return;
    if (translated !== null) {
      setShowTranslated((prev) => !prev);
      return;
    }
    void runTranslate();
  }, [runTranslate, translated, translating]);

  const showingTranslation = Boolean(translated && showTranslated);
  return {
    cleaned,
    translated,
    showingTranslation,
    translating,
    error,
    meta: showingTranslation && cleaned ? getCachedThinkingTranslationMeta(cleaned) : null,
    isAutoCandidate,
    toggle,
  };
}
