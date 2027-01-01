import { useCallback, useEffect, useState } from 'react';

import { UI_TEXT_PALETTES } from '@/shared/constants';
import type { UiTextColor, UiTextTone } from '@/shared/types';
import {
  readUserPreference,
  subscribeToUserPreferences,
  writeUserPreference,
} from '@/shared/userSettings';

export type UiDensity = 'compact' | 'comfortable' | 'spacious';
export type UiFontScale = 'sm' | 'md' | 'lg' | 'xl' | '2xl';
export type UiFontWeight = 'normal' | 'medium' | 'bold';
export type UiChatWidth = 'narrow' | 'standard' | 'wide' | 'full';
export type UiCornerRadius = 'sharp' | 'default' | 'rounded';
export type UiQuotaWidgetMode = 'auto' | 'compact' | 'expanded' | 'hidden';
export type UiRightDrawerWidth = 'narrow' | 'medium' | 'wide';

export type UiAppearanceSettings = {
  readingMode: 'custom' | 'standard' | 'minimal';
  mobileNav: boolean;
  sessionTabs: boolean;
  compactTools: boolean;
  taskHome: boolean;
  density: UiDensity;
  fontScale: UiFontScale;
  fontWeight: UiFontWeight;
  textTone: UiTextTone;
  customTextColor: { light: UiTextColor; dark: UiTextColor };
  accentGradient: 'off' | 'soft' | 'vivid';
  slideMotion: 'off' | 'fast' | 'normal' | 'slow';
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
  readingMode: 'custom',
  mobileNav: false,
  sessionTabs: false,
  compactTools: false,
  taskHome: false,
  density: 'comfortable',
  fontScale: 'md',
  fontWeight: 'normal',
  textTone: 'theme',
  customTextColor: {
    light: { hue: 216, saturation: 32, lightness: 18 },
    dark: { hue: 216, saturation: 32, lightness: 88 },
  },
  accentGradient: 'soft',
  slideMotion: 'normal',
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

export const UI_FONT_SCALE_OPTIONS: readonly { value: UiFontScale; label: string; percent: string; factor: number }[] = [
  { value: 'sm', label: '92%', percent: '92%', factor: 0.92 },
  { value: 'md', label: '100%', percent: '100%', factor: 1 },
  { value: 'lg', label: '110%', percent: '110%', factor: 1.1 },
  { value: 'xl', label: '122%', percent: '122%', factor: 1.22 },
  { value: '2xl', label: '135%', percent: '135%', factor: 1.35 },
] as const;

export const UI_FONT_WEIGHT_OPTIONS: readonly { value: UiFontWeight; label: string; weight: string }[] = [
  { value: 'normal', label: '标准', weight: '400' },
  { value: 'medium', label: '偏粗', weight: '600' },
  { value: 'bold', label: '加粗', weight: '700' },
] as const;

const FONT_SCALE_MAP: Record<UiFontScale, string> = {
  sm: '92%',
  md: '100%',
  lg: '110%',
  xl: '122%',
  '2xl': '135%',
};

const FONT_SCALE_FACTOR_MAP: Record<UiFontScale, string> = {
  sm: '0.92',
  md: '1',
  lg: '1.1',
  xl: '1.22',
  '2xl': '1.35',
};

const FONT_WEIGHT_MAP: Record<UiFontWeight, string> = {
  normal: '400',
  medium: '600',
  bold: '700',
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
const VALID_FONT_SCALE = new Set<UiFontScale>(['sm', 'md', 'lg', 'xl', '2xl']);
const VALID_FONT_WEIGHT = new Set<UiFontWeight>(['normal', 'medium', 'bold']);
const VALID_CHAT_WIDTH = new Set<UiChatWidth>(['narrow', 'standard', 'wide', 'full']);
const VALID_CORNER_RADIUS = new Set<UiCornerRadius>(['sharp', 'default', 'rounded']);
const VALID_QUOTA_MODE = new Set<UiQuotaWidgetMode>(['auto', 'compact', 'expanded', 'hidden']);
const VALID_DRAWER_WIDTH = new Set<UiRightDrawerWidth>(['narrow', 'medium', 'wide']);

// Never interpolate raw account preferences into CSS. Separate lightness
// ranges keep the custom hue readable when the OS switches themes.
function normalizeTextColor(input: unknown, mode: 'light' | 'dark'): UiTextColor {
  const defaults = DEFAULT_UI_APPEARANCE.customTextColor[mode];
  const raw = input && typeof input === 'object' ? input as Record<string, unknown> : {};
  const channel = (key: keyof UiTextColor, min: number, max: number) => {
    const value = raw[key];
    return typeof value === 'number' && Number.isFinite(value)
      ? Math.max(min, Math.min(max, Math.round(value))) : defaults[key];
  };
  return {
    hue: channel('hue', 0, 360),
    saturation: channel('saturation', 0, 40),
    lightness: mode === 'dark' ? channel('lightness', 82, 96) : channel('lightness', 10, 24),
  };
}

export function normalizeUiAppearance(raw: unknown): UiAppearanceSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_UI_APPEARANCE };
  }
  const record = raw as Record<string, unknown>;
  const colors = record.customTextColor as Record<string, unknown> | undefined;
  return {
    readingMode: record.readingMode === 'minimal' || record.readingMode === 'standard'
      ? record.readingMode : 'custom',
    mobileNav: record.mobileNav === true,
    sessionTabs: record.sessionTabs === true,
    compactTools: record.compactTools === true,
    taskHome: record.taskHome === true,
    density: VALID_DENSITY.has(record.density as UiDensity)
      ? (record.density as UiDensity)
      : DEFAULT_UI_APPEARANCE.density,
    fontScale: VALID_FONT_SCALE.has(record.fontScale as UiFontScale)
      ? (record.fontScale as UiFontScale)
      : DEFAULT_UI_APPEARANCE.fontScale,
    fontWeight: VALID_FONT_WEIGHT.has(record.fontWeight as UiFontWeight)
      ? (record.fontWeight as UiFontWeight)
      : DEFAULT_UI_APPEARANCE.fontWeight,
    textTone: typeof record.textTone === 'string'
      && (record.textTone === 'custom' || Object.prototype.hasOwnProperty.call(UI_TEXT_PALETTES, record.textTone))
      ? record.textTone as UiTextTone : 'theme',
    customTextColor: {
      light: normalizeTextColor(colors?.light, 'light'),
      dark: normalizeTextColor(colors?.dark, 'dark'),
    },
    accentGradient: record.accentGradient === 'off' || record.accentGradient === 'vivid'
      ? record.accentGradient : DEFAULT_UI_APPEARANCE.accentGradient,
    slideMotion: record.slideMotion === 'off' || record.slideMotion === 'fast' || record.slideMotion === 'slow'
      ? record.slideMotion : DEFAULT_UI_APPEARANCE.slideMotion,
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
  const fontScaleValue = FONT_SCALE_MAP[settings.fontScale];
  root.style.setProperty('--mint-ui-font-size', fontScaleValue);
  root.style.setProperty('--mint-ui-font-scale-factor', FONT_SCALE_FACTOR_MAP[settings.fontScale]);
  root.style.setProperty('--mint-ui-font-weight', FONT_WEIGHT_MAP[settings.fontWeight]);
  root.style.fontSize = fontScaleValue;
  root.style.setProperty('--mint-chat-max-width', CHAT_WIDTH_MAP[settings.chatWidth]);
  root.style.setProperty('--mint-right-drawer-width', RIGHT_DRAWER_WIDTH_MAP[settings.rightDrawerWidth]);
  root.style.setProperty('--radius', CORNER_RADIUS_MAP[settings.cornerRadius]);
  root.dataset.readingMode = settings.readingMode;
  root.dataset.uiDensity = settings.density;
  root.dataset.uiFontScale = settings.fontScale;
  root.dataset.uiFontWeight = settings.fontWeight;
  root.dataset.accentGradient = settings.accentGradient;
  root.dataset.slideMotion = settings.slideMotion;
  const tone = settings.textTone;
  if (tone === 'theme') delete root.dataset.textTone;
  else root.dataset.textTone = tone;
  for (const mode of ['light', 'dark'] as const) {
    if (tone === 'theme') {
      root.style.removeProperty(`--mint-ink-${mode}`);
      root.style.removeProperty(`--mint-muted-ink-${mode}`);
      continue;
    }
    const { hue, saturation, lightness } = settings.customTextColor[mode];
    const [main, muted] = tone === 'custom'
      ? [`${hue} ${saturation}% ${lightness}%`, `${hue} ${saturation / 2}% ${mode === 'light' ? 30 : 74}%`]
      : UI_TEXT_PALETTES[tone][mode];
    root.style.setProperty(`--mint-ink-${mode}`, main);
    root.style.setProperty(`--mint-muted-ink-${mode}`, muted);
  }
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
  // Keep the live controls in sync with account changes, including other tabs.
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

if (typeof document !== 'undefined') {
  applyUiAppearanceToDocument(readUiAppearance());
}
