import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

import TurnDiffsView from '@/modules/git-panel/turns/TurnDiffsView';

const { preview, requestDiff, subscribe } = vi.hoisted(() => ({
  preview: vi.fn(), requestDiff: vi.fn(), subscribe: vi.fn(),
}));
vi.mock('@/shared/context/WebSocketContext', () => ({ useWebSocket: () => ({ subscribe }) }));
vi.mock('@/modules/git-panel/GitDiffViewer', () => ({ default: () => null }));
vi.mock('@/shared/api', () => ({
  api: { git: {
    turnDiffs: async () => Response.json({ turns: [2, 1].map((turnIndex) => ({
      id: String(turnIndex), turnIndex, files: [{ path: 'a.ts', additions: 2, deletions: 1 }],
      totalAdditions: 2, totalDeletions: 1,
    })) }),
    turnDiff: requestDiff,
    turnRollbackSafety: preview,
  } },
}));

test('summary deduplicates paths and changing turns drops the previous preview', async () => {
  requestDiff.mockImplementation(async () => Response.json({ diffs: {} }));
  preview.mockImplementation(async () => Response.json({ safety: { safe: true, reasons: [] } }));
  render(<TurnDiffsView projectId="demo" sessionId="a" isMobile={false} wrapText />);
  await screen.findByText('已记录 2 轮 · 1 个文件');
  expect(screen.getByText('+4')).toBeTruthy();
  fireEvent.click(screen.getByText('安全回滚本轮'));
  await screen.findByText(/确认回滚 Turn #2/);
  const signal = requestDiff.mock.calls[0][3].signal;
  fireEvent.click(screen.getByText('Turn #1'));
  await waitFor(() => expect(signal.aborted).toBe(true));
  expect(screen.queryByText(/确认回滚 Turn/)).toBeNull();
  expect(requestDiff.mock.calls[1][1]).toBe('1');
});
