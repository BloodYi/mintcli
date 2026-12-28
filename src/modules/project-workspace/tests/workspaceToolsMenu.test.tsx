import assert from 'node:assert/strict';

import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import { AnimatedThemeBackdrop, AnimatedThemesProvider } from '@/modules/animated-themes';
import { ThemeProvider } from '@/shared/context/ThemeContext';
import type { AppTab, Project } from '@/shared/types';
import { writeUserPreference } from '@/shared/userSettings';

/**
 * What is opened now and then lives behind one 工具 menu in the desktop header
 * instead of a row of icon buttons and one tab per plugin. The menu names each
 * entry, opens any enabled plugin, and its closed button still tells when the
 * host is under pressure.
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
  PluginIcon: () => null,
}));

vi.mock('@/modules/chatgpt-dots', () => ({
  DotAssistantDrawer: ({ isOpen }: { isOpen: boolean }) => (isOpen ? <div data-testid="dot" /> : null),
}));

vi.mock('@/shared/context/WebSocketContext', () => ({
  useWebSocket: () => ({ connectionStatus: 'connected' }),
}));

const host = vi.hoisted(() => ({ pressure: 'normal', includeProcesses: false }));
vi.mock('@/shared/hooks/useHostResources', () => ({
  useHostResources: ({ includeProcesses = false } = {}) => {
    host.includeProcesses ||= includeProcesses;
    return {
      snapshot: {
        hostname: 'host', platform: 'linux', pressure: host.pressure,
        warnings: host.pressure === 'normal' ? [] : ['内存使用偏高'],
        cpu: { usagePercent: 34, cores: 4, load1m: 1 },
        memory: { usedPercent: 25.4, usedMb: 1024, totalMb: 4096 },
        disk: null,
        topProcesses: [],
      },
      loading: false,
      refresh: async () => undefined,
      killProcess: async () => ({ ok: true }),
    };
  },
}));

vi.mock('@/shared/api', () => ({
  api: { projectConfig: { listPorts: async () => ({ ok: false }), getConfig: async () => ({ ok: false }) } },
}));

const { default: WorkspaceHeader } = await import('@/modules/project-workspace/WorkspaceHeader');

const project: Project = {
  projectId: 'project-1', path: '/repo', fullPath: '/repo', displayName: 'repo', isStarred: false, sessions: [],
};

const renderHeader = ({ activeTab = 'chat', isMobile = false }: { activeTab?: AppTab; isMobile?: boolean } = {}) => {
  const callbacks = { setActiveTab: vi.fn(), onOpenPlugins: vi.fn(), onOpenContentSearch: vi.fn() };
  render(
    <WorkspaceHeader
      {...callbacks}
      activeTab={activeTab}
      selectedProject={project}
      selectedSession={null}
      shouldShowTasksTab={false}
      shouldShowBrowserTab={false}
      isMobile={isMobile}
      onMenuClick={vi.fn()}
      onRenameSession={vi.fn(async () => true)}
    />,
  );
  return callbacks;
};

const openTools = () => {
  fireEvent.click(screen.getByRole('button', { name: /^工具菜单/ }));
  return screen.getByRole('menu');
};

beforeEach(() => {
  host.pressure = 'normal';
  host.includeProcesses = false;
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  Element.prototype.scrollIntoView = () => undefined;
});

test('the menu opens an enabled plugin and marks the one already open', () => {
  const props = renderHeader({ activeTab: 'plugin:github' });
  const menu = openTools();
  assert.ok(within(menu).getByRole('menuitem', { name: /GitHub Board.*当前打开/ }));
  assert.equal(within(menu).queryByText('Disabled Plugin'), null);
  fireEvent.click(within(menu).getByRole('menuitem', { name: 'Token Monitor' }));
  assert.deepEqual(props.setActiveTab.mock.calls, [['plugin:token-monitor']]);
});

test('Aris keeps one interaction button at the end of the toolbar across layout changes', () => {
  const workspace = (mobile: boolean) => (
    <ThemeProvider>
      <AnimatedThemesProvider>
        <AnimatedThemeBackdrop />
        <WorkspaceHeader activeTab="chat" setActiveTab={vi.fn()} selectedProject={project} selectedSession={null}
          shouldShowBrowserTab={false} shouldShowTasksTab={false} isMobile={mobile}
          onMenuClick={vi.fn()} onOpenMobileControls={vi.fn()} onRenameSession={vi.fn(async () => true)} />
      </AnimatedThemesProvider>
    </ThemeProvider>
  );
  const view = render(workspace(false));
  document.documentElement.dataset.reducedMotion = 'true';
  try {
    act(() => writeUserPreference('theme', 'aris', false));
    for (const mobile of [false, true]) {
      view.rerender(workspace(mobile));
      const buttons = within(screen.getByRole('banner')).getAllByRole('button');
      assert.equal(buttons[buttons.length - 2], screen.getByRole('button', { name: 'arisPlay' }));
      assert.equal(buttons[buttons.length - 1], screen.getByRole('button', { name: 'arisInteract' }));
      assert.equal(document.querySelector('body > .aris-actions'), null);
      assert.ok(document.querySelector('body > dialog.aris-dialog'));
    }
  } finally {
    act(() => writeUserPreference('theme', 'system', false));
    delete document.documentElement.dataset.reducedMotion;
  }
  assert.equal(document.querySelector('.aris-actions'), null);
});

test('the menu leads to the code search and to plugin management', () => {
  const props = renderHeader();
  fireEvent.click(within(openTools()).getByRole('menuitem', { name: /全文搜索代码/ }));
  fireEvent.click(within(openTools()).getByRole('menuitem', { name: '管理插件…' }));
  assert.equal(props.onOpenContentSearch.mock.calls.length, 1);
  assert.equal(props.onOpenPlugins.mock.calls.length, 1);
});

test('the menu shows the load of the host and opens its details, which close on Escape', () => {
  renderHeader();
  const menu = openTools();
  const entry = within(menu).getByRole('menuitem', { name: /主机资源/ });
  assert.ok(entry.textContent?.includes('CPU 34% · 内存 25%'));
  // The process list costs a scan of the machine, so only the open panel asks for it.
  assert.equal(host.includeProcesses, false);
  fireEvent.click(entry);
  assert.ok(screen.getByRole('dialog', { name: '宿主机资源监控' }));
  assert.equal(host.includeProcesses, true);
  fireEvent.keyDown(document.body, { key: 'Escape' });
  assert.equal(screen.queryByRole('dialog'), null);
});

test('ports and scripts open from the menu and close on a press elsewhere', () => {
  renderHeader();
  fireEvent.click(within(openTools()).getByRole('menuitem', { name: '端口与项目脚本' }));
  const panel = screen.getByRole('dialog', { name: '端口与项目脚本' });
  fireEvent.pointerDown(panel);
  assert.ok(screen.queryByRole('dialog', { name: '端口与项目脚本' }));
  fireEvent.pointerDown(document.body);
  assert.equal(screen.queryByRole('dialog', { name: '端口与项目脚本' }), null);
});

test('a host under pressure shows on the closed menu', () => {
  host.pressure = 'critical';
  renderHeader();
  assert.ok(screen.getByRole('button', { name: '工具菜单，主机资源紧张' }));
  assert.ok(within(openTools()).getByRole('menuitem', { name: /主机资源.*内存使用偏高/ }));
});

test('the phone header has no tools menu, but opens what its sheet and the sidebar ask for', async () => {
  renderHeader({ isMobile: true });
  assert.equal(screen.queryByRole('button', { name: /^工具菜单/ }), null);
  act(() => { window.dispatchEvent(new Event('mintcli:open-host-resources')); });
  assert.ok(screen.getByRole('dialog', { name: '宿主机资源监控' }));
  await act(async () => { window.dispatchEvent(new Event('mintcli:open-dot-assistant')); });
  assert.ok(await screen.findByTestId('dot'));
});
