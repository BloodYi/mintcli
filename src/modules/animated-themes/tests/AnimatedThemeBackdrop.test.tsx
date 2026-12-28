import { act, fireEvent, render } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';

import AnimatedThemeBackdrop from '@/modules/animated-themes/AnimatedThemeBackdrop';
import { useAnimatedThemes } from '@/modules/animated-themes/context/useAnimatedThemes';
import { useTheme } from '@/shared/context/ThemeContext';

vi.mock('@/modules/animated-themes/context/useAnimatedThemes', () => ({ useAnimatedThemes: vi.fn() }));
vi.mock('@/shared/context/ThemeContext', () => ({ useTheme: vi.fn() }));

describe('AnimatedThemeBackdrop', () => {
  test.each([
    ['aris', 'light', 'aris-desktop.webm', 'aris-desktop.mp4', 'aris-desktop.webp', '0.66', '50% 24%', '50% 24%'],
    ['aris', 'dark', 'aris-desktop.webm', 'aris-desktop.mp4', 'aris-desktop.webp', '0.68', '50% 24%', '50% 24%'],
    ['bella', 'light', 'bella-light-4k-live2d-v2.webm', 'bella-light-4k-live2d-v2.mp4', 'bella-light-4k-poster.webp', '0.66', '62% 24%', '54% 22%'],
    ['bella', 'dark', 'bella-dark-4k-live2d-v2.webm', 'bella-dark-4k-live2d-v2.mp4', 'bella-dark-4k-poster.webp', '0.68', '62% 24%', '52% 22%'],
    ['mygo', 'light', 'mygo-light-4k-live2d-v2.webm', 'mygo-light-4k-live2d-v2.mp4', 'mygo-light-4k-poster.webp', '0.66', '64% 30%', '50% 24%'],
    ['mygo', 'dark', 'mygo-dark-4k-live2d-v2.webm', 'mygo-dark-4k-live2d-v2.mp4', 'mygo-dark-4k-poster.webp', '0.68', '66% 28%', '56% 24%'],
    ['gbc', 'light', 'gbc-light-4k-live2d-v3.webm', 'gbc-light-4k-live2d-v3.mp4', 'gbc-light-4k-poster.webp', '0.66', '66% 28%', '50% 24%'],
    ['gbc', 'dark', 'gbc-dark-4k-live2d-v3.webm', 'gbc-dark-4k-live2d-v3.mp4', 'gbc-dark-4k-poster.webp', '0.68', '66% 28%', '50% 24%'],
    ['mujica', 'light', 'mujica-light-4k-live2d-v3.webm', 'mujica-light-4k-live2d-v3.mp4', 'mujica-light-4k-poster.webp', '0.66', '68% 26%', '50% 24%'],
    ['mujica', 'dark', 'mujica-dark-4k-live2d-v3.webm', 'mujica-dark-4k-live2d-v3.mp4', 'mujica-dark-4k-poster.webp', '0.68', '64% 24%', '50% 24%'],
  ] as const)(
    '%s %s renders 4K poster underlay, looping video, responsive framing vars, and dual veils',
    (theme, variant, webm, mp4, poster, opacity, desktopPos, portraitPos) => {
      vi.mocked(useTheme).mockReturnValue({
        isDarkMode: variant === 'dark',
        themeMode: theme,
        skinAppearance: variant,
        setThemeMode: vi.fn(),
        toggleDarkMode: vi.fn(),
        setSkinAppearance: vi.fn(),
      });
      const state = {
        activeTheme: theme,
        intensity: 'standard',
        customBackdrops: {},
        ready: true,
        setIntensity: vi.fn(),
        uploadBackdrop: vi.fn(),
        resetBackdrop: vi.fn(),
      } as const;
      vi.mocked(useAnimatedThemes).mockReturnValue(state);

      const { container, rerender } = render(<AnimatedThemeBackdrop />);
      const root = container.querySelector('[data-dynamic-theme]') as HTMLElement | null;
      const top = container.querySelector('[data-theme-edge="top"]');
      const bottom = container.querySelector('[data-theme-edge="bottom"]');
      const mediaLayer = container.querySelector('[data-theme-layer="media"]') as HTMLElement | null;
      const veilLayer = container.querySelector('[data-theme-layer="veil"]') as HTMLElement | null;
      const posterImg = container.querySelector('img[data-theme-poster="true"]') as HTMLImageElement | null;
      const video = container.querySelector('video') as HTMLVideoElement | null;
      const sources = Array.from(container.querySelectorAll('video source')).map((node) => node.getAttribute('src') || '');

      expect(root?.getAttribute('data-dynamic-layout')).toBe('desktop');
      expect(top).toBeTruthy();
      expect(bottom).toBeTruthy();
      expect(mediaLayer?.style.opacity).toBe(opacity);
      expect(posterImg?.getAttribute('src')).toMatch(new RegExp(`${poster}$`));
      expect(posterImg?.style.getPropertyValue('--theme-media-pos-desktop')).toBe(desktopPos);
      expect(posterImg?.style.getPropertyValue('--theme-media-pos-portrait')).toBe(portraitPos);
      expect(video?.getAttribute('poster')).toMatch(new RegExp(`${poster}$`));
      expect(video?.style.getPropertyValue('--theme-media-pos-portrait')).toBe(portraitPos);
      expect(video?.getAttribute('data-video-playing')).toBe('false');
      expect(sources.some((src) => src.endsWith(webm))).toBe(true);
      expect(sources.some((src) => src.endsWith(mp4))).toBe(true);

      // Desktop horizontal veil and mobile portrait vertical veil are both wired via CSS custom properties.
      expect(veilLayer?.style.getPropertyValue('--theme-veil-desktop')).toContain('104deg');
      expect(veilLayer?.style.getPropertyValue('--theme-veil-mobile')).toContain('180deg');

      // Once video begins playback, it reveals smoothly over the instant poster underlay.
      fireEvent(video!, new Event('playing'));
      expect(video?.getAttribute('data-video-playing')).toBe('true');

      vi.mocked(useAnimatedThemes).mockReturnValue({ ...state, intensity: 'off' });
      rerender(<AnimatedThemeBackdrop />);
      expect(container.childElementCount).toBe(0);
    },
  );

  test('switches to dedicated 9:16 portrait mobile assets when portrait mobile media query matches', () => {
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query.includes('max-aspect-ratio: 82 / 100'),
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });

    try {
      vi.mocked(useTheme).mockReturnValue({
        isDarkMode: false,
        themeMode: 'mygo',
        skinAppearance: 'light',
        setThemeMode: vi.fn(),
        toggleDarkMode: vi.fn(),
        setSkinAppearance: vi.fn(),
      });
      vi.mocked(useAnimatedThemes).mockReturnValue({
        activeTheme: 'mygo',
        intensity: 'standard',
        customBackdrops: {},
        ready: true,
        setIntensity: vi.fn(),
        uploadBackdrop: vi.fn(),
        resetBackdrop: vi.fn(),
      });

      const { container } = render(<AnimatedThemeBackdrop />);
      const root = container.querySelector('[data-dynamic-theme]') as HTMLElement | null;
      const posterImg = container.querySelector('img[data-theme-poster="true"]') as HTMLImageElement | null;
      const video = container.querySelector('video') as HTMLVideoElement | null;
      const sources = Array.from(container.querySelectorAll('video source')).map((node) => node.getAttribute('src') || '');

      expect(root?.getAttribute('data-dynamic-layout')).toBe('portrait');
      expect(posterImg?.getAttribute('src')).toMatch(/mygo-light-mobile-poster\.webp$/);
      expect(video?.getAttribute('poster')).toMatch(/mygo-light-mobile-poster\.webp$/);
      expect(sources.some((src) => src.endsWith('mygo-light-mobile-live2d-v2.webm'))).toBe(true);
      expect(sources.some((src) => src.endsWith('mygo-light-mobile-live2d-v2.mp4'))).toBe(true);
    } finally {
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        value: originalMatchMedia,
      });
    }
  });

  test('falls back to static poster without video element when prefers-reduced-motion is enabled', () => {
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query.includes('prefers-reduced-motion'),
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });

    try {
      vi.mocked(useTheme).mockReturnValue({
        isDarkMode: true,
        themeMode: 'mygo',
        skinAppearance: 'dark',
        setThemeMode: vi.fn(),
        toggleDarkMode: vi.fn(),
        setSkinAppearance: vi.fn(),
      });
      vi.mocked(useAnimatedThemes).mockReturnValue({
        activeTheme: 'mygo',
        intensity: 'subtle',
        customBackdrops: {},
        ready: true,
        setIntensity: vi.fn(),
        uploadBackdrop: vi.fn(),
        resetBackdrop: vi.fn(),
      });

      const { container } = render(<AnimatedThemeBackdrop />);
      expect(container.querySelector('img[data-theme-poster="true"]')).toBeTruthy();
      expect(container.querySelector('video')).toBeNull();
      expect((container.querySelector('[data-theme-layer="media"]') as HTMLElement | null)?.style.opacity).toBe('0.34');
    } finally {
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        value: originalMatchMedia,
      });
    }
  });
});

