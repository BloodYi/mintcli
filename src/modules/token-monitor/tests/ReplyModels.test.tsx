import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ReplyModelDetails, ReplyModelProvider } from '@/modules/token-monitor/ReplyModels';
import { api } from '@/shared/api';
vi.mock('@/shared/api', () => ({ api: { tokenMonitor: { replyModels: vi.fn() } }, readApiJson: async (r: Response) => r.json() }));
afterEach(() => { cleanup(); vi.resetAllMocks(); vi.useRealTimers(); });
const row = (id: string, reported: string | null, timestamp = '2026-01-01T00:00:00Z') => ({ messageIds: [id], timestamp, requestedModel: 'requested-' + id, reportedModel: reported });
const details = (id: string, sessionId = 'session') => <ReplyModelDetails sessionId={sessionId} messageId={id} timestamp="2026-01-01T00:00:00Z" provider="codex" />;
it('shows both names for each reply with one poll and supports collapse/expand', async () => {
  vi.mocked(api.tokenMonitor.replyModels).mockResolvedValue(Response.json({ sessionId: 'session', status: 'ok', models: [row('one', 'real-one'), row('two', null)] }));
  const { container } = render(<ReplyModelProvider sessionId="session">{details('one')}{details('two')}</ReplyModelProvider>);
  await screen.findByText('real-one');
  expect(screen.getByText('requested-one')).toBeTruthy();
  // The collapsed line shows the substitution when the returned model differs…
  expect(screen.getByText('requested-one → real-one')).toBeTruthy();
  // …and just the requested name (also listed in the details) when nothing was reported.
  expect(screen.getAllByText('requested-two')).toHaveLength(2);
  expect(screen.getByText('未报告')).toBeTruthy();
  expect(api.tokenMonitor.replyModels).toHaveBeenCalledTimes(1);
  const disclosure = container.querySelector('details')!;
  expect(disclosure.open).toBe(false);
  disclosure.open = true; fireEvent(disclosure, new Event('toggle'));
  expect(disclosure.open).toBe(true);
  disclosure.open = false; fireEvent(disclosure, new Event('toggle'));
  expect(disclosure.open).toBe(false);
});
it('does not guess across colliding timestamps or use another session index', async () => {
  vi.mocked(api.tokenMonitor.replyModels).mockResolvedValue(Response.json({ sessionId: 'session', status: 'ok', models: [row('one', 'real-one'), row('two', 'real-two')] }));
  const view = render(<ReplyModelProvider sessionId="session">{details('unknown')}</ReplyModelProvider>);
  await screen.findByText('未报告');
  expect(screen.queryByText('real-one')).toBeNull(); expect(screen.queryByText('real-two')).toBeNull();
  let finish!: (value: Response) => void;
  vi.mocked(api.tokenMonitor.replyModels).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  view.rerender(<ReplyModelProvider sessionId="other">{details('one', 'other')}</ReplyModelProvider>);
  await screen.findByText('读取中…');
  await act(async () => { finish(Response.json({ sessionId: 'session', status: 'ok', models: [row('one', 'wrong-session')] })); });
  expect(screen.queryByText('wrong-session')).toBeNull();
});
it('refreshes captured names and aborts polling on unmount', async () => {
  vi.useFakeTimers();
  vi.mocked(api.tokenMonitor.replyModels).mockImplementation(async () => Response.json({ sessionId: 'session', status: 'ok', models: [row('one', null)] }));
  const view = render(<ReplyModelProvider sessionId="session" responding>{details('one')}</ReplyModelProvider>);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  const disclosure = view.container.querySelector('details')!; disclosure.open = false;
  vi.mocked(api.tokenMonitor.replyModels).mockImplementation(async () => Response.json({ sessionId: 'session', status: 'ok', models: [row('one', 'new-captured-model')] }));
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(screen.getByText('new-captured-model')).toBeTruthy();
  expect(disclosure.open).toBe(false);
  view.unmount(); await act(async () => { await vi.advanceTimersByTimeAsync(9000); });
  expect(api.tokenMonitor.replyModels).toHaveBeenCalledTimes(2);
});
it('asks only for records after the ones it has, and keeps those', async () => {
  vi.useFakeTimers();
  vi.mocked(api.tokenMonitor.replyModels).mockImplementationOnce(async () => Response.json({ sessionId: 'session', status: 'ok', from: 0, tag: 'first', models: [row('one', 'real-one'), row('two', null)] }))
    .mockImplementationOnce(async () => Response.json({ sessionId: 'session', status: 'ok', from: 1, tag: 'second', models: [row('two', 'real-two'), row('three', 'real-three')] }))
    .mockImplementation(async () => Response.json({ sessionId: 'session', status: 'ok', from: 2, tag: 'second', models: [row('three', 'real-three')] }));
  render(<ReplyModelProvider sessionId="session" responding>{details('one')}{details('two')}{details('three')}</ReplyModelProvider>);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(vi.mocked(api.tokenMonitor.replyModels).mock.calls.map(call => call[1])).toEqual([undefined, 'first', 'second']);
  for (const name of ['real-one', 'real-two', 'real-three']) expect(screen.getByText(name)).toBeTruthy();
});
it('asks less often while nothing is responding or the page is hidden, and at once when it is shown again', async () => {
  vi.useFakeTimers();
  vi.mocked(api.tokenMonitor.replyModels).mockImplementation(async () => Response.json({ sessionId: 'session', status: 'ok', models: [] }));
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  const view = render(<ReplyModelProvider sessionId="session">{details('one')}</ReplyModelProvider>);
  const calls = async (afterMs: number) => {
    await act(async () => { await vi.advanceTimersByTimeAsync(afterMs); });
    return vi.mocked(api.tokenMonitor.replyModels).mock.calls.length;
  };
  expect(await calls(14_000)).toBe(1);
  expect(await calls(1_000)).toBe(2);
  // The end of a response brings its last records, so a change of state asks right away.
  view.rerender(<ReplyModelProvider sessionId="session" responding>{details('one')}</ReplyModelProvider>);
  expect(await calls(0)).toBe(3);
  hidden.mockReturnValue(true);
  expect(await calls(3_000)).toBe(4);
  expect(await calls(57_000)).toBe(4);
  hidden.mockReturnValue(false);
  document.dispatchEvent(new Event('visibilitychange'));
  expect(await calls(0)).toBe(5);
  hidden.mockRestore();
});
it('uses Claude row response fields when available without copying a chosen model into the real label', () => {
  render(<ReplyModelDetails sessionId={null} timestamp="" model="claude-reported" provider="claude" />);
  // The collapsed line plus the used and returned rows of the details.
  expect(screen.getAllByText('claude-reported')).toHaveLength(3);
});

it('uses an exact unique timestamp to distinguish reused native ids across turns', async () => {
  vi.mocked(api.tokenMonitor.replyModels).mockResolvedValue(Response.json({sessionId:'session',status:'ok',models:[row('same','old-real'),row('same','new-real','2026-01-01T00:01:00Z')]}));
  render(<ReplyModelProvider sessionId="session"><ReplyModelDetails sessionId="session" messageId="same" timestamp="2026-01-01T00:01:00Z" provider="codex" /></ReplyModelProvider>);
  await screen.findByText('new-real');
  expect(screen.queryByText('old-real')).toBeNull();
});
