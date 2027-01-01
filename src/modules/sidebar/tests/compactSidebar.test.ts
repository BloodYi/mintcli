import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { useCompactSidebar } from '@/modules/sidebar/hooks/useCompactSidebar';
import { useDeviceSettings } from '@/shared/hooks/useDeviceSettings';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('keeps session rows in the same layout as the drawer after rotating a phone', () => {
  const media = new Map<string, EventTarget & { matches: boolean }>();
  const resize = (width: number, height: number) => {
    vi.stubGlobal('innerWidth', width);
    vi.stubGlobal('innerHeight', height);
    for (const [query, result] of media) {
      result.matches = window.matchMedia(query).matches;
      result.dispatchEvent(new Event('change'));
    }
    window.dispatchEvent(new Event('resize'));
  };
  vi.stubGlobal('matchMedia', (query: string) => {
    const matches = query.split(',').some((option) => {
      const maxWidth = /max-width: (\d+)px/.exec(option);
      const maxHeight = /max-height: (\d+)px/.exec(option);
      return (maxWidth && innerWidth <= Number(maxWidth[1]))
        || (maxHeight && innerHeight <= Number(maxHeight[1]) && option.includes('pointer: coarse'));
    });
    const result = media.get(query) ?? Object.assign(new EventTarget(), { matches });
    result.matches = matches;
    media.set(query, result);
    return result;
  });
  resize(390, 844);
  const { result } = renderHook(() => [
    useDeviceSettings({ trackPWA: false }).isMobile,
    useCompactSidebar(),
  ]);
  expect(result.current).toEqual([true, true]);
  act(() => resize(844, 390));
  expect(result.current).toEqual([true, true]);
  act(() => resize(768, 1024));
  expect(result.current).toEqual([false, false]);
});
