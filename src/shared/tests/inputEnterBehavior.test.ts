import assert from 'node:assert/strict';

import { describe, test } from 'vitest';

import {
  detectTouchMobileOrTablet,
  shouldSubmitOnEnterKey,
} from '@/shared/hooks/useDeviceSettings';

describe('detectTouchMobileOrTablet', () => {
  test('treats desktop browsers (including narrow windows and touchscreen laptops) as desktop', () => {
    assert.equal(
      detectTouchMobileOrTablet({
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
        platform: 'Win32',
        maxTouchPoints: 0,
        coarsePointer: false,
        noHover: false,
      }),
      false,
    );

    assert.equal(
      detectTouchMobileOrTablet({
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
        platform: 'MacIntel',
        maxTouchPoints: 0,
        coarsePointer: false,
        noHover: false,
      }),
      false,
    );

    // Windows touchscreen laptop with primary mouse/trackpad
    assert.equal(
      detectTouchMobileOrTablet({
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
        platform: 'Win32',
        maxTouchPoints: 10,
        coarsePointer: false,
        noHover: false,
      }),
      false,
    );
  });

  test('detects phones and tablets including iPadOS desktop UA and Android tablets', () => {
    // iPhone Safari
    assert.equal(
      detectTouchMobileOrTablet({
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
        platform: 'iPhone',
        maxTouchPoints: 5,
        coarsePointer: true,
        noHover: true,
      }),
      true,
    );

    // iPadOS 13+ reporting Macintosh / MacIntel desktop UA (even with trackpad attached)
    assert.equal(
      detectTouchMobileOrTablet({
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15',
        platform: 'MacIntel',
        maxTouchPoints: 5,
        coarsePointer: false,
        noHover: false,
      }),
      true,
    );

    // Android tablet in landscape mode
    assert.equal(
      detectTouchMobileOrTablet({
        userAgent: 'Mozilla/5.0 (Linux; Android 14; Xiaomi Pad 6) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
        platform: 'Linux armv8l',
        maxTouchPoints: 5,
        coarsePointer: true,
        noHover: true,
      }),
      true,
    );

    // Android Chrome "Desktop site" fallback via coarse pointer + no hover
    assert.equal(
      detectTouchMobileOrTablet({
        userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
        platform: 'Linux x86_64',
        maxTouchPoints: 5,
        coarsePointer: true,
        noHover: true,
      }),
      true,
    );

    // HarmonyOS tablet
    assert.equal(
      detectTouchMobileOrTablet({
        userAgent: 'Mozilla/5.0 (Phone; OpenHarmony 5.0) AppleWebKit/537.36 ArkWeb/4.1.6.1 Safari/537.36',
        platform: '',
        maxTouchPoints: 5,
        coarsePointer: true,
        noHover: true,
      }),
      true,
    );
  });
});

describe('shouldSubmitOnEnterKey', () => {
  const key = (overrides: Partial<{ key: string; shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }> = {}) => ({
    key: 'Enter',
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    ...overrides,
  });

  test('desktop submits on plain Enter and Ctrl/Cmd+Enter, inserts newline on Shift+Enter', () => {
    assert.equal(shouldSubmitOnEnterKey(key(), false), true);
    assert.equal(shouldSubmitOnEnterKey(key({ shiftKey: true }), false), false);
    assert.equal(shouldSubmitOnEnterKey(key({ ctrlKey: true }), false), true);
    assert.equal(shouldSubmitOnEnterKey(key({ metaKey: true }), false), true);
    assert.equal(shouldSubmitOnEnterKey(key({ ctrlKey: true, shiftKey: true }), false), false);
    assert.equal(shouldSubmitOnEnterKey(key({ key: 'a' }), false), false);
  });

  test('phone/tablet inserts newline on plain Enter and Shift+Enter, still submits on Ctrl/Cmd+Enter', () => {
    assert.equal(shouldSubmitOnEnterKey(key(), true), false);
    assert.equal(shouldSubmitOnEnterKey(key({ shiftKey: true }), true), false);
    assert.equal(shouldSubmitOnEnterKey(key({ ctrlKey: true }), true), true);
    assert.equal(shouldSubmitOnEnterKey(key({ metaKey: true }), true), true);
  });
});
