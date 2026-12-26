import assert from 'node:assert/strict';

import { fireEvent, render, screen } from '@testing-library/react';
import { test, vi } from 'vitest';

import { ActionMenu, Dialog, DialogContent, DialogTitle } from '@/shared/ui';
import { useStopTurnOnEscape } from '@/modules/chat/hooks/useStopTurnOnEscape';

/**
 * Escape stops the running turn. It used to do so as well when it was pressed
 * to close a menu or a dialog, which cost the user the task.
 */

function Chat({ isEnabled = true, isDialogOpen = false, onStop, onDialogChange = () => undefined }: {
  isEnabled?: boolean;
  isDialogOpen?: boolean;
  onStop: () => void;
  onDialogChange?: (open: boolean) => void;
}) {
  useStopTurnOnEscape(isEnabled, onStop);
  return (
    <>
      <textarea aria-label="message" />
      <input aria-label="rename" />
      <ActionMenu label="More" items={[{ key: 'one', label: 'One', onSelect: () => undefined }]} />
      <Dialog open={isDialogOpen} onOpenChange={onDialogChange}>
        <DialogContent><DialogTitle>Nodes</DialogTitle></DialogContent>
      </Dialog>
    </>
  );
}

test('Escape stops the turn from anywhere in the chat', () => {
  const onStop = vi.fn();
  render(<Chat onStop={onStop} />);
  fireEvent.keyDown(screen.getByLabelText('message'), { key: 'Escape' });
  assert.equal(onStop.mock.calls.length, 1);
});

test('Escape closes an open menu and leaves the turn running; the next one stops it', () => {
  const onStop = vi.fn();
  render(<Chat onStop={onStop} />);
  fireEvent.click(screen.getByRole('button', { name: 'More' }));
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
  assert.equal(screen.queryByRole('menu'), null);
  assert.equal(onStop.mock.calls.length, 0);

  fireEvent.keyDown(document.body, { key: 'Escape' });
  assert.equal(onStop.mock.calls.length, 1);
});

test('Escape closes an open dialog and leaves the turn running', () => {
  const onStop = vi.fn();
  const onDialogChange = vi.fn();
  render(<Chat onStop={onStop} isDialogOpen onDialogChange={onDialogChange} />);
  fireEvent.keyDown(document.body, { key: 'Escape' });
  assert.deepEqual(onDialogChange.mock.calls, [[false]]);
  assert.equal(onStop.mock.calls.length, 0);
});

test('Escape in a single-line field only ends what is edited there', () => {
  const onStop = vi.fn();
  render(<Chat onStop={onStop} />);
  fireEvent.keyDown(screen.getByLabelText('rename'), { key: 'Escape' });
  assert.equal(onStop.mock.calls.length, 0);
});

test('nothing listens while there is no turn to stop or the chat is hidden', () => {
  const onStop = vi.fn();
  render(<Chat onStop={onStop} isEnabled={false} />);
  fireEvent.keyDown(document.body, { key: 'Escape' });
  assert.equal(onStop.mock.calls.length, 0);
});
