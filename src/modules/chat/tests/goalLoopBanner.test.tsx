import { act, render } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

import GoalLoopBanner from '@/modules/chat/composer/GoalLoopBanner';

const mock = vi.hoisted(() => ({ get: vi.fn(), subscribe: vi.fn() }));
vi.mock('@/shared/api', () => ({ api: { goals: { get: mock.get } } }));
vi.mock('@/shared/context/WebSocketContext', () => ({ useWebSocket: () => mock }));

test('a late initial response cannot restore a goal cleared over WebSocket', async () => {
  let resolve!: (value: Response) => void;
  mock.get.mockReturnValue(new Promise<Response>(done => { resolve = done; }));
  const view = render(<GoalLoopBanner sessionId="a" />);
  const notify = mock.subscribe.mock.calls[0][0];
  const goal = { sessionId: 'a', criteria: 'old goal', status: 'active' };
  act(() => notify({ kind: 'session_goal_updated', sessionId: 'a', goal }));
  expect(view.container.textContent).toContain('old goal');
  act(() => notify({ kind: 'session_goal_updated', sessionId: 'a', goal: null }));
  await act(async () => resolve(Response.json({ data: { goal } })));
  expect(view.container.textContent).toBe('');
});
