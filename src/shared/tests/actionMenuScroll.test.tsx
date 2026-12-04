import assert from 'node:assert/strict';

import { fireEvent, render, screen } from '@testing-library/react';
import { test, vi } from 'vitest';

import { ActionMenu } from '@/shared/ui/ActionMenu';

/**
 * A portaled menu closes when the page scrolls (it is fixed and would drift
 * from its trigger), but scrolling its own list must keep it open: the
 * account switcher is taller than the viewport allows and vanished the moment
 * it was scrolled to reach the lower accounts.
 */

const items = Array.from({ length: 12 }, (_, index) => ({ key: `item-${index}`, label: `Account ${index}`, onSelect: vi.fn() }));

function openMenu() {
  render(<ActionMenu label="Accounts" ariaLabel="切换账号" items={items} portal />);
  fireEvent.click(screen.getByRole('button', { name: '切换账号' }));
  return screen.getByRole('menu');
}

test('scrolling inside a portaled menu keeps it open', () => {
  const menu = openMenu();
  fireEvent.scroll(menu);
  assert.ok(screen.queryByRole('menu'));
  assert.ok(menu.className.includes('overscroll-contain'));
});

test('scrolling the page still closes a portaled menu', () => {
  openMenu();
  fireEvent.scroll(window);
  assert.equal(screen.queryByRole('menu'), null);
});
