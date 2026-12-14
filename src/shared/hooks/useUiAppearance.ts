import { useCallback, useEffect, useState } from 'react';

import {
  readUserPreference,
  subscribeToUserPreferences,
  writeUserPreference,
} from '@/shared/userSettings';

export type UiDensity = 'compact' | 'comfortable' | 'spacious';
export type UiFontScale = 'sm' | 'md' | 'lg' | 'xl';
export type UiChatWidth = 'narrow' | 'standard' | 'wide' | 'full';
export type UiCornerRadius = 'sharp' | 'default' | 'rounded';
export type UiQuotaWidgetMode = 'auto' | 'compact' | 'expanded' | 'hidden';
export type UiRightDrawerWidth = 'narrow' | 'medium' | 'wide';

export type UiAppearanceSettings = {
  density: UiDensity;
  fontScale: UiFontScale;
  chatWidth: UiChatWidth;
  cornerRadius: UiCornerRadius;
  quotaWidgetMode: UiQuotaWidgetMode;
  rightDrawerWidth: UiRightDrawerWidth;
  showMessageBubbles: boolean;
  showTimelineMinimap: boolean;
  enablePromptSuggestions: boolean;
  autoAdvanceNextThread: boolean;
  reducedMotion: boolean;
};

export const DEFAULT_UI_APPEARANCE: UiAppearanceSettings = {
  density: 'comfortable',
  fontScale: 'md',
  chatWidth: 'standard',
  cornerRadius: 'default',
  quotaWidgetMode: 'auto',
  rightDrawerWidth: 'medium',
  showMessageBubbles: false,
  showTimelineMinimap: true,
  enablePromptSuggestions: true,
  autoAdvanceNextThread: false,
  reducedMotion: false,
};

const FONT_SCALE_MAP: Record<UiFontScale, string> = {
  sm: '92%',
  md: '100%',
  lg: '106%',
  xl: '112%',
};

const CHAT_WIDTH_MAP: Record<UiChatWidth, string> = {
  narrow: '46rem',
  standard: '54.25rem',
  wide: '72rem',
  full: '100%',
};

const CORNER_RADIUS_MAP: Record<UiCornerRadius, string> = {
  sharp: '0.25rem',
  default: '0.5rem',
  rounded: '0.85rem',
};

const RIGHT_DRAWER_WIDTH_MAP: Record<UiRightDrawerWidth, string> = {
  narrow: '20rem',
  medium: '23rem',
  wide: '30rem',
};

const VALID_DENSITY = new Set<UiDensity>(['compact', 'comfortable', 'spacious']);
const VALID_FONT_SCALE = new Set<UiFontScale>(['sm', 'md', 'lg', 'xl']);
const VALID_CHAT_WIDTH = new Set<UiChatWidth>(['narrow', 'standard', 'wide', 'full']);
const VALID_CORNER_RADIUS = new Set<UiCornerRadius>(['sharp', 'default', 'rounded']);
const VALID_QUOTA_MODE = new Set<UiQuotaWidgetMode>(['auto', 'compact', 'expanded', 'hidden']);
const VALID_DRAWER_WIDTH = new Set<UiRightDrawerWidth>(['narrow', 'medium', 'wide']);