describe('Oregairu illustrated backdrop', () => {
  const state = {
    activeTheme: 'oregairu',
    intensity: 'standard',
    customBackdrops: {},
    ready: true,
    setIntensity: vi.fn(),
    uploadBackdrop: vi.fn(),
    resetBackdrop: vi.fn(),
  } as const;

  function select(dark: boolean) {
    vi.mocked(useTheme).mockReturnValue({
      isDarkMode: dark,
      themeMode: 'oregairu',
      skinAppearance: dark ? 'dark' : 'light',
      setThemeMode: vi.fn(),
      toggleDarkMode: vi.fn(),
      setSkinAppearance: vi.fn(),
    });
    vi.mocked(useAnimatedThemes).mockReturnValue(state);
  }

  test('switches local artwork and effects without loading a video, badge or other pack', () => {
    select(false);
    const { container, rerender } = render(<AnimatedThemeBackdrop />);
    for (const variant of ['light', 'dark']) {
      select(variant === 'dark');
      rerender(<AnimatedThemeBackdrop />);
      expect(container.querySelector('img')?.getAttribute('src')).toBe(
        `${import.meta.env.BASE_URL}themes/oregairu-v2-${variant}.webp`,
      );
      const variants = container.querySelectorAll('picture source');
      expect(variants).toHaveLength(2);
      expect(variants[0].getAttribute('media')).toContain('orientation: portrait');
      expect(variants[0].getAttribute('srcset')).toContain(`oregairu-v2-${variant}-mobile.webp`);
      expect(variants[1].getAttribute('sizes')).toContain('177.78vh');
      expect(variants[1].getAttribute('srcset')).toContain(`oregairu-v2-${variant}-2k.webp 2560w`);
      expect(variants[1].getAttribute('srcset')).toContain(`oregairu-v2-${variant}-4k.webp 3840w`);
      expect(container.querySelector('[data-season-air], [data-oregairu-wind]')).toBeNull();
      expect(container.querySelectorAll('img')).toHaveLength(1);
      expect(container.querySelector('video, .animate-theme-rain, .animate-theme-aurora')).toBeNull();
    }
    vi.mocked(useAnimatedThemes).mockReturnValue({ ...state, intensity: 'off' });
    rerender(<AnimatedThemeBackdrop />);
    expect(container.childElementCount).toBe(0);
  });

  test('loads V2 by default, never restoring legacy effects when the V2 poster fails', () => {
    const path = window.location.href;
    try {
      select(false);
      const { container, rerender } = render(<AnimatedThemeBackdrop />);
      for (const variant of ['light', 'dark']) {
        select(variant === 'dark');
        rerender(<AnimatedThemeBackdrop />);
        const poster = container.querySelector('img[data-theme-poster]') as HTMLImageElement;
        expect(poster.getAttribute('src')).toContain(`oregairu-v2-${variant}.webp`);
        expect(container.querySelector('[data-theme-preview="v2"]')).toBeTruthy();
        const sources = container.querySelectorAll('picture source');
        expect(sources[0].getAttribute('srcset')).toContain(`oregairu-v2-${variant}-mobile.webp`);
        expect(sources[1].getAttribute('srcset')).toContain(`oregairu-v2-${variant}-4k.webp 3840w`);
        expect(sources[1].getAttribute('sizes')).toContain('177.78vh');
        expect(container.querySelector('video,[data-oregairu-wind],[data-season-air]')).toBeNull();
        fireEvent.error(poster);
        expect(container.querySelector('[data-theme-preview="fallback"] img')?.getAttribute('src')).toContain(
          `oregairu-${variant}.webp`,
        );
        expect(container.querySelector('canvas,video,[data-season-air]')).toBeNull();
      }
    } finally {
      window.history.replaceState(null, '', path);
    }
  });

  test('retains the static portrait poster with reduced motion', () => {
    const actual = window.matchMedia.bind(window);
    vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
      ...actual(query),
      matches: query.includes('max-aspect-ratio') || query.includes('prefers-reduced-motion'),
    }));
    select(false);
    const { container } = render(<AnimatedThemeBackdrop />);
    expect(container.querySelector('[data-dynamic-layout="portrait"] [data-theme-poster]')).toBeTruthy();
    expect(container.querySelector('video, [data-season-air]')).toBeNull();
  });

  test('save-data suppresses the atmosphere and preserves a single dark poster', () => {
    const previous = Object.getOwnPropertyDescriptor(navigator, 'connection');
    Object.defineProperty(navigator, 'connection', { configurable: true, value: { saveData: true } });
    try {
      select(true);
      const { container } = render(<AnimatedThemeBackdrop />);
      expect(container.querySelectorAll('[data-theme-poster]')).toHaveLength(1);
      expect(container.querySelector('picture source:not([media])')).toBeNull();
      expect(container.querySelector('video, [data-season-air]')).toBeNull();
    } finally {
      if (previous) Object.defineProperty(navigator, 'connection', previous);
      else Reflect.deleteProperty(navigator, 'connection');
    }
  });

  test('reacts to the device data saver changing after the workspace mounts', () => {
    const previous = Object.getOwnPropertyDescriptor(navigator, 'connection');
    const connection = Object.assign(new EventTarget(), { saveData: true });
    Object.defineProperty(navigator, 'connection', { configurable: true, value: connection });
    try {
      select(false);
      const { container, unmount } = render(<AnimatedThemeBackdrop />);
      expect(container.querySelector('source:not([media])')).toBeNull();
      act(() => { connection.saveData = false; connection.dispatchEvent(new Event('change')); });
      expect(container.querySelector('source:not([media])')?.getAttribute('srcset')).toContain('2k.webp');
      act(() => { connection.saveData = true; connection.dispatchEvent(new Event('change')); });
      expect(container.querySelector('source:not([media])')).toBeNull();
      unmount();
    } finally {
      if (previous) Object.defineProperty(navigator, 'connection', previous);
      else Reflect.deleteProperty(navigator, 'connection');
    }
  });

  test('restores a failed poster on reconnect without restoring legacy effects', () => {
    select(true);
    const { container, unmount } = render(<AnimatedThemeBackdrop />);
    fireEvent.error(container.querySelector('img[data-theme-poster]')!);
    expect(container.querySelector('[data-theme-preview="fallback"]')).toBeTruthy();
    fireEvent(window, new Event('online'));
    expect(container.querySelector('[data-theme-preview="v2"] img')?.getAttribute('src')).toContain('v2-dark.webp');
    expect(container.querySelector('video,[data-oregairu-wind],[data-season-air]')).toBeNull();
    unmount();
  });
});

