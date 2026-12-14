import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import PermissionRequestsBanner from './PermissionRequestsBanner';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/modules/chat/utils/chatStorage', () => ({ getClaudeSettings: () => ({ allowedTools: [] }) }));
afterEach(cleanup);

const edits = ['a', 'b', 'c'].map(requestId => ({
  requestId, sessionId: 's', toolName: 'Edit', input: { file_path: requestId + '.ts' },
}));

it('saves the future rule but acts on one pending edit only', () => {
  const decide = vi.fn();
  const grant = vi.fn(() => ({ success: true }));
  render(<PermissionRequestsBanner pendingPermissionRequests={edits} handlePermissionDecision={decide} handleGrantToolPermission={grant} />);
  fireEvent.click(screen.getAllByText('允许当前项并保存未来规则')[1]);
  expect(grant).toHaveBeenCalledWith({ entry: 'Edit', toolName: 'Edit' });
  expect(decide).toHaveBeenCalledWith('b', { allow: true, rememberEntry: 'Edit' });
  fireEvent.click(screen.getAllByText('Deny')[0]);
  expect(decide).toHaveBeenLastCalledWith('a', expect.objectContaining({ allow: false }));
});

it('confirms only the reviewed edits, excluding other sessions and later arrivals', () => {
  const decide = vi.fn();
  const grant = vi.fn();
  const banner = (items: typeof edits) => <PermissionRequestsBanner pendingPermissionRequests={items}
    handlePermissionDecision={decide} handleGrantToolPermission={grant} />;
  const view = render(banner(edits.slice(0, 1)));
  expect(screen.queryByText(/查看匹配/)).toBeNull();
  view.rerender(banner([...edits, { ...edits[0], sessionId: 'other', requestId: 'x' }]));
  fireEvent.click(screen.getByText('查看匹配的 3 项'));
  const list = screen.getByRole('list');
  for (const edit of edits) expect(list.textContent).toContain(edit.input.file_path);
  expect(decide).not.toHaveBeenCalled();
  view.rerender(banner([...edits, { ...edits[0], requestId: 'd' }]));
  fireEvent.click(screen.getByText('确认仅本次批准以上 3 项'));
  expect(decide).toHaveBeenCalledWith(['a', 'b', 'c'], { allow: true });
  expect(grant).not.toHaveBeenCalled();
});

it('blocks confirmation when a reviewed target changes under the same ID', () => {
  const decide = vi.fn();
  const banner = (items: typeof edits) => <PermissionRequestsBanner pendingPermissionRequests={items}
    handlePermissionDecision={decide} handleGrantToolPermission={vi.fn()} />;
  const view = render(banner(edits));
  fireEvent.click(screen.getByText('查看匹配的 3 项'));
  view.rerender(banner([edits[0], edits[1], { ...edits[2], input: { file_path: 'other.ts' } }]));
  fireEvent.click(screen.getByText('确认仅本次批准以上 3 项'));
  expect(decide).not.toHaveBeenCalled();
  expect(screen.getByText(/请求已变化/)).toBeTruthy();
});
