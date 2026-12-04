import assert from 'node:assert/strict';

import { fireEvent, render, screen, within } from '@testing-library/react';
import { test, vi } from 'vitest';

/**
 * Desktop plugins live behind one 插件 menu in the workspace header instead of
 * one tab each: the menu opens any enabled plugin, marks the open one, and
 * links to plugin management. Disabled plugins are not offered.
 */

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => (key === 'settings:mainTabs.plugins' ? '插件' : key) }),
}));

vi.mock('@/modules/plugins', () => ({
  usePlugins: () => ({
    plugins: [
      { name: 'token-monitor', displayName: 'Token Monitor', enabled: true },
      { name: 'github', displayName: 'GitHub Board', enabled: true },
      { name: 'off', displayName: 'Disabled Plugin', enabled: false },
    ],
  }),
}));

const { default: WorkspacePluginsMenu } = await import('@/modules/project-workspace/WorkspacePluginsMenu');

test('the plugins menu opens an enabled plugin tab and marks the one already open', () => {
  const setActiveTab = vi.fn();
  render(<WorkspacePluginsMenu activeTab="plugin:github" setActiveTab={setActiveTab} onOpenPlugins={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: '插件菜单' }));
  const menu = screen.getByRole('menu');
  assert.ok(within(menu).getByRole('menuitem', { name: /GitHub Board.*当前打开/ }));
  assert.equal(within(menu).queryByText('Disabled Plugin'), null);
  fireEvent.click(within(menu).getByRole('menuitem', { name: 'Token Monitor' }));
  assert.deepEqual(setActiveTab.mock.calls, [['plugin:token-monitor']]);
});

test('the plugins menu links to plugin management', () => {
  const onOpenPlugins = vi.fn();
  render(<WorkspacePluginsMenu activeTab="chat" setActiveTab={vi.fn()} onOpenPlugins={onOpenPlugins} />);
  fireEvent.click(screen.getByRole('button', { name: '插件菜单' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '管理插件…' }));
  assert.equal(onOpenPlugins.mock.calls.length, 1);
});
