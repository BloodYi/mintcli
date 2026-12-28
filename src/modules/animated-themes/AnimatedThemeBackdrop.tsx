import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';

import { ArisLayer } from '@/modules/animated-themes/ArisLayer';
import { BellaSunset } from '@/modules/animated-themes/BellaSunset';
import { OregairuV2Layers } from '@/modules/animated-themes/OregairuV2Layers';
import { useAnimatedThemes } from '@/modules/animated-themes/context/useAnimatedThemes';
import { useTheme } from '@/shared/context/ThemeContext';
import type { AnimatedThemeId } from '@/shared/types';

type ThemePackMedia = {
  poster: string;
  badge?: string;
  desktopObjectPosition: string;
  tabletObjectPosition: string;
  mobileObjectPosition: string;
  auroraGradient: string;
  topAccentGradient: string;
  bottomGlowGradient: string;
  veilGradient: string;
  mobileVeilGradient: string;
} & ({
  liveWebm: string;
  liveMp4: string;
  mobileLiveWebm: string;
  mobileLiveMp4: string;
  mobilePoster: string;
} | { ambient: true });

type ThemeBackdropCssVars = CSSProperties & {
  '--theme-media-pos-desktop'?: string;
  '--theme-media-pos-tablet'?: string;
  '--theme-media-pos-portrait'?: string;
  '--theme-veil-desktop'?: string;
  '--theme-veil-mobile'?: string;
};

const PORTRAIT_MOBILE_QUERY = '(max-aspect-ratio: 82 / 100), (max-width: 768px) and (orientation: portrait)';

const SUNSET_MEDIA = {
  ambient: true,
  poster: 'themes/bellaSunset.webp',
  desktopObjectPosition: '72% 18%',
  tabletObjectPosition: '76% 18%',
  mobileObjectPosition: '80% 22%',
  auroraGradient: 'none',
  topAccentGradient: 'linear-gradient(hsl(var(--background) / .55), transparent)',
  bottomGlowGradient: 'linear-gradient(0deg, hsl(var(--background) / .65), transparent)',
  veilGradient: 'linear-gradient(105deg, hsl(var(--background) / .78), hsl(var(--background) / .49) 45%, transparent 76%)',
  mobileVeilGradient: 'linear-gradient(hsl(var(--background) / .38), transparent 23%, hsl(var(--background) / .15) 39%, hsl(var(--background) / .78) 83%)',
} as const;

// Workshop 3650874083, Tendou Aris (Battle). Both encodes use the full Idle_01 cycle.
const ARIS_MEDIA: ThemePackMedia = {
  poster: 'themes/aris-desktop.webp',
  liveWebm: 'themes/aris-desktop.webm',
  liveMp4: 'themes/aris-desktop.mp4',
  mobilePoster: 'themes/aris-mobile.webp',
  mobileLiveWebm: 'themes/aris-mobile.webm',
  mobileLiveMp4: 'themes/aris-mobile.mp4',
  desktopObjectPosition: '50% 24%',
  tabletObjectPosition: '50% 22%',
  mobileObjectPosition: '50% 24%',
  auroraGradient: 'none',
  topAccentGradient: 'linear-gradient(180deg, hsl(var(--background) / .42), transparent)',
  bottomGlowGradient: 'linear-gradient(0deg, hsl(var(--background) / .68), transparent)',
  veilGradient: 'linear-gradient(104deg, hsl(var(--background) / .72), transparent 46%, hsl(var(--background) / .13) 70%, hsl(var(--background) / .34))',
  mobileVeilGradient: 'linear-gradient(180deg, hsl(var(--background) / .38), transparent 19%, transparent 38%, hsl(var(--background) / .75) 83%)',
};

