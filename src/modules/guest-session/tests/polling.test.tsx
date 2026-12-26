import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import GuestSessionView from '@/modules/guest-session';

const fetchMock = vi.fn();
const answer = (title: string) => Response.json({
  data: { title, provider: 'Test', messages: [], allowProposals: true, expiresAt: '2030-01-01' },
});

function SwitchLink() {
  const navigate = useNavigate();
  return <button onClick={() => navigate('/guest/next')}>switch</button>;
}

async function start() {
  await act(async () => {
    render(
      <MemoryRouter initialEntries={['/guest/first']}>
        <SwitchLink />
        <Routes>
          <Route path="/guest/:token" element={<GuestSessionView />} />
        </Routes>
      </MemoryRouter>,
    );
  });
}

const advance = async (ms: number) => {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', fetchMock.mockReset());
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('pauses in background, never overlaps reads and discards a late reply on resume', async () => {
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  let finish = (_value: Response) => {};
  fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(answer('current'));
  await start();
  await advance(10_000);
  expect(fetchMock).not.toHaveBeenCalled();
  const visibility = async (value: boolean) => {
    hidden.mockReturnValue(value);
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  };
  await visibility(false);
  await advance(10_000);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock.mock.calls[0][1].credentials).toBe('omit');
  await visibility(true);
  expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
  await visibility(false);
  await act(async () => { finish(answer('stale')); });
  expect(screen.getByText('current')).toBeTruthy();
  expect(screen.queryByText('stale')).toBeNull();
});

it.each([404, 410])('retries transient errors but stops after HTTP %i', async status => {
  fetchMock.mockResolvedValueOnce(Response.json({}, { status: 503 }))
    .mockResolvedValueOnce(answer('recovered'))
    .mockResolvedValueOnce(Response.json({ error: { message: 'gone' } }, { status }));
  await start();
  await advance(3000);
  expect(screen.getByText('recovered')).toBeTruthy();
  await advance(3000);
  expect(screen.getByText('gone')).toBeTruthy();
  expect(screen.queryByText('recovered')).toBeNull();
  document.dispatchEvent(new Event('visibilitychange'));
  await advance(60_000);
  expect(fetchMock).toHaveBeenCalledTimes(3);
});

it('resets the draft on link change and refreshes once after a successful proposal', async () => {
  fetchMock.mockResolvedValueOnce(answer('old')).mockResolvedValueOnce(answer('new'))
    .mockResolvedValueOnce(Response.json({}, { status: 201 })).mockResolvedValueOnce(answer('updated'));
  await start();
  fireEvent.change(screen.getAllByRole('textbox')[1], { target: { value: 'private' } });
  await act(async () => { fireEvent.click(screen.getByText('switch')); });
  expect(screen.queryByText('old')).toBeNull();
  expect((screen.getAllByRole('textbox')[1] as HTMLInputElement).value).toBe('');
  fireEvent.change(screen.getAllByRole('textbox')[1], { target: { value: 'new message' } });
  await act(async () => { fireEvent.click(screen.getByText('提交提议')); });
  expect(screen.getByText('updated')).toBeTruthy();
  expect(fetchMock.mock.calls[2][0]).toBe('/api/guest/next/propose');
  expect(fetchMock.mock.calls[2][1].credentials).toBe('omit');
  expect(fetchMock).toHaveBeenCalledTimes(4);
});
