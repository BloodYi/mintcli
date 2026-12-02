import { render } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

import AnimatedThemeBackdrop from '@/modules/animated-themes/AnimatedThemeBackdrop';
import { useAnimatedThemes } from '@/modules/animated-themes/context/useAnimatedThemes';
import { useTheme } from '@/shared/context/ThemeContext';

vi.mock('@/modules/animated-themes/context/useAnimatedThemes', () => ({ useAnimatedThemes: vi.fn() }));
vi.mock('@/shared/context/ThemeContext', () => ({ useTheme: vi.fn() }));

test.each([
  ['bella', 'light', 'bella-asoul-4k.jpg', '0.38'],
  ['bella', 'dark', 'bella-asoul-4k.jpg', '0.44'],
  ['mygo', 'light', 'mygo-5members-4k.jpg', '0.38'],
  ['mygo', 'dark', 'mygo-5members-4k.jpg', '0.44'],
] as const)('%s %s renders the matching edge strips separately from the wallpaper', (theme, variant, wallpaper, opacity) => {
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
  const top = container.querySelector('[data-theme-edge="top"]');
  const bottom = container.querySelector('[data-theme-edge="bottom"]');
  const background = container.querySelector(`img[src$="${wallpaper}"]`);

  expect(top?.querySelector(`img[src$="${theme}-${variant}-head-hd.webp"]`)).toBeTruthy();
  expect(top?.querySelector(`img[src$="${theme}-${variant}-profile.webp"]`)).toBeTruthy();
  expect(bottom?.querySelector(`img[src$="${theme}-${variant}-tail-hd.webp"]`)).toBeTruthy();
  expect(bottom?.querySelector(`img[src$="${theme}-${variant}-i-center.png"]`)).toBeTruthy();
  expect(bottom?.querySelectorAll('img[src$=".png"]')).toHaveLength(5);
  expect(background?.parentElement?.style.opacity).toBe(opacity);

  vi.mocked(useAnimatedThemes).mockReturnValue({ ...state, intensity: 'off' });
  rerender(<AnimatedThemeBackdrop />);
  expect(container.childElementCount).toBe(0);
});
