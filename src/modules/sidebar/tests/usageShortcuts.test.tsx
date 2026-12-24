import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

import { UsageShortcuts } from '@/modules/sidebar/UsageShortcuts';
import { api } from '@/shared/api';

const json = (body: unknown) => new Response(JSON.stringify(body));

afterEach(() => {
  vi.restoreAllMocks();
});

test('quota groups matching windows, keeps zero, shows saved details and excludes unavailable accounts', async () => {
  const connections = ['a', 'b', 'c', 'd'].map(id => ({ id, authorized: true, kind: 'claude', name: id }));
  const quotas = vi.spyOn(api.agentConnections, 'quotas').mockResolvedValue(json({
    connections,
    quotas: {
      a: { connectionId: 'a', planType: 'Max', checkedAt: Date.now(), windows: [{ bucket: '5 小时', remainingPercent: 0 }] },
      b: { connectionId: 'b', planType: 'Max', checkedAt: Date.now(), windows: [{ bucket: '5 小时', remainingPercent: 80 }] },
      c: { connectionId: 'c', planType: 'Pro', checkedAt: Date.now(), windows: [{ bucket: '5 小时', remainingPercent: 80 }] },
      d: { connectionId: 'd', planType: 'Max', status: 'unavailable', reason: '官方限流', windows: [{ bucket: '5 小时', remainingPercent: null }] },
    },
    refreshing: false,
    progress: { done: 4, total: 4 },
    checkedAt: Date.now(),
  }));
  render(<UsageShortcuts />);
  expect(quotas).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '总额度' }));
  expect(await screen.findByText('剩余 0.8 / 2 份')).toBeTruthy();
  expect(screen.getByText('剩余 0.8 / 1 份')).toBeTruthy();
  expect(screen.getByText(/已读取 3 \/ 4/)).toBeTruthy();
  expect(screen.getByText(/各账号明细（4）/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '关闭' }));
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('quota renders saved snapshots immediately while background refresh is in progress', async () => {
  const connections = [
    { id: 'antigravity:one', authorized: true, kind: 'antigravity', name: 'One', subscriptionTier: 'PaidPro' },
    { id: 'antigravity:two', authorized: true, kind: 'antigravity', name: 'Two', subscriptionTier: 'PaidPro' },
  ];
  vi.spyOn(api.agentConnections, 'quotas')
    .mockResolvedValueOnce(json({
      connections,
      quotas: {
        'antigravity:one': {
          connectionId: 'antigravity:one',
          checkedAt: Date.now() - 120_000,
          windows: [{ model: 'Gemini Models', bucket: 'Weekly', remainingPercent: 90 }],
        },
      },
      refreshing: true,
      progress: { done: 1, total: 2 },
      checkedAt: Date.now(),
    }))
    .mockResolvedValueOnce(json({
      connections,
      quotas: {
        'antigravity:one': {
          connectionId: 'antigravity:one',
          checkedAt: Date.now(),
          windows: [{ model: 'Gemini Models', bucket: 'Weekly', remainingPercent: 90 }],
        },
        'antigravity:two': {
          connectionId: 'antigravity:two',
          checkedAt: Date.now(),
          windows: [{ model: 'Gemini Models', bucket: 'Weekly', remainingPercent: 60 }],
        },
      },
      refreshing: false,
      progress: { done: 2, total: 2 },
      checkedAt: Date.now(),
    }));

  render(<UsageShortcuts />);
  fireEvent.click(screen.getByRole('button', { name: '总额度' }));
  expect(await screen.findByText(/正在后台刷新最新额度（1 \/ 2）/)).toBeTruthy();
  expect(screen.getByText('剩余 0.9 / 1 份')).toBeTruthy();
  expect(await screen.findByText('剩余 1.5 / 2 份')).toBeTruthy();
});

