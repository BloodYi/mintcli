import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import { i18n } from '@/modules/i18n';
import SettingsSidebar from '@/modules/settings/SettingsSidebar';
import AboutTab from '@/modules/settings/tabs/AboutTab';
import { SETTINGS_MAIN_TABS } from '@/shared/constants';

beforeEach(async () => { await i18n.changeLanguage('zh-CN'); });

it('has one Appearance entry, includes voice and can find old UI controls by name', () => {
  const change = vi.fn();
  render(<SettingsSidebar activeTab="appearance" onChange={change} />);
  const nav = within(screen.getByRole('navigation'));
  expect(nav.getAllByRole('button')).toHaveLength(11);
  expect(nav.queryByText('UI 调整')).toBeNull();
  expect(nav.getByRole('button', { name: '外观' }).getAttribute('aria-current')).toBe('page');
  expect(nav.getByRole('button', { name: '语音' })).toBeTruthy();
  expect(SETTINGS_MAIN_TABS.map((item) => item.id)).toContain('skills');
  expect(SETTINGS_MAIN_TABS.map((item) => item.id)).not.toContain('ui');
  const search = screen.getByRole('searchbox');
  for (const [query, page] of [['字体', 'text'], ['壁纸', 'theme'], ['滑入', 'motion'], ['手机', 'layout'], ['编辑器', 'preferences']]) {
    fireEvent.change(search, { target: { value: query } });
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(change).toHaveBeenLastCalledWith('appearance', page, query);
  }
  for (const [label, page] of [['字体颜色', 'text'], ['滑入速度', 'motion'], ['手机底部导航', 'layout'], ['代码编辑器字体大小', 'preferences']]) {
    fireEvent.change(search, { target: { value: label } });
    fireEvent.click(nav.getByRole('button', { name: label }));
    expect(change).toHaveBeenLastCalledWith('appearance', page, label);
  }
  fireEvent.change(search, { target: { value: 'no-such-setting' } });
  expect(screen.getByRole('status')).toBeTruthy();
  fireEvent.keyDown(search, { key: 'Escape' });
  expect(nav.getAllByRole('button')).toHaveLength(11);
});

it('introduces MintCLI as a CLI collection and links the license and notices separately', () => {
  const view = render(<AboutTab />);
  expect(screen.getByText('MintCLI')).toBeTruthy();
  expect(screen.getByText(/CLI 合集/)).toBeTruthy();
  expect(view.container.textContent).not.toMatch(/CloudCLI|原项目|Hosted|Pro Features/i);
  for (const tool of ['Codex', 'Claude Code', 'OpenCode', 'Antigravity', 'Cursor', '第三方 API']) {
    expect(screen.getByText(tool)).toBeTruthy();
  }
  expect(screen.getByRole('link', { name: '版权声明' }).getAttribute('href')).toMatch(/NOTICE$/);
  expect(screen.getByRole('link', { name: /AGPL/ }).getAttribute('href')).toMatch(/LICENSE$/);
});
