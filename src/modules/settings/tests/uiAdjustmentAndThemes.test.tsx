import { useState } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';

import { i18n } from '@/modules/i18n';
import { CODE_EDITOR_DEFAULTS, THEME_SKINS } from '@/shared/constants';
import { resetUserPreferences } from '@/shared/userSettings';
import { ThemeProvider } from '@/shared/context/ThemeContext';
import { UiPreferencesProvider } from '@/shared/context/UiPreferencesContext';
import { normalizeUiAppearance, readUiAppearance } from '@/shared/hooks/useUiAppearance';
import type { AppearancePage } from '@/shared/types';
import AppearanceSettingsTab from '@/modules/settings/tabs/AppearanceSettingsTab';

const noop = () => {};
function Appearance({ initial = 'theme' }: { initial?: AppearancePage }) {
  // The dialog owns the selected page, including keyboard changes.
  const [page, setPage] = useState(initial);
  return (
    <ThemeProvider>
      <UiPreferencesProvider>
        <AppearanceSettingsTab
          page={page} onPageChange={setPage} projectSortOrder="name" onProjectSortOrderChange={noop}
          codeEditorSettings={CODE_EDITOR_DEFAULTS} onCodeEditorWordWrapChange={noop}
          onCodeEditorShowMinimapChange={noop} onCodeEditorLineNumbersChange={noop} onCodeEditorFontSizeChange={noop}
        />
      </UiPreferencesProvider>
    </ThemeProvider>
  );
}