test('codex, claude and gpt merge same-subscription accounts across models and raw plan names while splitting different tiers', async () => {
  const connections = [
    { id: 'codex:1', authorized: true, kind: 'chatgpt', name: 'Biz 1', subscriptionTier: 'Team Standard', model: 'gpt-5.4' },
    { id: 'codex:2', authorized: true, kind: 'chatgpt', name: 'Biz 2', subscriptionTier: 'Team Standard', model: '' },
    { id: 'codex:3', authorized: true, kind: 'chatgpt', name: 'Plus 1', subscriptionTier: 'Plus', model: 'gpt-5.4' },
    { id: 'claude:1', authorized: true, kind: 'claude', name: 'Claude A', subscriptionTier: 'Max 5x', model: 'claude-sonnet-5' },
    { id: 'claude:2', authorized: true, kind: 'claude', name: 'Claude B', subscriptionTier: 'Max 5x', model: '' },
    { id: 'claude:3', authorized: true, kind: 'claude', name: 'Claude C', subscriptionTier: 'Pro' },
    { id: 'gpt:1', authorized: true, kind: 'gpt', name: 'GPT 1', subscriptionTier: 'Plus' },
    { id: 'gpt:2', authorized: true, kind: 'gpt', name: 'GPT 2', subscriptionTier: 'Plus' },
  ];
  vi.spyOn(api.agentConnections, 'quotas').mockResolvedValue(json({
    connections,
    quotas: {
      'codex:1': {
        connectionId: 'codex:1',
        planType: 'team',
        checkedAt: Date.now(),
        windows: [
          { bucket: 'codex', minutes: 300, remainingPercent: 100 },
          { bucket: 'codex', minutes: 10080, remainingPercent: 80 },
        ],
      },
      'codex:2': {
        connectionId: 'codex:2',
        checkedAt: Date.now(),
        windows: [
          { bucket: 'Codex', minutes: 300, remainingPercent: 60 },
          { bucket: 'codex', minutes: 10080, remainingPercent: 40 },
        ],
      },
      'codex:3': {
        connectionId: 'codex:3',
        planType: 'plus',
        checkedAt: Date.now(),
        windows: [{ bucket: 'codex', minutes: 300, remainingPercent: 90 }],
      },
      'claude:1': {
        connectionId: 'claude:1',
        planType: 'Max',
        checkedAt: Date.now(),
        windows: [{ bucket: '5 小时', remainingPercent: 50 }],
      },
      'claude:2': {
        connectionId: 'claude:2',
        checkedAt: Date.now(),
        windows: [{ bucket: '5 小时', remainingPercent: 100 }],
      },
      'claude:3': {
        connectionId: 'claude:3',
        planType: 'claude_pro',
        checkedAt: Date.now(),
        windows: [{ bucket: '5 小时', remainingPercent: 75 }],
      },
      'gpt:1': {
        connectionId: 'gpt:1',
        planType: 'plus',
        checkedAt: Date.now(),
        windows: [{ bucket: 'gpt', minutes: 300, remainingPercent: 100 }],
      },
      'gpt:2': {
        connectionId: 'gpt:2',
        checkedAt: Date.now(),
        windows: [{ bucket: 'gpt', minutes: 300, remainingPercent: 50 }],
      },
    },
    refreshing: false,
    progress: { done: 8, total: 8 },
    checkedAt: Date.now(),
  }));

  render(<UsageShortcuts />);
  fireEvent.click(screen.getByRole('button', { name: '总额度' }));

  const codexTeam = await screen.findByRole('region', { name: 'Codex · Team Standard' });
  expect(within(codexTeam).getByText('2 个账号')).toBeTruthy();
  expect(within(codexTeam).getByText('剩余 1.6 / 2 份')).toBeTruthy();
  expect(within(codexTeam).getByText('剩余 1.2 / 2 份')).toBeTruthy();

  const codexPlus = screen.getByRole('region', { name: 'Codex · Plus' });
  expect(within(codexPlus).getByText('1 个账号')).toBeTruthy();
  expect(within(codexPlus).getByText('剩余 0.9 / 1 份')).toBeTruthy();

  const claudeMax5 = screen.getByRole('region', { name: 'Claude · Max 5x' });
  expect(within(claudeMax5).getByText('2 个账号')).toBeTruthy();
  expect(within(claudeMax5).getByText('剩余 1.5 / 2 份')).toBeTruthy();

  const claudePro = screen.getByRole('region', { name: 'Claude · Pro' });
  expect(within(claudePro).getByText('1 个账号')).toBeTruthy();
  expect(within(claudePro).getByText('剩余 0.75 / 1 份')).toBeTruthy();

  const gptPlus = screen.getByRole('region', { name: 'GPT · Plus' });
  expect(within(gptPlus).getByText('2 个账号')).toBeTruthy();
  expect(within(gptPlus).getByText('剩余 1.5 / 2 份')).toBeTruthy();
});

