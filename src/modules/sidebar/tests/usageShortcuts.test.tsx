import { fireEvent, render, screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

import { UsageShortcuts } from '@/modules/sidebar/UsageShortcuts';
import { api } from '@/shared/api';

const json = (body: unknown) => new Response(JSON.stringify(body));

test('quota groups matching windows, keeps zero and excludes unavailable accounts', async () => {
  vi.spyOn(api.agentConnections, 'list').mockResolvedValue(json({
    connections: ['a', 'b', 'c', 'd'].map(id => ({ id, authorized: true, kind: 'claude', name: id })),
  }));
  const quota = vi.spyOn(api.agentConnections, 'quota').mockImplementation(async id => json({
    connectionId: id, planType: id === 'c' ? 'Pro' : 'Max',
    windows: [{ bucket: '5 小时', remainingPercent: id === 'a' ? 0 : id === 'd' ? null : 80 }],
  }));
  render(<UsageShortcuts />);
  expect(quota).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '总额度' }));
  expect(await screen.findByText('剩余 0.8 / 2 份')).toBeTruthy();
  expect(screen.getByText('剩余 0.8 / 1 份')).toBeTruthy();
  expect(screen.getByText(/已读取 3 \/ 4/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '关闭' }));
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('collapsed navigation shows combined usage and identifies unpriced tokens', async () => {
  vi.spyOn(api.tokenMonitor, 'lifetime').mockResolvedValue(json({
    providers: [
      { provider: 'claude', sessions: 2, tokens: 1200, usd: 1.25, unpriced: 0 },
      { provider: 'codex', sessions: 1, tokens: 30, usd: 0, unpriced: 30 },
    ], checkedAt: Date.now(), missing: 0,
  }));
  render(<UsageShortcuts compact />);
  fireEvent.click(screen.getByRole('button', { name: '累计用量' }));
  expect(await screen.findByText('1,230')).toBeTruthy();
  expect(screen.getAllByText('$1.25')).toHaveLength(2);
  expect(screen.getByText(/30 Token 暂无可靠价格/)).toBeTruthy();
});
