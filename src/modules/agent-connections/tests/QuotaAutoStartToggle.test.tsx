import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { AgentConnections } from '@/modules/agent-connections/AgentConnections';
import { api } from '@/shared/api';
import type { AgentConnectionChoice } from '@/shared/types';

vi.mock('@/modules/agent-connections/AccountQuota', () => ({ AccountQuota: () => null }));

const accounts: AgentConnectionChoice[] = [
  { id: 'codex:c', accountId: 'c', provider: 'codex', kind: 'chatgpt', name: 'Alpha', authorized: true, quotaAutoStart: { enabled: false } },
  { id: 'antigravity:a', accountId: 'a', provider: 'antigravity', kind: 'antigravity', name: 'Google', authorized: true, quotaAutoStart: { enabled: true, lastResult: 'sent', lastAttemptAt: 1800000000000 } },
  { id: 'claude:h', accountId: 'h', provider: 'claude', kind: 'claude', name: 'Max', authorized: true, quotaAutoStart: { enabled: false } },
  { id: 'codex:api', accountId: 'api', provider: 'codex', kind: 'api', name: 'Third party', authorized: true },
];

async function openManager(connections = accounts) {
  vi.spyOn(api.agentConnections, 'list').mockImplementation(async () => Response.json({ activeId: 'codex:c', connections }));
  const request = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected request'));
  render(<AgentConnections provider="codex" disabled={false} onChoice={vi.fn()} onProviderChange={vi.fn()} />);
  await screen.findByRole('option', { name: /Alpha/ });
  fireEvent.click(screen.getByRole('button', { name: '管理账号' }));
  const dialog = within(await screen.findByRole('dialog', { name: '账号管理' }));
  const pick = (name: RegExp) => fireEvent.click(dialog.getByRole('button', { name }));
  const toggle = () => dialog.getByRole('switch', { name: '自动启动 5 小时倒计时' });
  return { dialog, request, pick, toggle };
}

it('persists each official account’s setting immediately without selecting a different chat account', async () => {
  const { dialog, request, pick, toggle } = await openManager();
  expect(toggle().getAttribute('aria-checked')).toBe('false');
  expect(dialog.getByText(/消耗少量 token，不写入聊天记录/)).toBeTruthy();
  request.mockResolvedValueOnce(Response.json({ enabled: true }));
  fireEvent.click(toggle());
  await waitFor(() => expect(toggle().getAttribute('aria-checked')).toBe('true'));
  expect(request).toHaveBeenCalledWith('/api/agent-connections/codex%3Ac/quota-auto-start', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ enabled: true }),
  }));

  pick(/Google/);
  expect(dialog.getByText(/上次发送成功/)).toBeTruthy();
  expect(dialog.getByText(/不同模型组/)).toBeTruthy();
  request.mockResolvedValueOnce(Response.json({ enabled: false }));
  fireEvent.click(toggle());
  await waitFor(() => expect(toggle().getAttribute('aria-checked')).toBe('false'));
  expect(request).toHaveBeenLastCalledWith('/api/agent-connections/antigravity%3Aa/quota-auto-start', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ enabled: false }),
  }));

  pick(/Max/);
  expect(toggle().getAttribute('aria-checked')).toBe('false');
  pick(/Third party/);
  expect(dialog.queryByRole('switch')).toBeNull();
  pick(/Alpha/);
  expect(toggle().getAttribute('aria-checked')).toBe('true');
  expect(request).toHaveBeenCalledTimes(2);
});

it('blocks repeat clicks during a save and displays a failure next to the unchanged switch', async () => {
  const { dialog, request, pick, toggle } = await openManager();
  pick(/Max/);
  request.mockResolvedValueOnce(Response.json({ error: '账号需要重新授权' }, { status: 400 }));
  fireEvent.click(toggle());
  expect(toggle().hasAttribute('disabled')).toBe(true);
  fireEvent.click(toggle());
  expect((await dialog.findByRole('alert')).textContent).toContain('账号需要重新授权');
  expect(toggle().getAttribute('aria-checked')).toBe('false');
  expect(toggle().hasAttribute('disabled')).toBe(false);
  expect(request).toHaveBeenCalledTimes(1);
  pick(/Alpha/);
  expect(dialog.queryByRole('alert')).toBeNull();
});

it('allows turning off auto-start after authorization expires', async () => {
  const { request, toggle } = await openManager([{ ...accounts[0], authExpired: true, quotaAutoStart: { enabled: true } }]);
  request.mockResolvedValueOnce(Response.json({ enabled: false }));
  fireEvent.click(toggle());
  await waitFor(() => expect(toggle().getAttribute('aria-checked')).toBe('false'));
  expect(toggle().hasAttribute('disabled')).toBe(true);
});

it('applies a delayed save to the original account if the manager opened another account meanwhile', async () => {
  const { request, pick, toggle } = await openManager();
  let resolveSave!: (response: Response) => void;
  request.mockImplementationOnce(() => new Promise<Response>(resolve => { resolveSave = resolve; }));
  fireEvent.click(toggle());
  pick(/Max/);
  resolveSave(Response.json({ enabled: true }));
  await waitFor(() => expect(toggle().hasAttribute('disabled')).toBe(false));
  expect(toggle().getAttribute('aria-checked')).toBe('false');
  pick(/Alpha/);
  expect(toggle().getAttribute('aria-checked')).toBe('true');
});