test('Bella Sunset uses its own masks, respects reduced motion and can be disabled', () => {
  const state = {
    activeTheme: 'bellaSunset', intensity: 'standard', customBackdrops: {}, ready: true,
    setIntensity: vi.fn(), uploadBackdrop: vi.fn(), resetBackdrop: vi.fn(),
  } as const;
  vi.mocked(useAnimatedThemes).mockReturnValue(state);
  vi.mocked(useTheme).mockReturnValue({
    isDarkMode: false, themeMode: 'bellaSunset', skinAppearance: 'light',
    setThemeMode: vi.fn(), toggleDarkMode: vi.fn(), setSkinAppearance: vi.fn(),
  });
  const { container, unmount } = render(<AnimatedThemeBackdrop />);
  expect(container.querySelector('img')?.src).toContain('bellaSunset.webp');
  expect(container.querySelector('canvas')).toBeTruthy();
  expect(container.querySelector('video, source')).toBeNull();
  unmount();
  document.documentElement.dataset.reducedMotion = 'true';
  try {
    const view = render(<AnimatedThemeBackdrop />);
    expect(view.container.querySelector('img')).toBeTruthy();
    expect(view.container.querySelector('canvas, .sunset-petal')).toBeNull();
    vi.mocked(useAnimatedThemes).mockReturnValue({ ...state, intensity: 'off' });
    view.rerender(<AnimatedThemeBackdrop />);
    expect(view.container.firstChild).toBeNull();
  } finally {
    delete document.documentElement.dataset.reducedMotion;
  }
});

test('Aris keeps explicit playback and interaction accessible in reduced motion', () => {
  document.documentElement.dataset.reducedMotion = 'true';
  try {
    vi.mocked(useTheme).mockReturnValue({
      isDarkMode: false, themeMode: 'aris', skinAppearance: 'light',
      setThemeMode: vi.fn(), toggleDarkMode: vi.fn(), setSkinAppearance: vi.fn(),
    });
    vi.mocked(useAnimatedThemes).mockReturnValue({
      activeTheme: 'aris', intensity: 'standard', customBackdrops: {}, ready: true,
      setIntensity: vi.fn(), uploadBackdrop: vi.fn(), resetBackdrop: vi.fn(),
    });
    const view = render(<AnimatedThemeBackdrop />);
    expect(view.container.querySelector('video,canvas')).toBeNull();
    expect(document.querySelector('.aris-launch[aria-haspopup="dialog"]')).toBeTruthy();
    const play = document.querySelector('.aris-launch[aria-pressed]')!;
    fireEvent.click(play);
    expect(play.getAttribute('aria-pressed')).toBe('true');
    view.unmount();
    expect(document.querySelector('.aris-actions')).toBeNull();
  } finally {
    delete document.documentElement.dataset.reducedMotion;
  }
});
