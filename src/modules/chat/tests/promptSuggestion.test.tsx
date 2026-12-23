import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { ChatMessage } from '@/shared/types';

const suggestFollowup = vi.fn();

vi.mock('@/shared/api', () => ({
  api: { textGeneration: { suggestFollowup: (...args: unknown[]) => suggestFollowup(...args) } },
}));

const { usePromptSuggestion } = await import('@/modules/chat/hooks/usePromptSuggestion');

const message = (type: string, content: string): ChatMessage => ({ type, content, timestamp: '2026-12-22T00:00:00.000Z' });
const lastTurn = () => [message('user', 'run the tests'), message('assistant', 'All twelve tests pass now.')];
const answer = (suggestion: string) => ({ ok: true, json: async () => ({ suggestion }) });

type Props = { messages: ChatMessage[]; input?: string; isProcessing?: boolean; sessionId?: string };

const renderSuggestion = (initialProps: Props) => renderHook(
  ({ messages, input = '', isProcessing = false, sessionId = 's1' }: Props) =>
    usePromptSuggestion({ enabled: true, sessionId, provider: 'claude', isProcessing, input, messages }),
  { initialProps },
);

const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => {
  vi.useFakeTimers();
  suggestFollowup.mockReset();
});
afterEach(() => vi.useRealTimers());

test('a reply is asked about once, however often the transcript around it changes', async () => {
  let deliver: (value: unknown) => void = () => {};
  suggestFollowup.mockReturnValueOnce(new Promise((resolve) => { deliver = resolve; }));
  const { result, rerender } = renderSuggestion({ messages: lastTurn() });
  await wait(700);
  assert.equal(suggestFollowup.mock.calls.length, 1);

  // Older messages load in the background while the answer is on its way.
  rerender({ messages: [message('assistant', 'An older reply, long enough.'), ...lastTurn()] });
  await act(async () => { deliver(answer('Commit the change.')); });
  assert.equal(result.current.suggestion, 'Commit the change.');

  rerender({ messages: [message('user', 'An even older prompt'), message('assistant', 'And its reply, also long.'), ...lastTurn()] });
  await wait(2_000);
  assert.equal(result.current.suggestion, 'Commit the change.');
  assert.equal(suggestFollowup.mock.calls.length, 1);
});

test('a suggestion steps aside while the user writes and stays away once dismissed', async () => {
  suggestFollowup.mockResolvedValue(answer('Commit the change.'));
  const messages = lastTurn();
  const { result, rerender } = renderSuggestion({ messages });
  await wait(700);

  rerender({ messages, input: 'no, ' });
  assert.equal(result.current.suggestion, '');
  rerender({ messages, input: '' });
  assert.equal(result.current.suggestion, 'Commit the change.');

  act(() => result.current.dismiss());
  assert.equal(result.current.suggestion, '');
  await wait(2_000);
  assert.equal(result.current.suggestion, '');
  assert.equal(suggestFollowup.mock.calls.length, 1);
});

test('a suggestion that arrives late is not shown for another reply', async () => {
  let deliver: (value: unknown) => void = () => {};
  suggestFollowup.mockReturnValueOnce(new Promise((resolve) => { deliver = resolve; }));
  suggestFollowup.mockResolvedValueOnce(answer('Deploy it.'));
  const { result, rerender } = renderSuggestion({ messages: lastTurn() });
  await wait(700);

  const next = [...lastTurn(), message('user', 'commit it'), message('assistant', 'Committed as a1b2c3.')];
  rerender({ messages: next, isProcessing: true });
  await wait(2_000);
  assert.equal(suggestFollowup.mock.calls.length, 1, 'nothing is asked while a turn runs');
  rerender({ messages: next });
  await wait(700);
  assert.equal(result.current.suggestion, 'Deploy it.');

  await act(async () => { deliver(answer('Commit the change.')); });
  assert.equal(result.current.suggestion, 'Deploy it.');
});
