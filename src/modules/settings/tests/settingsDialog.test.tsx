import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import { i18n } from '@/modules/i18n';
import Settings from '@/modules/settings/Settings';
import { useSettingsMedia } from '@/modules/settings/hooks/useSettingsMedia';
import type { AppearancePage } from '@/shared/types';

const refresh = vi.hoisted(() => vi.fn());
vi.mock('@/modules/provider-auth', () => ({
  ProviderLoginModal: () => null,
  useProviderAuthStatus: () => ({ providerAuthStatus: {}, refreshProviderAuthStatuses: refresh }),
}));
vi.mock('@/modules/plugins', () => ({ PluginSettingsTab: () => null }));
vi.mock('@/modules/settings/hooks/useSettingsMedia', () => ({ useSettingsMedia: vi.fn() }));
vi.mock('@/modules/settings/tabs/agents-settings/AgentsSettingsTab', () => ({ default: () => null }));
vi.mock('@/modules/settings/tabs/AppearanceSettingsTab', () => ({
  default: ({ page }: { page: AppearancePage }) => <p>{page}</p>,
}));
vi.mock('@/shared/context/ThemeContext', () => ({ useTheme: () => ({ isDarkMode: false }) }));
vi.mock('@/shared/api', () => ({
  api: { settings: { notificationPreferences: async () => ({ ok: false }) } },
}));

beforeEach(async () => {
  refresh.mockClear();
  vi.mocked(useSettingsMedia).mockReturnValue(false);
  await i18n.changeLanguage('zh-CN');
});

it('slides a fresh scroll container for each category while keeping the filter and navigation mounted', async () => {
  render(<Settings isOpen onClose={vi.fn()} initialTab="about" />);
  const about = screen.getByRole('main', { name: '关于' });
  await within(about).findByText('MintCLI');
  about.scrollTop = 320;
  const search = screen.getByRole('searchbox');
  fireEvent.change(search, { target: { value: '字体颜色' } });
  fireEvent.keyDown(search, { key: 'Enter' });
  const appearance = screen.getByRole('main', { name: '外观' });
  await within(appearance).findByText('text');
  // Sliding the inner full-width panel creates a sideways scroll range in WebKit.
  expect(appearance.classList.contains('settings-pane-enter')).toBe(true);
  expect(appearance.querySelector('.settings-panel.settings-pane-enter')).toBeNull();
  expect(about.isConnected).toBe(false);
  expect(appearance.scrollTop).toBe(0);
  expect(screen.getByRole('searchbox')).toBe(search);
  expect(refresh).not.toHaveBeenCalled();
});

it('opens the phone list without fetching accounts, focuses Back in detail and returns to the selected item', () => {
  vi.mocked(useSettingsMedia).mockReturnValue(true);
  render(<Settings isOpen onClose={vi.fn()} />);
  expect(screen.queryByRole('main')).toBeNull();
  expect(refresh).not.toHaveBeenCalled();
  const agents = screen.getByRole('button', { name: '智能体' });
  fireEvent.click(agents);
  const back = screen.getByRole('button', { name: '返回设置列表' });
  expect(document.activeElement).toBe(back);
  expect(refresh).toHaveBeenCalledTimes(1);
  fireEvent.click(back);
  expect(document.activeElement).toBe(agents);
  expect(screen.queryByRole('main')).toBeNull();
});

it('opens the old UI shortcut directly on the layout page on a phone', async () => {
  vi.mocked(useSettingsMedia).mockReturnValue(true);
  render(<Settings isOpen onClose={vi.fn()} initialTab="ui" />);
  await within(screen.getByRole('main', { name: '外观' })).findByText('layout');
  expect(refresh).not.toHaveBeenCalled();
});
