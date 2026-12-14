import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';

import { THEME_SKINS } from '@/shared/constants';
import UiAdjustmentSettingsTab from '@/modules/settings/tabs/UiAdjustmentSettingsTab';

describe('Removed themes and UI adjustment settings', () => {
  beforeEach(() => {
    localStorage.clear();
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
});
