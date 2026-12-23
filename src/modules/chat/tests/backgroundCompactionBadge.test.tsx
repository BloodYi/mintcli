import { act, render } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

import BackgroundCompactionBadge from '@/modules/chat/composer/BackgroundCompactionBadge';

const mock = vi.hoisted(() => ({ get: vi.fn(), subscribe: vi.fn() }));
vi.mock('@/shared/api', () => ({ api: { scheduledMessages: { getBackgroundCompaction: mock.get } } }));
vi.mock('@/shared/context/WebSocketContext', () => ({ useWebSocket: () => mock }));

const ready = { sessionId: 'a', tokenPercent: 75, messageCount: 3, summary: 'the plan', status: 'ready', updatedAt: '1' };

test('the badge follows what the server announces and disappears once the context was compacted', async () => {
  mock.get.mockResolvedValue(Response.json({ data: { compaction: null } }));
  mock.subscribe.mockReturnValue(() => undefined);
  const view = await act(async () => render(<BackgroundCompactionBadge sessionId="a" />));
  const notify = mock.subscribe.mock.calls[0][0];
  expect(view.container.textContent).toBe('');

  act(() => notify({ kind: 'background_compaction_updated', sessionId: 'b', compaction: { ...ready, sessionId: 'b' } }));
  expect(view.container.textContent).toBe('');
  act(() => notify({ kind: 'background_compaction_updated', sessionId: 'a', compaction: ready }));
  expect(view.container.textContent).toContain('75%');
  act(() => notify({ kind: 'background_compaction_updated', sessionId: 'a', compaction: null }));
  expect(view.container.textContent).toBe('');
  expect(mock.get).toHaveBeenCalledTimes(1);
});
