import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import ProjectSidebarRegion from '@/modules/project-workspace/ProjectSidebarRegion';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/modules/project-workspace/context/ProjectsStateContext', () => ({
  useProjectSidebarState: () => ({ sidebarOpen: true, setSidebarOpen: vi.fn(), sidebarSharedProps: {} }),
}));
vi.mock('@/shared/context/UiPreferencesContext', () => ({
  useUiPreferences: () => ({ sidebarVisible: true }),
}));
vi.mock('@/modules/sidebar', () => ({
  // The sidebar owns the settings portal. An uncontrolled input detects even
  // a brief unmount, which would discard the visible category and its filter.
  Sidebar: () => <input aria-label="Settings filter" />,
}));

it('preserves the mounted settings host on rotation in both directions', () => {
  const view = render(<ProjectSidebarRegion isMobile />);
  const field = screen.getByRole('textbox') as HTMLInputElement;
  fireEvent.change(field, { target: { value: '字体颜色' } });
  expect(field.closest('[data-mobile-sidebar-drawer]')).toBeTruthy();
  view.rerender(<ProjectSidebarRegion isMobile={false} />);
  expect(screen.getByRole('textbox')).toBe(field);
  expect(field.closest('[data-mobile-sidebar-drawer]')).toBeNull();
  expect(screen.getByRole('separator')).toBeTruthy();
  view.rerender(<ProjectSidebarRegion isMobile />);
  expect(screen.getByRole('textbox')).toBe(field);
  expect(field.value).toBe('字体颜色');
  expect(screen.queryByRole('separator')).toBeNull();
});
