import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import AppearanceThemePicker from '@/modules/settings/AppearanceThemePicker';
import { THEME_SKINS } from '@/shared/constants';
import { ThemeProvider } from '@/shared/context/ThemeContext';
import { resetUserPreferences } from '@/shared/userSettings';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

describe('AppearanceThemePicker dual-mode skins', () => {
  beforeEach(() => {
    localStorage.clear();
    resetUserPreferences();
  });

  it('offers one global choice of mode and keeps it across all skins including the default', () => {
    render(<ThemeProvider><AppearanceThemePicker /></ThemeProvider>);
    const modes = within(screen.getByRole('group', { name: 'display.mode' })).getAllByRole('button');
    expect(modes.map((button) => button.textContent)).toEqual([
      'appearanceSettings.theme.auto', 'appearanceSettings.theme.light', 'appearanceSettings.theme.dark',
    ]);
    const skins = within(screen.getByRole('group', { name: 'display.skins' })).getAllByRole('button');
    expect(skins.length).toBe(THEME_SKINS.length + 1);
    expect(screen.getAllByText('appearanceSettings.theme.auto')).toHaveLength(1);
    fireEvent.click(modes[2]);
    for (const skin of THEME_SKINS) {
      const card = screen.getByText(`appearanceSettings.skins.${skin.label}`).closest('button')!;
      fireEvent.click(card);
      expect(document.documentElement.dataset.themeSkin).toBe(skin.id);
      expect(document.documentElement.classList.contains('dark')).toBe(true);
      expect(card.getAttribute('aria-pressed')).toBe('true');
      if (skin.id === 'oregairu') expect(card.querySelector('img')?.src).toContain('themes/oregairu-v2-dark');
      fireEvent.click(modes[1]);
      expect(document.documentElement.classList.contains('dark')).toBe(false);
      fireEvent.click(modes[2]);
    }
    fireEvent.click(skins[0]);
    expect(document.documentElement.dataset.themeSkin).toBeUndefined();
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    fireEvent.click(modes[0]);
    expect(localStorage.getItem('mintcli-skin-appearance')).toBe('system');
    expect(modes[0].getAttribute('aria-pressed')).toBe('true');
  });
});