test('antigravity FreePro and non-Pro accounts are unlabeled and combined into a standalone 无订阅 group', async () => {
  const connections = [
    { id: 'antigravity:p1', authorized: true, kind: 'antigravity', name: 'Paid 1', subscriptionTier: 'PaidPro' },
    { id: 'antigravity:p2', authorized: true, kind: 'antigravity', name: 'Paid 2', subscriptionTier: 'PaidPro' },
    { id: 'antigravity:fp', authorized: true, kind: 'antigravity', name: '小易', subscriptionTier: 'FreePro' },
    { id: 'antigravity:starter', authorized: true, kind: 'antigravity', name: '入门账号', subscriptionTier: 'Antigravity Starter Quota' },
    { id: 'antigravity:none', authorized: true, kind: 'antigravity', name: '普通账号' },
  ];
  vi.spyOn(api.agentConnections, 'quotas').mockResolvedValue(json({
    connections,
    quotas: {
      'antigravity:p1': {
        connectionId: 'antigravity:p1',
        checkedAt: Date.now(),
        windows: [
          { model: 'Gemini Models', type: 'weekly', bucket: 'Weekly Limit Remaining', remainingPercent: 80 },
          { model: 'Claude and GPT models', type: 'weekly', bucket: 'Weekly Limit Remaining', remainingPercent: 100 },
        ],
      },
      'antigravity:p2': {
        connectionId: 'antigravity:p2',
        checkedAt: Date.now(),
        windows: [
          { model: 'Gemini Models', type: 'weekly', bucket: 'Weekly Limit Remaining', remainingPercent: 60 },
          { model: 'Claude and GPT models', type: 'weekly', bucket: 'Weekly Limit Remaining', remainingPercent: 50 },
        ],
      },
      'antigravity:fp': {
        connectionId: 'antigravity:fp',
        checkedAt: Date.now(),
        windows: [
          { model: 'Gemini Models', type: 'weekly', bucket: 'Weekly Limit Remaining', remainingPercent: 70 },
          { model: 'Gemini Models', type: 'five_hour', bucket: 'Five Hour Limit Remaining', remainingPercent: 90 },
        ],
      },
      'antigravity:starter': {
        connectionId: 'antigravity:starter',
        checkedAt: Date.now(),
        windows: [
          { model: 'Gemini Models', type: 'weekly', bucket: 'Weekly Limit Remaining', remainingPercent: 100 },
        ],
      },
      'antigravity:none': {
        connectionId: 'antigravity:none',
        checkedAt: Date.now(),
        windows: [
          { model: 'Gemini Models', type: 'weekly', bucket: 'Weekly Limit Remaining', remainingPercent: 40 },
        ],
      },
    },
    refreshing: false,
    progress: { done: 5, total: 5 },
    checkedAt: Date.now(),
  }));

  render(<UsageShortcuts />);
  fireEvent.click(screen.getByRole('button', { name: '总额度' }));

  const paidSection = await screen.findByRole('region', { name: 'Antigravity · PaidPro' });
  expect(within(paidSection).getByText('2 个账号')).toBeTruthy();
  expect(within(paidSection).getByText('剩余 1.4 / 2 份')).toBeTruthy();
  expect(within(paidSection).getByText('剩余 1.5 / 2 份')).toBeTruthy();

  const unsubSection = screen.getByRole('region', { name: '无订阅' });
  expect(within(unsubSection).getByText('Antigravity · 3 个账号')).toBeTruthy();
  expect(within(unsubSection).getByText('剩余 2.1 / 3 份')).toBeTruthy();
  expect(within(unsubSection).getByText('剩余 0.9 / 1 份')).toBeTruthy();

  // FreePro and Antigravity Starter Quota labels must not appear anywhere in the quota summary or details.
  expect(screen.queryByText(/FreePro/i)).toBeNull();
  expect(screen.queryByText(/Antigravity Starter Quota/i)).toBeNull();
});

test('collapsed navigation shows combined usage and identifies unpriced tokens', async () => {
  vi.spyOn(api.tokenMonitor, 'lifetime').mockResolvedValue(json({
    providers: [
      { provider: 'claude', sessions: 2, tokens: 1200, usd: 1.25, unpriced: 0 },
      { provider: 'codex', sessions: 1, tokens: 30, usd: 0, unpriced: 30 },
    ], supplement: [], scanning: false, checkedAt: Date.now(), missing: 0,
  }));
  render(<UsageShortcuts compact />);
  fireEvent.click(screen.getByRole('button', { name: '累计用量' }));
  expect(await screen.findByText('1,230')).toBeTruthy();
  expect(screen.getAllByText('$1.25')).toHaveLength(2);
  expect(screen.getByText(/30 Token 暂无可靠价格/)).toBeTruthy();
});

