import { expect, test } from 'vitest';

import { applyUiAppearanceToDocument, normalizeUiAppearance } from '@/shared/hooks/useUiAppearance';

test('legacy settings keep the wallpaper and reading modes preserve independent layout choices', () => {
  for (const raw of [null, {}, { readingMode: 'unknown' }]) {
    expect(normalizeUiAppearance(raw).readingMode).toBe('custom');
  }
  for (const readingMode of ['standard', 'minimal', 'custom']) {
    const settings = normalizeUiAppearance({ readingMode, fontScale: 'lg', density: 'compact' });
    applyUiAppearanceToDocument(settings);
    expect(document.documentElement.dataset.readingMode).toBe(readingMode);
    expect(document.documentElement.dataset.uiDensity).toBe('compact');
    expect(document.documentElement.dataset.uiFontScale).toBe('lg');
  }
  applyUiAppearanceToDocument(normalizeUiAppearance(null));
});
