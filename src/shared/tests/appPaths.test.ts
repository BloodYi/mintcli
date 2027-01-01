import { afterEach, expect, test, vi } from 'vitest';

import { getDesktopNotificationsBridge, isAppAssetPath } from '@/shared/utils';

afterEach(() => vi.unstubAllGlobals());

test('only the MintCLI attachment store is a global media source', () => {
  expect(isAppAssetPath('/home/test/.mintcli/assets/demo.png')).toBe(true);
  expect(isAppAssetPath('C:/Users/test/.mintcli/assets/clip.mp4')).toBe(true);
  expect(isAppAssetPath('/project/.other/assets/demo.png')).toBe(false);
  expect(isAppAssetPath('/project/.mintcli/assets-copy/demo.png')).toBe(false);
});

test('the notification bridge is optional and belongs to the MintCLI desktop host', () => {
  vi.stubGlobal('otherDesktopNotifications', { send: vi.fn() });
  expect(getDesktopNotificationsBridge()).toBeNull();
  const bridge = { send: vi.fn() };
  vi.stubGlobal('mintcliDesktopNotifications', bridge);
  expect(getDesktopNotificationsBridge()).toBe(bridge);
});