const BUILTIN_PACKS: Record<AnimatedThemeId, { light: ThemePackMedia; dark: ThemePackMedia }> = {
  aris: { light: ARIS_MEDIA, dark: ARIS_MEDIA },
  bellaSunset: { light: SUNSET_MEDIA, dark: SUNSET_MEDIA },
  oregairu: {
    light: {
      ambient: true,
      poster: 'themes/oregairu-light.webp',
      desktopObjectPosition: '67% 32%',
      tabletObjectPosition: '73% 32%',
      mobileObjectPosition: '50% 48%',
      auroraGradient: 'none',
      topAccentGradient: 'linear-gradient(180deg, rgba(239,250,255,0.55), transparent)',
      bottomGlowGradient: 'linear-gradient(0deg, rgba(255,209,192,0.28), transparent)',
      veilGradient:
        'linear-gradient(104deg, hsl(var(--background) / 0.68), hsl(var(--background) / 0.49) 43%, hsl(var(--background) / 0.11) 75%, transparent)',
      mobileVeilGradient:
        'linear-gradient(180deg, hsl(var(--background) / 0.33), transparent 18%, hsl(var(--background) / 0.12) 36%, hsl(var(--background) / 0.72) 74%)',
    },
    dark: {
      ambient: true,
      poster: 'themes/oregairu-dark.webp',
      desktopObjectPosition: '67% 33%',
      tabletObjectPosition: '73% 33%',
      mobileObjectPosition: '50% 48%',
      auroraGradient: 'none',
      topAccentGradient: 'linear-gradient(180deg, rgba(14,22,49,0.59), transparent)',
      bottomGlowGradient: 'linear-gradient(0deg, rgba(218,144,105,0.18), transparent)',
      veilGradient:
        'linear-gradient(104deg, hsl(var(--background) / 0.77), hsl(var(--background) / 0.58) 43%, hsl(var(--background) / 0.15) 75%, hsl(var(--background) / 0.04))',
      mobileVeilGradient:
        'linear-gradient(180deg, hsl(var(--background) / 0.38), hsl(var(--background) / 0.06) 18%, hsl(var(--background) / 0.20) 38%, hsl(var(--background) / 0.74) 72%)',
    },
  },
  bella: {
    light: {
      liveWebm: 'themes/bella-light-4k-live2d-v2.webm',
      liveMp4: 'themes/bella-light-4k-live2d-v2.mp4',
      poster: 'themes/bella-light-4k-poster.webp',
      mobileLiveWebm: 'themes/bella-light-mobile-live2d-v2.webm',
      mobileLiveMp4: 'themes/bella-light-mobile-live2d-v2.mp4',
      mobilePoster: 'themes/bella-light-mobile-poster.webp',
      badge: 'themes/bella-badge.png',
      // Native 16:9 4K desktop & dedicated 9:16 portrait mobile artwork.
      desktopObjectPosition: '62% 24%',
      tabletObjectPosition: '70% 24%',
      mobileObjectPosition: '54% 22%',
      auroraGradient:
        'radial-gradient(ellipse 72% 48% at 76% 10%, rgba(232,121,182,0.26), rgba(168,128,238,0.14) 52%, transparent 80%)',
      topAccentGradient:
        'linear-gradient(180deg, rgba(255,244,252,0.56) 0%, rgba(232,188,242,0.18) 55%, transparent 100%)',
      bottomGlowGradient:
        'linear-gradient(0deg, rgba(214,158,236,0.28) 0%, rgba(244,180,210,0.10) 55%, transparent 100%)',
      // Desktop asymmetric veil: clearer on the right third where Bella stands, calmer over left/center reading area.
      veilGradient:
        'linear-gradient(104deg, hsl(var(--background) / 0.54) 0%, hsl(var(--background) / 0.36) 46%, hsl(var(--background) / 0.12) 76%, hsl(var(--background) / 0.03) 100%)',
      // Mobile portrait vertical veil: vibrant open window over Bella & sky, strong full-width contrast in lower reading & composer zones.
      mobileVeilGradient:
        'linear-gradient(180deg, hsl(var(--background) / 0.40) 0%, hsl(var(--background) / 0.08) 16%, hsl(var(--background) / 0.14) 42%, hsl(var(--background) / 0.48) 70%, hsl(var(--background) / 0.80) 100%)',
    },
    dark: {
      liveWebm: 'themes/bella-dark-4k-live2d-v2.webm',
      liveMp4: 'themes/bella-dark-4k-live2d-v2.mp4',
      poster: 'themes/bella-dark-4k-poster.webp',
      mobileLiveWebm: 'themes/bella-dark-mobile-live2d-v2.webm',
      mobileLiveMp4: 'themes/bella-dark-mobile-live2d-v2.mp4',
      mobilePoster: 'themes/bella-dark-mobile-poster.webp',
      badge: 'themes/bella-badge.png',
      desktopObjectPosition: '62% 24%',
      tabletObjectPosition: '74% 24%',
      mobileObjectPosition: '52% 22%',
      auroraGradient:
        'radial-gradient(ellipse 74% 52% at 74% 12%, rgba(118,196,255,0.24), rgba(160,118,255,0.16) 50%, transparent 80%)',
      topAccentGradient:
        'linear-gradient(180deg, rgba(16,24,48,0.62) 0%, rgba(86,136,214,0.14) 58%, transparent 100%)',
      bottomGlowGradient:
        'linear-gradient(0deg, rgba(92,162,232,0.26) 0%, rgba(128,96,216,0.10) 55%, transparent 100%)',
      veilGradient:
        'linear-gradient(104deg, hsl(var(--background) / 0.68) 0%, hsl(var(--background) / 0.48) 48%, hsl(var(--background) / 0.18) 78%, hsl(var(--background) / 0.06) 100%)',
      mobileVeilGradient:
        'linear-gradient(180deg, hsl(var(--background) / 0.48) 0%, hsl(var(--background) / 0.12) 16%, hsl(var(--background) / 0.22) 44%, hsl(var(--background) / 0.58) 72%, hsl(var(--background) / 0.86) 100%)',
    },
  },
  mygo: {
    light: {
      liveWebm: 'themes/mygo-light-4k-live2d-v2.webm',
      liveMp4: 'themes/mygo-light-4k-live2d-v2.mp4',
      poster: 'themes/mygo-light-4k-poster.webp',
      mobileLiveWebm: 'themes/mygo-light-mobile-live2d-v2.webm',
      mobileLiveMp4: 'themes/mygo-light-mobile-live2d-v2.mp4',
      mobilePoster: 'themes/mygo-light-mobile-poster.webp',
      badge: 'themes/mygo-badge.png',
      desktopObjectPosition: '64% 30%',
      tabletObjectPosition: '70% 30%',
      mobileObjectPosition: '50% 24%',
      auroraGradient:
        'radial-gradient(ellipse 70% 48% at 74% 10%, rgba(56,174,236,0.24), rgba(120,218,255,0.12) 52%, transparent 80%)',
      topAccentGradient:
        'linear-gradient(180deg, rgba(235,248,255,0.56) 0%, rgba(122,202,245,0.18) 55%, transparent 100%)',
      bottomGlowGradient:
        'linear-gradient(0deg, rgba(72,172,228,0.24) 0%, rgba(145,214,248,0.08) 55%, transparent 100%)',
      veilGradient:
        'linear-gradient(104deg, hsl(var(--background) / 0.54) 0%, hsl(var(--background) / 0.36) 46%, hsl(var(--background) / 0.12) 76%, hsl(var(--background) / 0.03) 100%)',
      mobileVeilGradient:
        'linear-gradient(180deg, hsl(var(--background) / 0.40) 0%, hsl(var(--background) / 0.08) 16%, hsl(var(--background) / 0.14) 44%, hsl(var(--background) / 0.50) 72%, hsl(var(--background) / 0.80) 100%)',
    },
    dark: {
      liveWebm: 'themes/mygo-dark-4k-live2d-v2.webm',
      liveMp4: 'themes/mygo-dark-4k-live2d-v2.mp4',
      poster: 'themes/mygo-dark-4k-poster.webp',
      mobileLiveWebm: 'themes/mygo-dark-mobile-live2d-v2.webm',
      mobileLiveMp4: 'themes/mygo-dark-mobile-live2d-v2.mp4',
      mobilePoster: 'themes/mygo-dark-mobile-poster.webp',
      badge: 'themes/mygo-badge.png',
      desktopObjectPosition: '66% 28%',
      tabletObjectPosition: '78% 28%',
      mobileObjectPosition: '56% 24%',
      auroraGradient:
        'radial-gradient(ellipse 72% 52% at 78% 12%, rgba(214,162,148,0.24), rgba(126,98,116,0.18) 52%, transparent 80%)',
      topAccentGradient:
        'linear-gradient(180deg, rgba(28,22,28,0.62) 0%, rgba(132,102,118,0.16) 58%, transparent 100%)',
      bottomGlowGradient:
        'linear-gradient(0deg, rgba(168,128,124,0.24) 0%, rgba(105,89,98,0.10) 55%, transparent 100%)',
      veilGradient:
        'linear-gradient(104deg, hsl(var(--background) / 0.68) 0%, hsl(var(--background) / 0.48) 48%, hsl(var(--background) / 0.18) 78%, hsl(var(--background) / 0.06) 100%)',
      mobileVeilGradient:
        'linear-gradient(180deg, hsl(var(--background) / 0.48) 0%, hsl(var(--background) / 0.12) 16%, hsl(var(--background) / 0.22) 44%, hsl(var(--background) / 0.56) 72%, hsl(var(--background) / 0.86) 100%)',
    },
  },
  gbc: {
    light: {
      liveWebm: 'themes/gbc-light-4k-live2d-v3.webm',
      liveMp4: 'themes/gbc-light-4k-live2d-v3.mp4',
      poster: 'themes/gbc-light-4k-poster.webp',
      mobileLiveWebm: 'themes/gbc-light-mobile-live2d-v3.webm',
      mobileLiveMp4: 'themes/gbc-light-mobile-live2d-v3.mp4',
      mobilePoster: 'themes/gbc-light-mobile-poster.webp',
      badge: 'themes/gbc-badge.png',
      desktopObjectPosition: '66% 28%',
      tabletObjectPosition: '68% 28%',
      mobileObjectPosition: '50% 24%',
      auroraGradient:
        'radial-gradient(ellipse 72% 48% at 72% 10%, rgba(236,72,96,0.20), rgba(56,189,224,0.16) 54%, transparent 82%)',
      topAccentGradient:
        'linear-gradient(180deg, rgba(242,250,255,0.56) 0%, rgba(164,220,248,0.18) 55%, transparent 100%)',
      bottomGlowGradient:
        'linear-gradient(0deg, rgba(226,92,108,0.22) 0%, rgba(72,188,208,0.10) 55%, transparent 100%)',
      veilGradient:
        'linear-gradient(104deg, hsl(var(--background) / 0.56) 0%, hsl(var(--background) / 0.34) 40%, hsl(var(--background) / 0.10) 70%, hsl(var(--background) / 0.03) 100%)',
      mobileVeilGradient:
        'linear-gradient(180deg, hsl(var(--background) / 0.38) 0%, hsl(var(--background) / 0.06) 15%, hsl(var(--background) / 0.12) 44%, hsl(var(--background) / 0.50) 72%, hsl(var(--background) / 0.82) 100%)',
    },
    dark: {
      liveWebm: 'themes/gbc-dark-4k-live2d-v3.webm',
      liveMp4: 'themes/gbc-dark-4k-live2d-v3.mp4',
      poster: 'themes/gbc-dark-4k-poster.webp',
      mobileLiveWebm: 'themes/gbc-dark-mobile-live2d-v3.webm',
      mobileLiveMp4: 'themes/gbc-dark-mobile-live2d-v3.mp4',
      mobilePoster: 'themes/gbc-dark-mobile-poster.webp',
      badge: 'themes/gbc-badge.png',
      desktopObjectPosition: '66% 28%',
      tabletObjectPosition: '68% 28%',
      mobileObjectPosition: '50% 24%',
      auroraGradient:
        'radial-gradient(ellipse 74% 52% at 72% 12%, rgba(234,76,102,0.22), rgba(92,118,224,0.18) 52%, transparent 82%)',
      topAccentGradient:
        'linear-gradient(180deg, rgba(16,22,44,0.64) 0%, rgba(110,82,148,0.16) 58%, transparent 100%)',
      bottomGlowGradient:
        'linear-gradient(0deg, rgba(232,142,84,0.22) 0%, rgba(196,68,96,0.12) 55%, transparent 100%)',
      veilGradient:
        'linear-gradient(104deg, hsl(var(--background) / 0.68) 0%, hsl(var(--background) / 0.44) 42%, hsl(var(--background) / 0.14) 72%, hsl(var(--background) / 0.05) 100%)',
      mobileVeilGradient:
        'linear-gradient(180deg, hsl(var(--background) / 0.46) 0%, hsl(var(--background) / 0.10) 15%, hsl(var(--background) / 0.18) 44%, hsl(var(--background) / 0.56) 72%, hsl(var(--background) / 0.86) 100%)',
    },
  },
  mujica: {
    light: {
      liveWebm: 'themes/mujica-light-4k-live2d-v3.webm',
      liveMp4: 'themes/mujica-light-4k-live2d-v3.mp4',
      poster: 'themes/mujica-light-4k-poster.webp',
      mobileLiveWebm: 'themes/mujica-light-mobile-live2d-v3.webm',
      mobileLiveMp4: 'themes/mujica-light-mobile-live2d-v3.mp4',
      mobilePoster: 'themes/mujica-light-mobile-poster.webp',
      badge: 'themes/mujica-badge.png',
      desktopObjectPosition: '68% 26%',
      tabletObjectPosition: '74% 26%',
      mobileObjectPosition: '50% 24%',
      auroraGradient:
        'radial-gradient(ellipse 72% 48% at 74% 10%, rgba(244,148,172,0.26), rgba(246,204,142,0.16) 52%, transparent 80%)',
      topAccentGradient:
        'linear-gradient(180deg, rgba(255,248,244,0.56) 0%, rgba(246,196,206,0.18) 55%, transparent 100%)',
      bottomGlowGradient:
        'linear-gradient(0deg, rgba(238,158,176,0.26) 0%, rgba(242,202,158,0.12) 55%, transparent 100%)',
      veilGradient:
        'linear-gradient(104deg, hsl(var(--background) / 0.54) 0%, hsl(var(--background) / 0.34) 46%, hsl(var(--background) / 0.12) 76%, hsl(var(--background) / 0.03) 100%)',
      mobileVeilGradient:
        'linear-gradient(180deg, hsl(var(--background) / 0.40) 0%, hsl(var(--background) / 0.08) 16%, hsl(var(--background) / 0.14) 44%, hsl(var(--background) / 0.50) 72%, hsl(var(--background) / 0.80) 100%)',
    },
    dark: {
      liveWebm: 'themes/mujica-dark-4k-live2d-v3.webm',
      liveMp4: 'themes/mujica-dark-4k-live2d-v3.mp4',
      poster: 'themes/mujica-dark-4k-poster.webp',
      mobileLiveWebm: 'themes/mujica-dark-mobile-live2d-v3.webm',
      mobileLiveMp4: 'themes/mujica-dark-mobile-live2d-v3.mp4',
      mobilePoster: 'themes/mujica-dark-mobile-poster.webp',
      badge: 'themes/mujica-badge.png',
      desktopObjectPosition: '64% 24%',
      tabletObjectPosition: '68% 24%',
      mobileObjectPosition: '50% 24%',
      auroraGradient:
        'radial-gradient(ellipse 74% 52% at 68% 12%, rgba(196,56,92,0.26), rgba(114,132,232,0.18) 52%, transparent 82%)',
      topAccentGradient:
        'linear-gradient(180deg, rgba(16,14,34,0.66) 0%, rgba(132,58,98,0.18) 58%, transparent 100%)',
      bottomGlowGradient:
        'linear-gradient(0deg, rgba(168,46,76,0.28) 0%, rgba(86,98,176,0.12) 55%, transparent 100%)',
      veilGradient:
        'linear-gradient(104deg, hsl(var(--background) / 0.68) 0%, hsl(var(--background) / 0.44) 42%, hsl(var(--background) / 0.14) 72%, hsl(var(--background) / 0.05) 100%)',
      mobileVeilGradient:
        'linear-gradient(180deg, hsl(var(--background) / 0.48) 0%, hsl(var(--background) / 0.10) 15%, hsl(var(--background) / 0.18) 44%, hsl(var(--background) / 0.56) 72%, hsl(var(--background) / 0.86) 100%)',
    },
  },
};

