import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { ComposerMoreMenu } from '@/modules/chat/composer/ComposerMoreMenu';
import { ScheduleMessagePopover } from '@/modules/chat/composer/ScheduleMessagePopover';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
afterEach(cleanup);

it('keeps schedule choices open after closing More and consumes Escape', () => {
  render(<ComposerMoreMenu status="Fast"><ScheduleMessagePopover disabled={false} onSchedule={vi.fn()} /></ComposerMoreMenu>);
  const more = screen.getByRole('button', { name: 'composer.more' });
  expect(screen.getByRole('status').textContent).toBe('Fast');
  fireEvent.click(more);
  fireEvent.click(screen.getByRole('button', { name: 'schedule.trigger' }));
  expect(more.getAttribute('aria-expanded')).toBe('false');
  expect(screen.getByRole('menu')).toBeTruthy();
  expect(fireEvent.keyDown(window, { key: 'Escape' })).toBe(false);
  expect(screen.queryByRole('menu')).toBeNull();
  expect(document.activeElement).toBe(more);
});
