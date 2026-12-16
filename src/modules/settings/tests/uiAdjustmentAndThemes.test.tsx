import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';

import { THEME_SKINS } from '@/shared/constants';
import { resetUserPreferences } from '@/shared/userSettings';
import UiAdjustmentSettingsTab from '@/modules/settings/tabs/UiAdjustmentSettingsTab';

describe('Removed themes and UI adjustment settings', () => {
  beforeEach(() => {
    localStorage.clear();
    resetUserPreferences();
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
    const view = render(<UiAdjustmentSettingsTab />);
    expect(toggle().getAttribute('aria-checked')).toBe('false');
    expect(root.dataset.messageBubbles).toBe('false');
    fireEvent.click(toggle());
    expect(root.dataset.messageBubbles).toBe('true');
    view.unmount();
    render(<UiAdjustmentSettingsTab />);
    expect(toggle().getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByText('恢复默认 UI'));
    expect(root.dataset.messageBubbles).toBe('false');
  });

  it('keeps the sidebar slider aligned with its label when resetting the layout', () => {
    render(<UiAdjustmentSettingsTab />);
    const slider = screen.getByRole('slider', { name: '左侧边栏宽度' }) as HTMLInputElement;
    fireEvent.change(slider, { target: { value: '365' } });
    expect(screen.getByText('左侧边栏宽度（365px）')).toBeTruthy();
    fireEvent.click(screen.getByText('恢复默认 UI'));
    expect(slider.value).toBe('288');
    expect((Number(slider.value) - Number(slider.min)) % Number(slider.step)).toBe(0);
    expect(screen.getByText('左侧边栏宽度（288px）')).toBeTruthy();
  });

  it('renders UiAdjustmentSettingsTab and applies live UI adjustments', () => {
    render(<UiAdjustmentSettingsTab />);
    expect(screen.getByText('UI 布局与显示微调')).toBeTruthy();

    const wideButton = screen.getByRole('button', { name: '宽屏 (1152px)' });
    fireEvent.click(wideButton);
    expect(wideButton.getAttribute('aria-pressed')).toBe('true');
    expect(document.documentElement.style.getPropertyValue('--mint-chat-max-width')).toBe('72rem');

    const compactButton = screen.getByRole('button', { name: '紧凑' });
    fireEvent.click(compactButton);
    expect(document.documentElement.dataset.uiDensity).toBe('compact');
  });

  it('applies font size scaling and bold font weight to document root and restores defaults on reset', () => {
    const root = document.documentElement;
    const view = render(<UiAdjustmentSettingsTab />);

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
    render(<UiAdjustmentSettingsTab />);
    expect(screen.getByRole('button', { name: '135%' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: '加粗' }).getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(screen.getByText('恢复默认 UI'));
    expect(root.style.fontSize).toBe('100%');
    expect(root.dataset.uiFontScale).toBe('md');
    expect(root.dataset.uiFontWeight).toBe('normal');
    expect(root.style.getPropertyValue('--mint-ui-font-weight')).toBe('400');
  });
});
