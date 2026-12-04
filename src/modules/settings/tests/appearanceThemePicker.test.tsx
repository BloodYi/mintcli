import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import AppearanceThemePicker from '@/modules/settings/AppearanceThemePicker';
import { ThemeProvider } from '@/shared/context/ThemeContext';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

describe('AppearanceThemePicker dual-mode skins', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('offers light, dark and auto for a dual-mode skin and applies the chosen one', () => {
    render(
      <ThemeProvider>
        <AppearanceThemePicker />
      </ThemeProvider>,
    );

    const mygoCard = screen.getByText('appearanceSettings.skins.mygo').closest('button')!.parentElement!;
    const choices = within(mygoCard).getAllByRole('button').slice(1);
    expect(choices.map((button) => button.textContent)).toEqual([
      'appearanceSettings.theme.light',
      'appearanceSettings.theme.dark',
      'appearanceSettings.theme.auto',
    ]);

    fireEvent.click(choices[1]);
    expect(document.documentElement.dataset.themeSkin).toBe('mygo');
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(localStorage.getItem('mintcli-skin-appearance')).toBe('dark');
    expect(choices[1].getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(choices[2]);
    expect(localStorage.getItem('mintcli-skin-appearance')).toBe('system');
    expect(choices[2].getAttribute('aria-pressed')).toBe('true');
    expect(choices[1].getAttribute('aria-pressed')).toBe('false');
  });
});
