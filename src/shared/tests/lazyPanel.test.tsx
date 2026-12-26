import { Suspense, useState } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

import '@/modules/i18n';
import { lazyPanel } from '@/shared/ui/lazyPanel';

const Report = ({ title, onClose }: { title: string; onClose?: () => void }) => (
  <section>{title}<button type="button" onClick={onClose}>Done</button></section>
);

/** A page with a part that is only downloaded when it is opened. */
function setup(load: () => Promise<{ default: typeof Report }>) {
  const Panel = lazyPanel(load);
  function Page() {
    const [isOpen, setIsOpen] = useState(false);
    return (
      <main>
        <button type="button" onClick={() => setIsOpen(true)}>Open</button>
        {isOpen && <Suspense fallback="Loading"><Panel title="Report" onClose={() => setIsOpen(false)} /></Suspense>}
      </main>
    );
  }
  render(<Page />);
}

const open = () => fireEvent.click(screen.getByText('Open'));

afterEach(() => vi.restoreAllMocks());

test('a part is downloaded once, when it is first opened', async () => {
  const load = vi.fn(async () => ({ default: Report }));
  setup(load);
  expect(load).not.toHaveBeenCalled();
  open();
  expect(await screen.findByText('Report')).toBeTruthy();
  fireEvent.click(screen.getByText('Done'));
  expect(screen.queryByText('Report')).toBeNull();
  open();
  expect(screen.getByText('Report')).toBeTruthy();
  expect(load).toHaveBeenCalledTimes(1);
});

test('a part that cannot be downloaded leaves the page in place and is tried again when it is opened again', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const load = vi.fn(async () => ({ default: Report }));
  load.mockRejectedValueOnce(new TypeError('Failed to fetch dynamically imported module'));
  setup(load);
  open();
  expect((await screen.findByRole('alert')).textContent).toContain('Network error');
  expect(screen.getByText('Open')).toBeTruthy();
  expect(load).toHaveBeenCalledTimes(1);

  fireEvent.click(screen.getByLabelText('Close'));
  expect(screen.queryByRole('alert')).toBeNull();
  open();
  expect(await screen.findByText('Report')).toBeTruthy();
  expect(load).toHaveBeenCalledTimes(2);
});

test('a part that stays mounted is tried again each time the user comes back to it, and once it is there it stays', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const Counter = ({ shown }: { shown: string | null }) => {
    const [count, setCount] = useState(0);
    return <button type="button" onClick={() => setCount(count + 1)}>{shown ?? 'hidden'}: {count}</button>;
  };
  const load = vi.fn(async () => ({ default: Counter }));
  load.mockRejectedValueOnce(new TypeError('offline')).mockRejectedValueOnce(new TypeError('still offline'));
  const Panel = lazyPanel(load, props => props.shown);
  const page = (shown: string | null) => <Suspense fallback="Loading"><Panel shown={shown} /></Suspense>;
  const view = render(page('tasks'));
  const show = (shown: string | null) => act(async () => { view.rerender(page(shown)); });

  await screen.findByRole('alert');
  await show(null);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(load).toHaveBeenCalledTimes(1);

  // The second download fails as well, and the user closes the notice.
  await show('tasks');
  fireEvent.click(await screen.findByLabelText('Close'));
  expect(load).toHaveBeenCalledTimes(2);
  await show('tasks');
  expect(load).toHaveBeenCalledTimes(2);

  // Opened for something else, without having been hidden.
  await show('notes');
  fireEvent.click(await screen.findByText('notes: 0'));
  expect(load).toHaveBeenCalledTimes(3);

  await show(null);
  await show('tasks');
  expect(screen.getByText('tasks: 1')).toBeTruthy();
  expect(load).toHaveBeenCalledTimes(3);
});

test('a part whose download fails after the user has left it says nothing', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  let fail: () => void = () => undefined;
  const load = vi.fn(() => new Promise<{ default: typeof Report }>((_resolve, reject) => { fail = () => reject(new TypeError('offline')); }));
  const Panel = lazyPanel(load, props => props.title);
  const page = (title: string) => <Suspense fallback="Loading"><Panel title={title} /></Suspense>;
  const view = render(page('Report'));
  await act(async () => { view.rerender(page('')); });
  await act(async () => { fail(); });
  expect(screen.queryByRole('alert')).toBeNull();
  expect(load).toHaveBeenCalledTimes(1);
  await act(async () => { view.rerender(page('Report')); });
  expect(load).toHaveBeenCalledTimes(2);
});