describe('Appearance settings', () => {
  beforeEach(async () => {
    localStorage.clear();
    resetUserPreferences();
    await i18n.changeLanguage('zh-CN');
  });

  it('excludes the 4 removed themes (零二·樱花, 初音未来, 蕾姆, B 站蓝) from THEME_SKINS', () => {
    const allIds = THEME_SKINS.map((theme) => theme.id);
    expect(allIds).not.toContain('doki-sakura');
    expect(allIds).not.toContain('doki-miku');
    expect(allIds).not.toContain('doki-rem');
    expect(allIds).not.toContain('bewly-blue');
  });

  it('starts transparent, remembers bubbles on remount and restores transparency on reset', () => {
    const toggle = () => screen.getByRole('switch', { name: '显示消息气泡' });
    const root = document.documentElement;
    const view = render(<Appearance />);
    expect(toggle().getAttribute('aria-checked')).toBe('false');
    expect(root.dataset.messageBubbles).toBe('false');
    fireEvent.click(toggle());
    expect(root.dataset.messageBubbles).toBe('true');
    view.unmount();
    render(<Appearance />);
    expect(toggle().getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByText('恢复默认显示'));
    expect(root.dataset.messageBubbles).toBe('false');
  });

  it('keeps the sidebar slider aligned with its label when resetting the layout', () => {
    render(<Appearance initial="layout" />);
    const slider = screen.getByRole('slider', { name: '左侧边栏宽度' }) as HTMLInputElement;
    fireEvent.change(slider, { target: { value: '365' } });
    expect(screen.getByText('左侧边栏宽度（365px）')).toBeTruthy();
    fireEvent.click(screen.getByText('恢复默认显示'));
    expect(slider.value).toBe('288');
    expect((Number(slider.value) - Number(slider.min)) % Number(slider.step)).toBe(0);
    expect(screen.getByText('左侧边栏宽度（288px）')).toBeTruthy();
  });

  it('applies layout and typography changes from a single appearance page', () => {
    render(<Appearance initial="layout" />);
    expect(screen.getAllByRole('tab')).toHaveLength(5);

    const wideButton = screen.getByRole('button', { name: '宽屏 (1152px)' });
    fireEvent.click(wideButton);
    expect(wideButton.getAttribute('aria-pressed')).toBe('true');
    expect(document.documentElement.style.getPropertyValue('--mint-chat-max-width')).toBe('72rem');

    fireEvent.click(screen.getByRole('tab', { name: '文字' }));
    const compactButton = screen.getByRole('button', { name: '紧凑' });
    fireEvent.click(compactButton);
    expect(document.documentElement.dataset.uiDensity).toBe('compact');
  });

  it('applies font size scaling and bold font weight to document root and restores defaults on reset', () => {
    const root = document.documentElement;
    const view = render(<Appearance initial="text" />);

    const xlButton = screen.getByRole('button', { name: '122%' });
    fireEvent.click(xlButton);
    expect(xlButton.getAttribute('aria-pressed')).toBe('true');
    expect(root.style.getPropertyValue('--mint-ui-font-size')).toBe('122%');
    expect(root.style.fontSize).toBe('122%');
    expect(root.dataset.uiFontScale).toBe('xl');

    const xxlButton = screen.getByRole('button', { name: '135%' });
    fireEvent.click(xxlButton);
    expect(root.style.fontSize).toBe('135%');
    expect(root.dataset.uiFontScale).toBe('2xl');

    const boldButton = screen.getByRole('button', { name: '加粗' });
    fireEvent.click(boldButton);
    expect(boldButton.getAttribute('aria-pressed')).toBe('true');
    expect(root.dataset.uiFontWeight).toBe('bold');
    expect(root.style.getPropertyValue('--mint-ui-font-weight')).toBe('700');

    view.unmount();
    render(<Appearance initial="text" />);
    expect(screen.getByRole('button', { name: '135%' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: '加粗' }).getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(screen.getByText('恢复默认显示'));
    expect(root.style.fontSize).toBe('100%');
    expect(root.dataset.uiFontScale).toBe('md');
    expect(root.dataset.uiFontWeight).toBe('normal');
    expect(root.style.getPropertyValue('--mint-ui-font-weight')).toBe('400');
  });
});

it('changes both light and dark colors, adjusts custom channels separately, and allows undo after reset', async () => {
  resetUserPreferences();
  await i18n.changeLanguage('zh-CN');
  const root = document.documentElement;
  const view = render(<Appearance initial="text" />);
  fireEvent.click(screen.getByRole('button', { name: '松绿' }));
  expect(root.dataset.textTone).toBe('green');
  expect(root.style.getPropertyValue('--mint-ink-light')).toBeTruthy();
  expect(root.style.getPropertyValue('--mint-ink-dark')).not.toBe(root.style.getPropertyValue('--mint-ink-light'));
  fireEvent.click(screen.getByRole('button', { name: '自定义' }));
  fireEvent.click(screen.getByRole('button', { name: '浅色' }));
  fireEvent.change(screen.getByRole('slider', { name: '色相' }), { target: { value: '304' } });
  fireEvent.click(screen.getByRole('button', { name: '深色' }));
  fireEvent.change(screen.getByRole('slider', { name: '色相' }), { target: { value: '175' } });
  expect(root.style.getPropertyValue('--mint-ink-light')).toMatch(/^304 /);
  expect(root.style.getPropertyValue('--mint-ink-dark')).toMatch(/^175 /);
  view.unmount();
  render(<Appearance initial="text" />);
  expect(screen.getByRole('button', { name: '自定义' }).getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(screen.getByText('恢复默认显示'));
  expect(root.dataset.textTone).toBeUndefined();
  expect(root.style.getPropertyValue('--mint-ink-dark')).toBe('');
  fireEvent.click(screen.getByText('撤销重置'));
  expect(readUiAppearance().customTextColor.light.hue).toBe(304);
  expect(root.dataset.textTone).toBe('custom');
});

it('navigates by keyboard and preserves speed under reduced motion', async () => {
  resetUserPreferences();
  await i18n.changeLanguage('zh-CN');
  render(<Appearance initial="text" />);
  fireEvent.keyDown(screen.getByRole('tab', { name: '文字' }), { key: 'ArrowRight' });
  expect(screen.getByRole('tab', { name: '动效' })).toBe(document.activeElement);
  const speed = within(screen.getByRole('group', { name: '滑入速度' }));
  fireEvent.click(screen.getByRole('button', { name: '明显' }));
  fireEvent.click(speed.getByRole('button', { name: '舒缓' }));
  const root = document.documentElement;
  expect(root.dataset.accentGradient).toBe('vivid');
  expect(root.dataset.slideMotion).toBe('slow');
  const toggle = screen.getByRole('switch', { name: '减少界面动画' });
  fireEvent.click(toggle);
  expect(root.dataset.reducedMotion).toBe('true');
  expect(speed.getByRole('button', { name: '快速' }).hasAttribute('disabled')).toBe(true);
  fireEvent.click(toggle);
  expect(speed.getByRole('button', { name: '舒缓' }).getAttribute('aria-pressed')).toBe('true');
  fireEvent.keyDown(document.activeElement!, { key: 'End' });
  expect(screen.getByRole('tab', { name: '习惯' })).toBe(document.activeElement);
  expect(screen.getByLabelText('代码编辑器字体大小')).toBeTruthy();
  fireEvent.keyDown(document.activeElement!, { key: 'Home' });
  expect(screen.getByRole('tab', { name: '主题' })).toBe(document.activeElement);
});

it('rejects invalid stored colors and motion settings without changing existing preferences', () => {
  const result = normalizeUiAppearance({
    fontWeight: 'bold', textTone: 'constructor', accentGradient: 'extra', slideMotion: -1,
    customTextColor: { light: { lightness: 99, hue: 'x', saturation: Infinity }, dark: { lightness: 0, hue: 500 } },
  });
  expect(result).toMatchObject({
    fontWeight: 'bold', textTone: 'theme', accentGradient: 'soft', slideMotion: 'normal',
    customTextColor: { light: { lightness: 24, hue: 216, saturation: 32 }, dark: { lightness: 82, hue: 360 } },
  });
});