const GBC_SPARKS = [
  { left: '6%', top: '16%', size: 10, delay: '0.2s' },
  { left: '19%', top: '26%', size: 8, delay: '1.1s' },
  { left: '84%', top: '13%', size: 11, delay: '1.7s' },
  { left: '93%', top: '25%', size: 8, delay: '2.3s' },
] as const;

const MUJICA_GLINTS = [
  { left: '7%', top: '15%', size: 11, delay: '0.1s' },
  { left: '22%', top: '22%', size: 8, delay: '1.3s' },
  { left: '85%', top: '14%', size: 11, delay: '1.9s' },
  { left: '92%', top: '29%', size: 9, delay: '2.6s' },
] as const;

const BELLA_STARS = [
  { left: '6%', top: '14%', size: 11, delay: '0s' },
  { left: '20%', top: '24%', size: 8, delay: '1.2s' },
  { left: '84%', top: '12%', size: 12, delay: '1.8s' },
  { left: '93%', top: '28%', size: 8, delay: '2.5s' },
] as const;

const MYGO_RAINDROPS = [
  { left: '7%', delay: '0s', duration: '2.8s', color: '#77BBDD' },
  { left: '16%', delay: '0.9s', duration: '3.1s', color: '#FF8899' },
  { left: '84%', delay: '0.5s', duration: '2.9s', color: '#FFDD88' },
  { left: '91%', delay: '1.4s', duration: '2.6s', color: '#99B8D8' },
  { left: '96%', delay: '1.1s', duration: '2.7s', color: '#88DDAA' },
] as const;

function readReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function readPortraitMobile(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia(PORTRAIT_MOBILE_QUERY).matches;
}

function readSaveData(): boolean {
  if (typeof navigator === 'undefined') return false;
  const conn = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
  return Boolean(conn?.saveData);
}

/**
 * Full-bleed looping dynamic scenic wallpaper + adaptive frosted studio veil
 * for video packs and local illustrated scenes with independent ambient effects.
 * Adapts orientation-specific media, subject framing, reading veil direction, and instant-poster
 * video playback across 2K/4K desktop monitors, tablets, and portrait mobile screens.
 */
export default function AnimatedThemeBackdrop() {
  const { isDarkMode } = useTheme();
  const context = useAnimatedThemes();
  const activeTheme = context?.activeTheme ?? null;
  const intensity = context?.intensity ?? 'standard';
  const customFile = activeTheme ? context?.customBackdrops[activeTheme] : undefined;
  const [reducedMotion, setReducedMotion] = useState(readReducedMotion);
  const [isPortraitMobile, setIsPortraitMobile] = useState(readPortraitMobile);
  const [saveData, setSaveData] = useState(readSaveData);
  const [uiReduced, setUiReduced] = useState(() =>
    typeof document !== 'undefined' && document.documentElement.dataset.reducedMotion === 'true');
  // Load the video only when the live scene cannot render.
  const [arisFallback, setArisFallback] = useState(false);
  const [videoPlaying, setVideoPlaying] = useState(false);

  // Never spin on a missing poster. Restore once after a transient failure, then only on an external wake.
  const retriedPoster = useRef('');
  const [failedPreview, setFailedPreview] = useState<string | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
    const portraitQuery = window.matchMedia(PORTRAIT_MOBILE_QUERY);
    const onMotionChange = () => setReducedMotion(motionQuery.matches);
    const onPortraitChange = () => setIsPortraitMobile(portraitQuery.matches);
    setReducedMotion(motionQuery.matches);
    setIsPortraitMobile(portraitQuery.matches);
    motionQuery.addEventListener?.('change', onMotionChange);
    portraitQuery.addEventListener?.('change', onPortraitChange);
    return () => {
      motionQuery.removeEventListener?.('change', onMotionChange);
      portraitQuery.removeEventListener?.('change', onPortraitChange);
    };
  }, []);

  useEffect(() => {
    if (!activeTheme) return;
    const connection = (navigator as Navigator & { connection?: EventTarget }).connection;
    const sync = () => {
      setSaveData(readSaveData());
      setUiReduced(document.documentElement.dataset.reducedMotion === 'true');
    };
    sync();
    const observer = typeof MutationObserver === 'undefined' ? null : new MutationObserver(sync);
    observer?.observe(document.documentElement, { attributes: true, attributeFilter: ['data-reduced-motion'] });
    connection?.addEventListener?.('change', sync);
    window.addEventListener('pageshow', sync);
    document.addEventListener('visibilitychange', sync);
    return () => {
      observer?.disconnect();
      connection?.removeEventListener?.('change', sync);
      window.removeEventListener('pageshow', sync);
      document.removeEventListener('visibilitychange', sync);
    };
  }, [activeTheme]);

  const customMedia = useMemo(() => {
    if (!customFile) return null;
    const isVideo = customFile.type.startsWith('video/') || /\.(mp4|webm)$/i.test(customFile.name);
    return { url: URL.createObjectURL(customFile), isVideo };
  }, [customFile]);

  useEffect(() => {
    if (!customMedia) return;
    return () => URL.revokeObjectURL(customMedia.url);
  }, [customMedia]);

  const variant = isDarkMode ? 'dark' : 'light';
  const layoutMode = isPortraitMobile ? 'portrait' : 'desktop';
  const videoKey = `${activeTheme ?? 'none'}-${variant}-${layoutMode}`;
  const preferStaticPoster = reducedMotion || saveData || ((activeTheme === 'oregairu' || activeTheme === 'bellaSunset' || activeTheme === 'aris') && uiReduced);

  useEffect(() => {
    if (failedPreview !== videoKey || activeTheme !== 'oregairu' || customMedia || intensity === 'off') return;
    const recover = () => {
      if (document.hidden || navigator.onLine === false || readSaveData()) return;
      retriedPoster.current = videoKey;
      setFailedPreview(null);
    };
    const timer = retriedPoster.current !== videoKey && !saveData ? window.setTimeout(recover, 1100) : 0;
    window.addEventListener('online', recover);
    window.addEventListener('pageshow', recover);
    document.addEventListener('visibilitychange', recover);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('online', recover);
      window.removeEventListener('pageshow', recover);
      document.removeEventListener('visibilitychange', recover);
    };
  }, [activeTheme, customMedia, failedPreview, intensity, saveData, videoKey]);

  useEffect(() => {
    setVideoPlaying(false);
    if (!activeTheme || intensity === 'off' || preferStaticPoster || customMedia) return;
    const el = videoRef.current;
    if (!el) return;

    // Ensure DOM mute/inline attributes are synced for strict iOS Safari / mobile WebView autoplay.
    el.muted = true;
    el.defaultMuted = true;
    el.playsInline = true;

    let retryOnGesture = false;
    const onFirstGesture = () => {
      retryOnGesture = false;
      ensurePlaying();
    };

    const ensurePlaying = () => {
      if (typeof el.play !== 'function') return;
      if (!el.paused && el.readyState >= 2) {
        setVideoPlaying(true);
        return;
      }
      void Promise.resolve(el.play())
        .then(() => {
          if (!el.paused) setVideoPlaying(true);
        })
        .catch(() => {
          if (!retryOnGesture && typeof window !== 'undefined') {
            retryOnGesture = true;
            window.addEventListener('pointerdown', onFirstGesture, { once: true, passive: true });
          }
        });
    };

    const onPlaying = () => setVideoPlaying(true);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') ensurePlaying();
    };

    ensurePlaying();
    el.addEventListener('canplay', ensurePlaying);
    el.addEventListener('playing', onPlaying);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      el.removeEventListener('canplay', ensurePlaying);
      el.removeEventListener('playing', onPlaying);
      document.removeEventListener('visibilitychange', onVisibility);
      if (retryOnGesture && typeof window !== 'undefined') {
        window.removeEventListener('pointerdown', onFirstGesture);
      }
    };
  }, [activeTheme, intensity, preferStaticPoster, customMedia, videoKey, arisFallback]);

  if (!activeTheme || intensity === 'off') return null;

  const base = import.meta.env.BASE_URL;
  const media = BUILTIN_PACKS[activeTheme][variant];
  const video = 'liveWebm' in media ? media : null;
  const activePoster = video && isPortraitMobile ? video.mobilePoster : media.poster;
  const ambient = 'ambient' in media && !customMedia;
  const wallpaperOpacity = intensity === 'standard'
    ? (isDarkMode ? 0.68 : 0.66)
    : (isDarkMode ? 0.34 : 0.30);
  const edgeOpacity = intensity === 'standard' ? 0.92 : 0.48;

  const mediaPositionVars: ThemeBackdropCssVars = {
    '--theme-media-pos-desktop': media.desktopObjectPosition,
    '--theme-media-pos-tablet': media.tabletObjectPosition,
    '--theme-media-pos-portrait': media.mobileObjectPosition,
  };

  const veilVars: ThemeBackdropCssVars = {
    '--theme-veil-desktop': media.veilGradient,
    '--theme-veil-mobile': media.mobileVeilGradient,
  };

  // Keep the same theme ID and user settings; only its built-in art changes.
  const preview = ambient && activeTheme === 'oregairu';
  const showV2 = preview && failedPreview !== videoKey;
  const sceneBase = `${base}themes/oregairu-${showV2 ? 'v2-' : ''}${variant}`;
  const poster = (
    <img
      key={showV2 ? videoKey : undefined}
      src={showV2 ? `${sceneBase}.webp` : `${base}${activePoster}`}
      onLoad={showV2 ? () => { retriedPoster.current = ''; } : undefined}
      onError={showV2 ? () => setFailedPreview(videoKey) : undefined}
      alt=""
      decoding="async"
      data-theme-poster="true"
      style={mediaPositionVars}
      className="theme-backdrop-media absolute inset-0 h-full w-full object-cover"
    />
  );

  return (
    <div
      aria-hidden="true"
      data-dynamic-theme={activeTheme}
      data-dynamic-variant={variant}
      data-dynamic-intensity={intensity}
      data-dynamic-layout={layoutMode}
      className="pointer-events-none absolute inset-0 z-0 select-none overflow-hidden"
    >
      {/* Layer 1: Full-page seamless looping dynamic artwork (or user custom backdrop) */}
      <div
        data-theme-layer="media"
        className="theme-backdrop-stage fixed inset-0"
        data-theme-preview={preview ? (showV2 ? 'v2' : 'fallback') : undefined}
        style={{
          opacity: ambient && intensity === 'standard' ? 0.76 : wallpaperOpacity,
          willChange: preview ? 'filter, opacity' : undefined,
        }}
      >
        {customMedia ? (
          customMedia.isVideo ? (
            <video
              key={customMedia.url}
              src={customMedia.url}
              autoPlay
              loop
              muted
              playsInline
              disablePictureInPicture
              disableRemotePlayback
              className="theme-backdrop-media h-full w-full object-cover object-center"
            />
          ) : (
            <img
              src={customMedia.url}
              alt=""
              className="animate-theme-banner h-full w-full object-cover object-center"
            />
          )
        ) : (
          <>
            {/* Crisp high-res poster underlay guarantees zero black flash on slow networks & crisp fallback in Low Power Mode */}
            {preview ? (
              <picture className="contents">
                {/* Let the browser choose one candidate before fetching; the 9:16 mobile art is independently composed. */}
                <source media={PORTRAIT_MOBILE_QUERY} srcSet={`${sceneBase}-mobile.webp`} />
                {!saveData && (
                  <source
                    sizes={showV2 ? '(min-aspect-ratio: 16/9) 100vw, 177.78vh' : '100vw'}
                    srcSet={`${sceneBase}.webp 1344w, ${sceneBase}-2k.webp 2560w, ${sceneBase}-4k.webp 3840w`}
                  />
                )}
                {poster}
              </picture>
            ) : poster}
            {activeTheme === 'aris' && (
              <ArisLayer paused={preferStaticPoster} onFallback={setArisFallback} />
            )}
            {video && (activeTheme === 'aris' ? arisFallback : !preferStaticPoster) && (
              <video
                ref={videoRef}
                key={videoKey}
                poster={`${base}${activePoster}`}
                autoPlay
                loop
                muted
                playsInline
                disablePictureInPicture
                disableRemotePlayback
                preload="auto"
                data-video-playing={videoPlaying ? 'true' : 'false'}
                style={mediaPositionVars}
                className={`theme-backdrop-media absolute inset-0 h-full w-full object-cover transition-opacity duration-500 ${
                  videoPlaying ? 'opacity-100' : 'opacity-0'
                }`}
              >
                <source src={`${base}${isPortraitMobile ? video.mobileLiveWebm : video.liveWebm}`} type="video/webm" />
                <source src={`${base}${isPortraitMobile ? video.mobileLiveMp4 : video.liveMp4}`} type="video/mp4" />
              </video>
            )}
          </>
        )}
        {ambient && activeTheme === 'bellaSunset' && !preferStaticPoster && (
          <BellaSunset src={base + activePoster} style={mediaPositionVars} subtle={intensity === 'subtle'} />
        )}
        {showV2 && !preferStaticPoster ? <OregairuV2Layers key={videoKey} /> : null}
      </div>


      {/* Layer 2: Responsive atmospheric reading veil (asymmetric horizontal on desktop, balanced vertical on portrait mobile) */}
      <div
        data-theme-layer="veil"
        className="theme-backdrop-stage theme-backdrop-veil fixed inset-0"
        style={veilVars}
      />

      {/* Layer 3: Refined translucent top aurora accent & emblem */}
      <div
        data-theme-edge="top"
        className="absolute inset-x-0 top-0 z-10 h-[calc(var(--theme-top-strip-height)+env(safe-area-inset-top,0px))]"
        style={{
          opacity: edgeOpacity,
          backgroundImage: media.topAccentGradient,
        }}
      />

      {video && (
        <div
          className="animate-theme-aurora absolute inset-x-0 top-0 h-44 sm:h-56"
          style={{ backgroundImage: media.auroraGradient }}
        />
      )}

      {media.badge && (
        <img
          src={`${base}${media.badge}`}
          alt=""
          className="absolute right-4 top-14 hidden h-7 w-7 object-contain opacity-75 drop-shadow sm:block"
        />
      )}

      {/* Layer 4: Subtle edge ambient micro-particles harmonizing with the live backdrop */}
      {activeTheme === 'bella' ? (
        <div className="absolute inset-0 opacity-70 sm:opacity-100">
          {BELLA_STARS.map((star) => (
            <svg
              key={`${star.left}-${star.top}`}
              viewBox="0 0 24 24"
              width={star.size}
              height={star.size}
              className={
                isDarkMode
                  ? 'animate-theme-twinkle absolute text-sky-200 drop-shadow-[0_0_6px_rgba(165,220,255,0.85)]'
                  : 'animate-theme-twinkle absolute text-fuchsia-400 drop-shadow-[0_0_5px_rgba(209,144,223,0.8)]'
              }
              style={{ left: star.left, top: star.top, animationDelay: star.delay }}
            >
              <path d="M12 1 L14.5 9.5 L23 12 L14.5 14.5 L12 23 L9.5 14.5 L1 12 L9.5 9.5 Z" fill="currentColor" />
            </svg>
          ))}
        </div>
      ) : activeTheme === 'gbc' ? (
        <div className="absolute inset-0 opacity-70 sm:opacity-100">
          {GBC_SPARKS.map((spark) => (
            <svg
              key={`${spark.left}-${spark.top}`}
              viewBox="0 0 24 24"
              width={spark.size}
              height={spark.size}
              className={
                isDarkMode
                  ? 'animate-theme-twinkle absolute text-amber-200 drop-shadow-[0_0_6px_rgba(255,176,112,0.85)]'
                  : 'animate-theme-twinkle absolute text-rose-400 drop-shadow-[0_0_5px_rgba(244,104,124,0.8)]'
              }
              style={{ left: spark.left, top: spark.top, animationDelay: spark.delay }}
            >
              <path d="M12 1 L14.5 9.5 L23 12 L14.5 14.5 L12 23 L9.5 14.5 L1 12 L9.5 9.5 Z" fill="currentColor" />
            </svg>
          ))}
        </div>
      ) : activeTheme === 'mujica' ? (
        <div className="absolute inset-0 opacity-70 sm:opacity-100">
          {MUJICA_GLINTS.map((glint) => (
            <svg
              key={`${glint.left}-${glint.top}`}
              viewBox="0 0 24 24"
              width={glint.size}
              height={glint.size}
              className={
                isDarkMode
                  ? 'animate-theme-twinkle absolute text-rose-300 drop-shadow-[0_0_6px_rgba(220,96,136,0.9)]'
                  : 'animate-theme-twinkle absolute text-pink-300 drop-shadow-[0_0_5px_rgba(244,164,186,0.85)]'
              }
              style={{ left: glint.left, top: glint.top, animationDelay: glint.delay }}
            >
              <path d="M12 1 L14.5 9.5 L23 12 L14.5 14.5 L12 23 L9.5 14.5 L1 12 L9.5 9.5 Z" fill="currentColor" />
            </svg>
          ))}
        </div>
      ) : activeTheme === 'mygo' ? (
        <div className="absolute inset-0 opacity-65 sm:opacity-100">
          {MYGO_RAINDROPS.map((drop) => (
            <span
              key={`${drop.left}-${drop.delay}`}
              className="animate-theme-rain absolute top-0 block h-8 w-[1.5px] rounded-full sm:h-9"
              style={{
                left: drop.left,
                background: `linear-gradient(to bottom, transparent, ${drop.color})`,
                animationDelay: drop.delay,
                animationDuration: drop.duration,
              }}
            />
          ))}
        </div>
      ) : null}

      {/* Layer 5: Clean atmospheric bottom vignette rim */}
      <div
        data-theme-edge="bottom"
        className="absolute inset-x-0 bottom-0 z-10 h-[calc(3rem+env(safe-area-inset-bottom,0px))]"
        style={{
          opacity: edgeOpacity,
          backgroundImage: media.bottomGlowGradient,
        }}
      />
    </div>
  );
}
