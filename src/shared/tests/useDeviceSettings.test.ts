import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { useDeviceSettings } from '@/shared/hooks/useDeviceSettings';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function resize(width: number, height: number) {
  act(() => {
    vi.stubGlobal('innerWidth', width);
    vi.stubGlobal('innerHeight', height);
    window.dispatchEvent(new Event('resize'));
  });
}

function useLayouts() {
  const workspace = useDeviceSettings({ trackPWA: false });
  const composer = useDeviceSettings({ trackPWA: false, mobileBreakpoint: 640 });
  return [workspace.isMobile, composer.isMobile];
}

it('keeps the drawer and compact composer when a touch phone rotates past both width breakpoints', () => {
  const media = new EventTarget();
  vi.stubGlobal('matchMedia', (query: string) => {
    expect(query).toContain('(pointer: coarse)');
    expect(query).toContain('(max-height: 499px)');
    return Object.assign(media, { matches: window.innerHeight < 500 });
  });
  resize(390, 844);
  const { result } = renderHook(useLayouts);
  expect(result.current).toEqual([true, true]);
  resize(844, 390);
  expect(result.current).toEqual([true, true]);
  resize(844, 500);
  expect(result.current).toEqual([false, false]);
  resize(710, 900);
  expect(result.current).toEqual([true, false]);
  resize(320, 568);
  expect(result.current).toEqual([true, true]);
});

it('preserves desktop controls on short mouse windows and releases the pointer listeners on unmount', () => {
  const media = Object.assign(new EventTarget(), { matches: false });
  const remove = vi.spyOn(media, 'removeEventListener');
  vi.stubGlobal('matchMedia', () => media);
  resize(844, 390);
  const { result, unmount } = renderHook(useLayouts);
  expect(result.current).toEqual([false, false]);
  act(() => {
    media.matches = true;
    media.dispatchEvent(new Event('change'));
  });
  expect(result.current).toEqual([true, true]);
  unmount();
  expect(remove).toHaveBeenCalledTimes(2);
});
