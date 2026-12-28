import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { AccountBalanceToggle } from '@/modules/agent-connections/AccountBalanceToggle';
import { OverageBalancesPanel } from '@/modules/agent-connections/OverageBalancesPanel';
import { api } from '@/shared/api';

vi.mock('@/shared/api', () => ({
  api: {
    agentConnections: {
      overageBalances: vi.fn(),
      setOverage: vi.fn(),
    },
  },
  readApiJson: async (response: Response) => response.json(),
}));

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(cleanup);

it('AccountBalanceToggle displays balance summary and toggles ON/OFF cleanly', async () => {
  const initial = {
    connectionId: 'antigravity:u1',
    provider: 'antigravity' as const,
    supported: true,
    enabled: false,
    nativeEnabled: false,
    guardEnabled: false,
    canToggle: true,
    canToggleNative: true,
    controlMode: 'native_local' as const,
    balanceLabel: '未开启 · 剩余 500 积分',
    dashboardUrl: 'https://antigravity.google/g1-credits',
  };
  const updated = { ...initial, enabled: true, nativeEnabled: true, guardEnabled: true, balanceLabel: '已开启 · 剩余 500 积分' };
  vi.mocked(api.agentConnections.setOverage).mockResolvedValue(
    Response.json({ ok: true, overageBalance: updated, nativeUpdated: true, message: '已开启 agy AI Credits 超额使用' }),
  );
  const onUpdated = vi.fn();

  render(<AccountBalanceToggle balance={initial} onUpdated={onUpdated} />);
  expect(screen.getByText('未开启 · 剩余 500 积分')).toBeTruthy();
  const toggle = screen.getByRole('switch', { name: '开启余额跑任务' });
  expect(toggle.getAttribute('aria-checked')).toBe('false');

  fireEvent.click(toggle);
  await screen.findByText('已开启 agy AI Credits 超额使用');
  expect(api.agentConnections.setOverage).toHaveBeenCalledWith('antigravity:u1', { enabled: true });
  expect(onUpdated).toHaveBeenCalledWith(updated);
  expect(screen.getByRole('switch', { name: '关闭余额跑任务' }).getAttribute('aria-checked')).toBe('true');
});

it('AccountBalanceToggle shows the remaining amount and when it expires', () => {
  const seconds = (date: Date) => date.getTime() / 1000;
  const year = new Date().getFullYear() + 1;
  const balance = {
    connectionId: 'codex:biz',
    provider: 'codex' as const,
    supported: true,
    enabled: true,
    nativeEnabled: true,
    guardEnabled: true,
    canToggle: true,
    canToggleNative: false,
    controlMode: 'local_guard' as const,
    balanceLabel: '剩余 2,197.5 Credits',
    balanceAmount: 2197.53756,
    currency: 'credits',
    expiring: [
      { granted: 1250, remaining: 947.53756, expiresAt: seconds(new Date(year, 0, 25, 4, 43)) },
      { granted: 1250, remaining: 1250, expiresAt: seconds(new Date(year, 0, 25, 4, 45)) },
    ],
  };
  const { rerender } = render(<AccountBalanceToggle balance={balance} />);
  expect(screen.getByText('2,197.5 Credits')).toBeTruthy();
  expect(screen.getByText(`${year}年1月25日到期`)).toBeTruthy();

  // Later grants and credits that do not expire: only the first part is named.
  rerender(<AccountBalanceToggle balance={{ ...balance, expiring: [balance.expiring[0]!, { ...balance.expiring[1]!, expiresAt: seconds(new Date(year, 2, 1)) }] }} />);
  expect(screen.getByText(`其中 947.5 于 ${year}年1月25日到期`)).toBeTruthy();

  rerender(<AccountBalanceToggle balance={{ ...balance, provider: 'claude', currency: 'USD', balanceAmount: 25, usedAmount: 12.5, limitAmount: 50, expiring: undefined }} />);
  expect(screen.getByText('$25.00')).toBeTruthy();
  expect(screen.getByText('已用 $12.50 / $50.00')).toBeTruthy();
});

it('OverageBalancesPanel renders all four CLI providers (agy, codex, claude, cursor) and toggles an account', async () => {
  vi.mocked(api.agentConnections.overageBalances).mockResolvedValue(Response.json({
    providers: ['antigravity', 'codex', 'claude', 'cursor'],
    checkedAt: Date.now(),
    accounts: [
      {
        id: 'codex:biz',
        accountId: 'biz',
        provider: 'codex',
        kind: 'chatgpt',
        name: 'Business',
        email: 'biz@example.com',
        subscriptionTier: 'Team',
        authorized: true,
        current: true,
        blocked: false,
        overageBalance: {
          connectionId: 'codex:biz',
          provider: 'codex',
          supported: true,
          enabled: true,
          nativeEnabled: true,
          guardEnabled: true,
          canToggle: true,
          canToggleNative: false,
          controlMode: 'local_guard',
          balanceLabel: 'Credits 可用（账号/团队池）',
          dashboardUrl: 'https://chatgpt.com/settings/usage',
        },
      },
      {
        id: 'cursor:default',
        accountId: 'default',
        provider: 'cursor',
        kind: 'cursor',
        name: 'Cursor',
        authorized: true,
        current: true,
        blocked: false,
        overageBalance: {
          connectionId: 'cursor:default',
          provider: 'cursor',
          supported: true,
          enabled: true,
          nativeEnabled: true,
          guardEnabled: true,
          canToggle: true,
          canToggleNative: true,
          controlMode: 'native_remote',
          balanceLabel: '已开启 · 无上限（已用 $0.00）',
          dashboardUrl: 'https://cursor.com/dashboard?tab=usage',
        },
      },
    ],
  }));
  vi.mocked(api.agentConnections.setOverage).mockResolvedValue(Response.json({
    ok: true,
    nativeUpdated: true,
    message: '已关闭 Cursor 官方按需消费',
    overageBalance: {
      connectionId: 'cursor:default',
      provider: 'cursor',
      supported: true,
      enabled: false,
      nativeEnabled: false,
      guardEnabled: false,
      canToggle: true,
      canToggleNative: true,
      controlMode: 'native_remote',
      balanceLabel: '已关闭',
      dashboardUrl: 'https://cursor.com/dashboard?tab=usage',
    },
  }));

  render(<OverageBalancesPanel />);
  await screen.findByText('Business');
  expect(screen.getByText('Antigravity (agy CLI)')).toBeTruthy();
  expect(screen.getByText('Codex CLI')).toBeTruthy();
  expect(screen.getByText('Claude Code CLI')).toBeTruthy();
  expect(screen.getByText('Cursor CLI')).toBeTruthy();
  expect(screen.getByText(/\/api\/agent\/overage-balances/)).toBeTruthy();

  fireEvent.click(screen.getByRole('switch', { name: 'Cursor 关闭余额跑任务' }));
  await screen.findByText('已关闭 Cursor 官方按需消费');
  expect(api.agentConnections.setOverage).toHaveBeenCalledWith('cursor:default', { enabled: false });
});