export function normalizeUiAppearance(raw: unknown): UiAppearanceSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_UI_APPEARANCE };
  }
  const record = raw as Record<string, unknown>;
  return {
    density: VALID_DENSITY.has(record.density as UiDensity)
      ? (record.density as UiDensity)
      : DEFAULT_UI_APPEARANCE.density,
    fontScale: VALID_FONT_SCALE.has(record.fontScale as UiFontScale)
      ? (record.fontScale as UiFontScale)
      : DEFAULT_UI_APPEARANCE.fontScale,
    chatWidth: VALID_CHAT_WIDTH.has(record.chatWidth as UiChatWidth)
      ? (record.chatWidth as UiChatWidth)
      : DEFAULT_UI_APPEARANCE.chatWidth,
    cornerRadius: VALID_CORNER_RADIUS.has(record.cornerRadius as UiCornerRadius)
      ? (record.cornerRadius as UiCornerRadius)
      : DEFAULT_UI_APPEARANCE.cornerRadius,
    quotaWidgetMode: VALID_QUOTA_MODE.has(record.quotaWidgetMode as UiQuotaWidgetMode)
      ? (record.quotaWidgetMode as UiQuotaWidgetMode)
      : DEFAULT_UI_APPEARANCE.quotaWidgetMode,
    rightDrawerWidth: VALID_DRAWER_WIDTH.has(record.rightDrawerWidth as UiRightDrawerWidth)
      ? (record.rightDrawerWidth as UiRightDrawerWidth)
      : DEFAULT_UI_APPEARANCE.rightDrawerWidth,
    showMessageBubbles: typeof record.showMessageBubbles === 'boolean'
      ? record.showMessageBubbles
      : DEFAULT_UI_APPEARANCE.showMessageBubbles,
    showTimelineMinimap:
      typeof record.showTimelineMinimap === 'boolean'
        ? record.showTimelineMinimap
        : DEFAULT_UI_APPEARANCE.showTimelineMinimap,
    enablePromptSuggestions:
      typeof record.enablePromptSuggestions === 'boolean'
        ? record.enablePromptSuggestions
        : DEFAULT_UI_APPEARANCE.enablePromptSuggestions,
    autoAdvanceNextThread:
      typeof record.autoAdvanceNextThread === 'boolean'
        ? record.autoAdvanceNextThread
        : DEFAULT_UI_APPEARANCE.autoAdvanceNextThread,
    reducedMotion:
      typeof record.reducedMotion === 'boolean'
        ? record.reducedMotion
        : DEFAULT_UI_APPEARANCE.reducedMotion,
  };
}

export function readUiAppearance(): UiAppearanceSettings {
  const stored = readUserPreference<unknown>('uiAppearance', null);
  return normalizeUiAppearance(stored);
}

export function applyUiAppearanceToDocument(settings: UiAppearanceSettings): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.style.setProperty('--mint-ui-font-size', FONT_SCALE_MAP[settings.fontScale]);
  root.style.setProperty('--mint-chat-max-width', CHAT_WIDTH_MAP[settings.chatWidth]);
  root.style.setProperty('--mint-right-drawer-width', RIGHT_DRAWER_WIDTH_MAP[settings.rightDrawerWidth]);
  root.style.setProperty('--radius', CORNER_RADIUS_MAP[settings.cornerRadius]);
  root.dataset.uiDensity = settings.density;
  root.dataset.messageBubbles = String(settings.showMessageBubbles);
  if (settings.reducedMotion) {
    root.dataset.reducedMotion = 'true';
  } else {
    delete root.dataset.reducedMotion;
  }
}

export function writeUiAppearance(next: UiAppearanceSettings): void {
  const normalized = normalizeUiAppearance(next);
  applyUiAppearanceToDocument(normalized);
  writeUserPreference('uiAppearance', normalized);
}

export function useUiAppearance(): {
  settings: UiAppearanceSettings;
  update: <K extends keyof UiAppearanceSettings>(key: K, value: UiAppearanceSettings[K]) => void;
  reset: () => void;
} {
  const [settings, setSettings] = useState<UiAppearanceSettings>(() => readUiAppearance());

  useEffect(() => {
    applyUiAppearanceToDocument(settings);
  }, [settings]);

  useEffect(() => subscribeToUserPreferences(() => {
    const latest = readUiAppearance();
    setSettings(latest);
    applyUiAppearanceToDocument(latest);
  }), []);

  const update = useCallback(
    <K extends keyof UiAppearanceSettings>(key: K, value: UiAppearanceSettings[K]) => {
      const merged = normalizeUiAppearance({ ...readUiAppearance(), [key]: value });
      setSettings(merged);
      writeUiAppearance(merged);
    },
    [],
  );

  const reset = useCallback(() => {
    const defaults = { ...DEFAULT_UI_APPEARANCE };
    setSettings(defaults);
    writeUiAppearance(defaults);
  }, []);

  return { settings, update, reset };
}