test('usage outside the sessions is listed, added to the total and refreshed after the first scan', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const providers = [{ provider: 'codex', sessions: 1, tokens: 1000, usd: 2, unpriced: 0 }];
    const usage = { providers, supplement: [] as unknown[], scanning: true, checkedAt: Date.now(), missing: 0 };
    const lifetime = vi.spyOn(api.tokenMonitor, 'lifetime')
      .mockResolvedValueOnce(json(usage))
      .mockResolvedValue(json({ ...usage, scanning: false, supplement: [
        { source: 'agy-unlisted', provider: 'antigravity', items: 3, tokens: 500, usd: 1.5, unpriced: 0 },
        { source: 'codex-subagent', provider: 'codex', items: 2, tokens: 34, usd: 0.25, unpriced: 0 },
      ] }));
    render(<UsageShortcuts />);
    fireEvent.click(screen.getByRole('button', { name: '累计用量' }));
    expect(await screen.findByText(/正在扫描子代理/)).toBeTruthy();
    await vi.advanceTimersByTimeAsync(3100);
    const extra = await screen.findByRole('region', { name: '会话之外的用量' });
    expect(within(extra).getByText('AGY 未列出的对话')).toBeTruthy();
    expect(within(extra).getByText('+$1.75')).toBeTruthy();
    expect(screen.getByText('1,534')).toBeTruthy();
    expect(screen.getByText('$3.75')).toBeTruthy();
    expect(screen.getByText(/因此是下限/)).toBeTruthy();
    expect(screen.queryByText(/正在扫描子代理/)).toBeNull();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(lifetime).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

test('managed Gemini Teams / Enterprise accounts show a dedicated organization card instead of unavailable', async () => {
  const connections = [
    { id: 'antigravity:p1', authorized: true, kind: 'antigravity', name: 'Personal', subscriptionTier: 'PaidPro' },
    { id: 'antigravity:team', authorized: true, kind: 'antigravity', name: 'cursor-user@example.com', subscriptionTier: 'Gemini Teams Premium' },
  ];
  vi.spyOn(api.agentConnections, 'quotas').mockResolvedValue(json({
    connections,
    quotas: {
      'antigravity:p1': {
        connectionId: 'antigravity:p1',
        status: 'available',
        checkedAt: Date.now(),
        windows: [{ model: 'Gemini Models', type: 'weekly', bucket: 'Weekly Limit Remaining', remainingPercent: 80 }],
      },
      'antigravity:team': {
        connectionId: 'antigravity:team',
        status: 'managed',
        quotaMode: 'managed',
        planType: 'Gemini Teams Premium',
        dashboardUrl: 'https://gemini.admin.google.com',
        checkedAt: Date.now(),
        windows: [
          { model: 'Gemini Models', type: 'managed', bucket: '企业/团队共享配额', note: '使用企业/团队配额，按量超额由管理员统一管理', remainingPercent: null },
        ],
      },
    },
    refreshing: false,
    progress: { done: 2, total: 2 },
    checkedAt: Date.now(),
  }));

  render(<UsageShortcuts />);
  fireEvent.click(screen.getByRole('button', { name: '总额度' }));

  expect(await screen.findByText(/已读取 2 \/ 2/)).toBeTruthy();
  const teamSection = screen.getByRole('region', { name: 'Antigravity · Gemini Teams Premium' });
  expect(within(teamSection).getByText(/组织托管 · 1 个账号/)).toBeTruthy();
  expect(within(teamSection).getByRole('link', { name: /Gemini 管理后台/ })).toBeTruthy();
  expect(screen.queryByText(/暂无额度数据，未计入合计/)).toBeNull();
});

test('total quota includes Cursor Premium and flags revoked Codex accounts separately instead of counting stale snapshots', async () => {
  const connections = [
    { id: 'cursor:default', authorized: true, kind: 'cursor', name: 'Cursor', subscriptionTier: 'Premium' },
    { id: 'codex:biz', authorized: true, authExpired: true, kind: 'chatgpt', name: 'Business', subscriptionTier: 'Team Standard' },
  ];
  vi.spyOn(api.agentConnections, 'quotas').mockResolvedValue(json({
    connections,
    quotas: {
      'cursor:default': {
        connectionId: 'cursor:default',
        status: 'available',
        planType: 'Premium',
        checkedAt: Date.now(),
        windows: [{ bucket: '周期额度', type: 'weekly', minutes: 10080, remainingPercent: 95 }],
      },
      'codex:biz': {
        connectionId: 'codex:biz',
        status: 'auth_expired',
        authExpired: true,
        reason: '授权已失效，请重新登录',
        checkedAt: Date.now(),
        windows: [{ bucket: 'codex', minutes: 300, remainingPercent: 64 }],
      },
    },
    refreshing: false,
    progress: { done: 2, total: 2 },
    checkedAt: Date.now(),
  }));

  render(<UsageShortcuts />);
  fireEvent.click(screen.getByRole('button', { name: '总额度' }));

  const cursorSection = await screen.findByRole('region', { name: 'Cursor · Premium' });
  expect(within(cursorSection).getByText('剩余 0.95 / 1 份')).toBeTruthy();
  expect(screen.queryByRole('region', { name: /Codex/ })).toBeNull();
  expect(screen.getByRole('alert').textContent).toContain('授权已失效，请重新登录：Business');
});
