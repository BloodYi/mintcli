import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AccountQuota } from '@/modules/agent-connections/AccountQuota';
import { api } from '@/shared/api';
vi.mock('@/shared/api', () => ({ api: { agentConnections: { quota: vi.fn(), claudeResetStatus: vi.fn(), useClaudeReset: vi.fn() }, codexConnections: { consumeReset: vi.fn() } }, readApiJson: async (response: Response) => response.json() }));
vi.mock('@/modules/egress', () => ({ EgressButton: () => null }));
vi.mock('@/modules/token-monitor', () => ({ MonitorButton: () => null }));
const appearance = vi.hoisted(() => ({ quotaWidgetMode: 'auto' }));
vi.mock('@/shared/hooks/useUiAppearance', () => ({ useUiAppearance: () => ({ settings: appearance }) }));
beforeEach(() => { vi.clearAllMocks(); localStorage.clear(); appearance.quotaWidgetMode = 'auto'; });
afterEach(cleanup);

it('shows distinct visible reset times for the five-hour and weekly windows', async () => {
  vi.mocked(api.agentConnections.quota).mockResolvedValue(Response.json({ connectionId: 'codex:a', windows: [
    { bucket: 'codex', minutes: 300, remainingPercent: 75, resetsAt: Date.parse('2030-02-01T08:30:00Z') / 1000 },
    { bucket: 'codex', minutes: 10080, remainingPercent: 20, resetsAt: Date.parse('2030-02-06T18:00:00Z') / 1000 },
  ] }));
  render(<AccountQuota id="codex:a" />);
  const fiveHour = await screen.findByRole('region', { name: 'codex · 5 小时额度' });
  const weekly = screen.getByRole('region', { name: 'codex · 7 天额度' });
  expect(within(fiveHour).getByText('75%')).toBeTruthy();
  expect(within(weekly).getByText('20%')).toBeTruthy();
  expect(fiveHour.querySelector('time')?.getAttribute('datetime')).toBe('2030-02-01T08:30:00.000Z');
  expect(weekly.querySelector('time')?.getAttribute('datetime')).toBe('2030-02-06T18:00:00.000Z');
  expect(fiveHour.textContent).toContain('重置');
  expect(weekly.textContent).toContain('重置');
});

it('a slow response from the previous provider cannot replace the new account quota', async () => {
  let finish: (value: Response) => void = () => {};
  vi.mocked(api.agentConnections.quota).mockImplementation(async id => id === 'codex:a' ? new Promise(resolve => { finish = resolve; }) : Response.json({ connectionId: id, windows: [{ bucket: 'Gemini', remainingPercent: 98, resetsAt: Date.parse('2030-02-02T09:00:00Z') / 1000 }] }));
  const view = render(<AccountQuota id="codex:a" />);
  view.rerender(<AccountQuota id="antigravity:b" />);
  await screen.findByText('98%');
  await act(async () => { finish(Response.json({ connectionId: 'codex:a', windows: [{ bucket: 'Codex', remainingPercent: 5, resetsAt: Date.parse('2030-02-01T08:30:00Z') / 1000 }] })); });
  expect(screen.queryByText('5%')).toBeNull();
  expect(screen.getByRole('region', { name: 'Gemini额度' }).querySelector('time')?.getAttribute('datetime')).toBe('2030-02-02T09:00:00.000Z');
});

it('hides the previous account reset time immediately while the new account is loading', async () => {
  let finish: (value: Response) => void = () => {};
  vi.mocked(api.agentConnections.quota).mockImplementation(async id => id === 'codex:b' ? new Promise(resolve => { finish = resolve; }) : Response.json({ connectionId: id, windows: [
    { bucket: 'codex', minutes: 300, remainingPercent: 75, resetsAt: Date.parse('2030-02-01T08:30:00Z') / 1000 },
  ] }));
  const view = render(<AccountQuota id="codex:a" />);
  await screen.findByText('75%');
  view.rerender(<AccountQuota id="codex:b" />);
  expect(view.container.querySelector('time')).toBeNull();
  expect(screen.queryByText('75%')).toBeNull();
  await act(async () => { finish(Response.json({ connectionId: 'codex:b', windows: [
    { bucket: 'codex', minutes: 300, remainingPercent: 40, resetsAt: Date.parse('2030-02-03T12:00:00Z') / 1000 },
  ] })); });
  expect(screen.getByText('40%')).toBeTruthy();
  expect(view.container.querySelector('time')?.getAttribute('datetime')).toBe('2030-02-03T12:00:00.000Z');
});

it('groups native agy allowances and removes paid Argon when switching to a free account', async () => {
  vi.mocked(api.agentConnections.quota).mockImplementation(async id => Response.json({ connectionId: id, windows: [
    { model: 'Gemini Models', type: 'five_hour', bucket: 'Five Hour Limit Remaining', remainingPercent: 57, resetsAt: Date.parse('2030-02-01T08:30:00Z') / 1000 },
    { model: 'Gemini Models', type: 'weekly', bucket: 'Weekly Limit Remaining', remainingPercent: 93, resetsAt: Date.parse('2030-02-06T18:00:00Z') / 1000 },
    { model: 'Claude and GPT models', type: 'weekly', bucket: 'Weekly Limit Remaining', remainingPercent: 100, resetsAt: Date.parse('2030-02-07T12:00:00Z') / 1000 },
    ...(id === 'antigravity:paid' ? [{ model: 'Gemini 4 Argon', type: 'weekly', bucket: 'Gemini 4 Argon Weekly Limit', remainingPercent: 0, resetsAt: Date.parse('2030-02-08T12:00:00Z') / 1000 }] : []),
  ] }));
  const view = render(<AccountQuota id="antigravity:paid" />);
  await screen.findByText('Gemini 4 Argon');
  expect(screen.getByText('Gemini 模型')).toBeTruthy();
  expect(screen.getByText('Claude 与 GPT 模型')).toBeTruthy();
  const gemini = screen.getByText('Gemini 模型').parentElement!;
  expect(gemini.textContent!.indexOf('每周配额剩余')).toBeLessThan(gemini.textContent!.indexOf('5 小时配额剩余'));
  expect(within(gemini).getByRole('region', { name: '5 小时配额剩余额度' }).querySelector('time')?.getAttribute('datetime')).toBe('2030-02-01T08:30:00.000Z');
  expect(within(gemini).getByRole('region', { name: '每周配额剩余额度' }).querySelector('time')?.getAttribute('datetime')).toBe('2030-02-06T18:00:00.000Z');
  const claude = screen.getByText('Claude 与 GPT 模型').parentElement!;
  expect(claude.querySelector('time')?.getAttribute('datetime')).toBe('2030-02-07T12:00:00.000Z');
  expect(screen.getByText('Gemini 4 Argon').parentElement?.querySelector('time')?.getAttribute('datetime')).toBe('2030-02-08T12:00:00.000Z');
  expect(screen.getByText('0%')).toBeTruthy();
  view.rerender(<AccountQuota id="antigravity:free" />);
  expect(screen.queryByText('Gemini 4 Argon')).toBeNull();
  await screen.findByText('Gemini 模型');
  expect(screen.queryByText('Gemini 4 Argon')).toBeNull();
});

it('preserves collapse preferences and restores reset times when expanded', async () => {
  vi.mocked(api.agentConnections.quota).mockResolvedValue(Response.json({ connectionId: 'codex:a', windows: [
    { bucket: 'codex', minutes: 300, remainingPercent: 75, resetsAt: Date.parse('2030-02-01T08:30:00Z') / 1000 },
  ] }));
  const view = render(<AccountQuota id="codex:a" />);
  await screen.findByText('75%');
  fireEvent.click(screen.getByRole('button', { name: '收起账号额度' }));
  expect(view.container.querySelector('time')).toBeNull();
  expect(localStorage.getItem('account-quota-collapsed')).toBe('true');
  fireEvent.click(screen.getByRole('button', { name: '展开账号额度' }));
  expect(view.container.querySelector('time')?.getAttribute('datetime')).toBe('2030-02-01T08:30:00.000Z');
  expect(localStorage.getItem('account-quota-collapsed')).toBe('false');
});

it('floating desktop card shows compact windows and folds into a pill that keeps every percentage', async () => {
  appearance.quotaWidgetMode = 'expanded';
  vi.mocked(api.agentConnections.quota).mockImplementation(async id => Response.json({ connectionId: id, planType: 'Max', checkedAt: Date.parse('2030-02-01T03:47:27Z'), windows: [
    { bucket: '5 小时', remainingPercent: 37, resetsAt: Date.parse('2030-02-01T07:30:00Z') / 1000 },
    { bucket: '7 天 (all models)', remainingPercent: 61, resetsAt: Date.parse('2030-02-03T06:00:00Z') / 1000 },
    { bucket: '7 天 (Opus only)', remainingPercent: 12, resetsAt: Date.parse('2030-02-03T06:00:00Z') / 1000 },
  ] }));
  vi.mocked(api.agentConnections.claudeResetStatus).mockImplementation(async id => Response.json(claudeStatus(id)));
  const view = render(<AccountQuota id="claude:a" floating />);
  const card = await screen.findByRole('region', { name: '当前账号额度' });
  expect(within(card).getByText('Max')).toBeTruthy();
  const fiveHour = within(card).getByRole('region', { name: '5 小时额度' });
  expect(within(fiveHour).getByText('37%').className).toContain('text-amber-600');
  expect(fiveHour.querySelector('time')?.getAttribute('datetime')).toBe('2030-02-01T07:30:00.000Z');
  expect(fiveHour.textContent).toContain('重置');
  expect(within(card).getByRole('region', { name: '7 天 (Opus only)额度' })).toBeTruthy();
  // Utilities and the Claude reset live in the card footer, not a separate bar.
  expect(await within(screen.getByTestId('floating-quota-actions')).findByRole('button', { name: '使用重置卡（3）' })).toBeTruthy();
  fireEvent.click(within(card).getByRole('button', { name: '收起账号额度' }));
  expect(localStorage.getItem('account-quota-collapsed')).toBe('true');
  const pill = screen.getByRole('button', { name: '展开账号额度' });
  expect(pill.textContent).toContain('5h');
  expect(pill.textContent).toContain('37%');
  expect(pill.textContent).toContain('7d');
  expect(pill.textContent).toContain('61%');
  expect(pill.textContent).toContain('Opus');
  expect(pill.textContent).toContain('12%');
  expect(view.container.querySelector('time')).toBeNull();
  fireEvent.click(pill);
  expect(screen.getByRole('region', { name: '当前账号额度' })).toBeTruthy();
});

it('floating pill summarizes each agy group by its tightest window', async () => {
  appearance.quotaWidgetMode = 'expanded';
  localStorage.setItem('account-quota-collapsed', 'true');
  vi.mocked(api.agentConnections.quota).mockImplementation(async id => Response.json({ connectionId: id, windows: [
    { model: 'Gemini Models', type: 'five_hour', bucket: 'Five Hour Limit Remaining', remainingPercent: 57, resetsAt: null },
    { model: 'Gemini Models', type: 'weekly', bucket: 'Weekly Limit Remaining', remainingPercent: 93, resetsAt: null },
    { model: 'Claude and GPT models', type: 'weekly', bucket: 'Weekly Limit Remaining', remainingPercent: 100, resetsAt: null },
  ] }));
  render(<AccountQuota id="antigravity:a" floating />);
  const pill = screen.getByRole('button', { name: '展开账号额度' });
  await within(pill).findByText('57%');
  expect(pill.textContent).toContain('Gemini');
  expect(pill.textContent).toContain('Claude/GPT');
  expect(within(pill).getByText('100%')).toBeTruthy();
  expect(within(pill).queryByText('93%')).toBeNull();
});

const claudeGrant =(id: string, left: number, extra: Record<string, unknown> = {}) => ({ id, label: 'Free limit reset', resetsLeft: left, resetsTotal: left, endsAt: '2030-02-16T04:59:00Z', clears: ['five_hour', 'seven_day'], paused: false, usableNow: true, useRequiresLimit: false, type: 'full', unavailableReason: null, ...extra });
const claudeStatus = (accountId: string, extra: Record<string, unknown> = {}) => ({ accountId, eligible: true, ineligibleReason: null, atLimit: false, grants: [claudeGrant('free_reset_nov', 2), claudeGrant('free_reset_oct', 1)], nextGrantId: 'free_reset_nov', availableCount: 3, cooldownUntil: null, weeklyResetsAt: null, ...extra });

it('uses a Claude reset card in place, only after confirmation, with the official next grant', async () => {
  vi.mocked(api.agentConnections.quota).mockImplementation(async id => Response.json({ connectionId: id, windows: [] }));
  vi.mocked(api.agentConnections.claudeResetStatus).mockImplementation(async id => Response.json(claudeStatus(id)));
  vi.mocked(api.agentConnections.useClaudeReset).mockResolvedValue(Response.json({ accountId: 'fixture', result: 'reset', reason: null, resetsLeft: 1, cleared: ['five_hour', 'seven_day'] }));
  render(<AccountQuota id="claude:fixture" />);
  expect(screen.queryByRole('link', { name: '使用重置卡 ↗' })).toBeNull();
  fireEvent.click(await screen.findByRole('button', { name: '使用重置卡（3）' }));
  const dialog = await screen.findByRole('dialog');
  expect(within(dialog).getAllByText('Free limit reset')).toHaveLength(2);
  expect(within(dialog).getByText('将使用')).toBeTruthy();
  expect(api.agentConnections.useClaudeReset).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole('button', { name: '确认使用一张' }));
  await screen.findByText(/重置成功，正在刷新额度。已恢复：5 小时、7 天。/);
  expect(api.agentConnections.useClaudeReset).toHaveBeenCalledWith('fixture', 'free_reset_nov', expect.stringMatching(/^[A-Za-z0-9_-]{1,64}$/));
  expect(api.agentConnections.quota).toHaveBeenLastCalledWith('claude:fixture', true);
});

it('reuses the Claude reset request id after an unconfirmed result so a retry cannot consume twice', async () => {
  vi.mocked(api.agentConnections.quota).mockImplementation(async id => Response.json({ connectionId: id, windows: [] }));
  vi.mocked(api.agentConnections.claudeResetStatus).mockImplementation(async id => Response.json(claudeStatus(id)));
  vi.mocked(api.agentConnections.useClaudeReset)
    .mockRejectedValueOnce(new Error('network'))
    .mockResolvedValueOnce(Response.json({ accountId: 'fixture', result: 'already_used', reason: null, resetsLeft: 1, cleared: [] }));
  render(<AccountQuota id="claude:fixture" />);
  fireEvent.click(await screen.findByRole('button', { name: '使用重置卡（3）' }));
  fireEvent.click(await screen.findByRole('button', { name: '确认使用一张' }));
  await screen.findByText(/暂未确认结果/);
  fireEvent.click(screen.getByRole('button', { name: '确认使用一张' }));
  await screen.findByText('这次重置已处理，请刷新额度查看。');
  const [first, second] = vi.mocked(api.agentConnections.useClaudeReset).mock.calls;
  expect(second[2]).toBe(first[2]);
});

it('explains why a Claude reset card cannot be used and keeps confirmation disabled', async () => {
  vi.mocked(api.agentConnections.quota).mockImplementation(async id => Response.json({ connectionId: id, windows: [] }));
  vi.mocked(api.agentConnections.claudeResetStatus).mockImplementation(async id => Response.json(claudeStatus(id, { grants: [claudeGrant('g', 1, { usableNow: false, useRequiresLimit: true, unavailableReason: 'needs_limit' })], nextGrantId: 'g', availableCount: 1 })));
  render(<AccountQuota id="claude:fixture" />);
  fireEvent.click(await screen.findByRole('button', { name: '使用重置卡（1）' }));
  expect((await screen.findByRole('alert')).textContent).toContain('未达到上限');
  expect((screen.getByRole('button', { name: '确认使用一张' }) as HTMLButtonElement).disabled).toBe(true);
  expect(api.agentConnections.useClaudeReset).not.toHaveBeenCalled();
});

it('does not offer the Claude reset control to other providers', async () => {
  vi.mocked(api.agentConnections.quota).mockImplementation(async id => Response.json({ connectionId: id, windows: [] }));
  render(<AccountQuota id="antigravity:fixture" />);
  await screen.findByRole('button', { name: '刷新额度' });
  expect(screen.queryByRole('button', { name: /使用重置卡/ })).toBeNull();
  expect(api.agentConnections.claudeResetStatus).not.toHaveBeenCalled();
});


it('unified quota bar exposes the official Codex reset and redeems only after confirmation',async()=>{
  vi.mocked(api.agentConnections.quota).mockResolvedValue(Response.json({connectionId:'codex:fixture',windows:[],resetCredits:{availableCount:1,credits:null}}));
  vi.mocked(api.codexConnections.consumeReset).mockResolvedValue(Response.json({connectionId:'fixture',resetOutcome:'nothingToReset'}));
  render(<AccountQuota id="codex:fixture"/>);
  fireEvent.click(await screen.findByRole('button',{name:'使用重置卡（1）'}));
  expect(api.codexConnections.consumeReset).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:'确认使用一张'}));
  await screen.findByText('当前额度无需重置，卡未消耗。');
  expect(api.codexConnections.consumeReset).toHaveBeenCalledWith('fixture',expect.any(String),undefined);
});

it('API quota does not offer an official account reset',async()=>{
  vi.mocked(api.agentConnections.quota).mockResolvedValue(Response.json({connectionId:'api:fixture',windows:[]}));
  render(<AccountQuota id="api:fixture"/>);
  expect(screen.queryByRole('button',{name:/使用重置卡/})).toBeNull();
});

it('separates embedded mobile Codex reset controls into their own wrapping row without crowding the header', async () => {
  vi.mocked(api.agentConnections.quota).mockResolvedValue(Response.json({
    connectionId: 'codex:team-acct',
    planType: 'team',
    checkedAt: Date.parse('2030-02-01T01:11:58Z'),
    resetCredits: { availableCount: 3, credits: [{ id: 'c1', title: 'Reset' }] },
    windows: [
      { bucket: 'codex', minutes: 300, remainingPercent: 67, resetsAt: Date.parse('2030-02-01T01:53:00Z') / 1000 },
      { bucket: 'codex', minutes: 10080, remainingPercent: 67, resetsAt: Date.parse('2030-02-06T15:27:00Z') / 1000 },
    ],
  }));

  render(<AccountQuota id="codex:team-acct" embedded showUtilities={false} />);

  const resetBtn = await screen.findByRole('button', { name: '使用重置卡（3）' });
  const officialLink = screen.getByRole('link', { name: '官方用量与重置 ↗' });
  const toggleBtn = screen.getByRole('button', { name: '收起账号额度' });
  const refreshBtn = screen.getByRole('button', { name: '刷新额度' });
  const actionsRow = screen.getByTestId('embedded-quota-actions');

  expect(actionsRow.contains(resetBtn)).toBe(true);
  expect(actionsRow.contains(officialLink)).toBe(true);
  expect(actionsRow.contains(toggleBtn)).toBe(false);
  expect(actionsRow.contains(refreshBtn)).toBe(false);
  expect(actionsRow.className).toContain('flex-wrap');
  expect(toggleBtn.className).toContain('overflow-hidden');
  expect(within(toggleBtn).getByText('team')).toBeTruthy();
  expect(within(toggleBtn).getByText('剩余额度')).toBeTruthy();
});

it('auto-folds floating desktop quota while a side drawer opens without overwriting saved preference', async () => {
  appearance.quotaWidgetMode = 'expanded';
  vi.mocked(api.agentConnections.quota).mockResolvedValue(Response.json({
    connectionId: 'codex:pc',
    planType: 'Pro',
    windows: [
      { bucket: 'codex', minutes: 300, remainingPercent: 82, resetsAt: null },
      { bucket: 'codex', minutes: 10080, remainingPercent: 64, resetsAt: null },
    ],
  }));

  const view = render(<AccountQuota id="codex:pc" floating />);
  const card = await screen.findByRole('region', { name: '当前账号额度' });
  expect(card.className).toContain('z-20');
  expect(card.className).toContain('overflow-y-auto');

  // Opening a side drawer temporarily folds the floating card into the compact pill.
  view.rerender(<AccountQuota id="codex:pc" floating compactOnOverlay />);
  const pill = screen.getByRole('button', { name: '展开账号额度' });
  expect(localStorage.getItem('account-quota-collapsed')).toBeNull();

  // Clicking the pill while the drawer is open still lets the user inspect the card on demand.
  fireEvent.click(pill);
  expect(screen.getByRole('region', { name: '当前账号额度' })).toBeTruthy();

  // Closing the drawer keeps the user's preference intact.
  view.rerender(<AccountQuota id="codex:pc" floating compactOnOverlay={false} />);
  expect(screen.getByRole('region', { name: '当前账号额度' })).toBeTruthy();
});

it('renders Workspace/Enterprise managed quota summaries and Gemini Admin Console link without error fallback', async () => {
  appearance.quotaWidgetMode = 'expanded';
  vi.mocked(api.agentConnections.quota).mockResolvedValue(Response.json({
    connectionId: 'antigravity:agy-7ee7d4e8',
    status: 'managed',
    quotaMode: 'managed',
    planType: 'Gemini Teams Premium',
    dashboardUrl: 'https://gemini.admin.google.com',
    checkedAt: Date.parse('2030-02-01T03:47:27Z'),
    windows: [
      {
        model: 'Gemini Models',
        type: 'managed',
        bucket: '企业/团队共享配额',
        note: '使用企业/团队配额，按量超额由管理员统一管理',
        included: true,
        payg: true,
        remainingPercent: null,
        resetsAt: null,
      },
      {
        model: 'Third-Party Models',
        type: 'managed',
        bucket: '未包含在基础配额',
        note: '不含在基础配额内，按量计费（需管理员开通）',
        included: false,
        payg: true,
        remainingPercent: null,
        resetsAt: null,
      },
    ],
  }));

  render(<AccountQuota id="antigravity:agy-7ee7d4e8" floating />);
  const card = await screen.findByRole('region', { name: '当前账号额度' });
  expect(within(card).getByText('Gemini Teams Premium')).toBeTruthy();
  expect(within(card).getByText('Gemini 模型')).toBeTruthy();
  expect(within(card).getByText('第三方模型')).toBeTruthy();
  expect(within(card).getByText(/使用企业\/团队配额/)).toBeTruthy();
  expect(within(card).getByRole('link', { name: 'Gemini 管理后台 ↗' }).getAttribute('href')).toBe('https://gemini.admin.google.com');

  fireEvent.click(within(card).getByRole('button', { name: '收起账号额度' }));
  const pill = screen.getByRole('button', { name: '展开账号额度' });
  expect(pill.textContent).toContain('团队配额');
});

it('shows an explicit re-login alert when auth is expired instead of rendering stale quota bars', async () => {
  appearance.quotaWidgetMode = 'expanded';
  vi.mocked(api.agentConnections.quota).mockResolvedValue(Response.json({
    connectionId: 'codex:revoked',
    status: 'auth_expired',
    authExpired: true,
    reason: '授权已失效，请重新登录',
    windows: [{ bucket: 'codex', minutes: 300, remainingPercent: 64, resetsAt: null }],
  }));

  render(<AccountQuota id="codex:revoked" floating />);
  const card = await screen.findByRole('region', { name: '当前账号额度' });
  expect(within(card).getByRole('alert').textContent).toContain('授权已失效，请重新登录');
  expect(within(card).queryByText('64%')).toBeNull();

  fireEvent.click(within(card).getByRole('button', { name: '收起账号额度' }));
  const pill = screen.getByRole('button', { name: '展开账号额度' });
  expect(pill.textContent).toContain('授权已失效');
  expect(pill.textContent).not.toContain('64%');
});

it('renders Cursor Premium plan tier, weekly remaining quota and official dashboard link', async () => {
  appearance.quotaWidgetMode = 'expanded';
  vi.mocked(api.agentConnections.quota).mockResolvedValue(Response.json({
    connectionId: 'cursor:default',
    status: 'available',
    planType: 'Premium',
    dashboardUrl: 'https://cursor.com/dashboard?tab=usage',
    checkedAt: Date.parse('2030-02-01T03:47:27Z'),
    windows: [
      { bucket: '周期额度', type: 'weekly', minutes: 10080, remainingPercent: 95, resetsAt: Date.parse('2030-02-08T03:01:00Z') / 1000 },
    ],
  }));

  render(<AccountQuota id="cursor:default" floating />);
  const card = await screen.findByRole('region', { name: '当前账号额度' });
  expect(within(card).getByText('Premium')).toBeTruthy();
  const win = within(card).getByRole('region', { name: '周期额度 · 7 天额度' });
  expect(within(win).getByText('95%')).toBeTruthy();
  expect(within(card).getByRole('link', { name: '查看官方额度 ↗' }).getAttribute('href')).toBe('https://cursor.com/dashboard?tab=usage');
});

const claudeWindows = [
  { bucket: '5 小时', remainingPercent: 37, resetsAt: Date.parse('2030-02-01T07:30:00Z') / 1000 },
  { bucket: '7 天 (all models)', remainingPercent: 61, resetsAt: Date.parse('2030-02-03T06:00:00Z') / 1000 },
  { bucket: '7 天 (Opus only)', remainingPercent: 12, resetsAt: Date.parse('2030-02-03T06:00:00Z') / 1000 },
];

function renderInHeader(id: string) {
  const slot = document.createElement('header');
  document.body.appendChild(slot);
  const view = render(<AccountQuota id={id} floating headerSlot={slot} />);
  return { slot, view };
}

it('is one line in the header by default and opens the whole card below it on request', async () => {
  vi.mocked(api.agentConnections.quota).mockImplementation(async id => Response.json({ connectionId: id, planType: 'Max', windows: claudeWindows }));
  vi.mocked(api.agentConnections.claudeResetStatus).mockImplementation(async id => Response.json(claudeStatus(id)));
  const { slot, view } = renderInHeader('claude:a');
  const line = await within(slot).findByRole('button', { name: '账号额度：5h 37%，7d 61%，Opus 12%' });
  // Nothing lies over the conversation any more.
  expect(view.container.textContent).toBe('');
  expect(screen.queryByRole('region', { name: '当前账号额度' })).toBeNull();
  // Where the header is too narrow for all of it, the entry that runs out first is the one that stays.
  expect(within(line).getByText('12%').parentElement?.className).not.toContain('workspace-header-wide');
  expect(within(line).getByText('37%').parentElement?.className).toContain('workspace-header-wide');

  fireEvent.click(line);
  const card = screen.getByRole('region', { name: '当前账号额度' });
  expect(within(card).getByText('Max')).toBeTruthy();
  expect(within(card).getByRole('region', { name: '5 小时额度' }).querySelector('time')?.getAttribute('datetime')).toBe('2030-02-01T07:30:00.000Z');
  expect(line.getAttribute('aria-expanded')).toBe('true');
  fireEvent.pointerDown(document.body);
  expect(screen.queryByRole('region', { name: '当前账号额度' })).toBeNull();

  fireEvent.click(line);
  expect(screen.getByRole('region', { name: '当前账号额度' })).toBeTruthy();
  fireEvent.keyDown(document.body, { key: 'Escape' });
  expect(screen.queryByRole('region', { name: '当前账号额度' })).toBeNull();
  expect(localStorage.getItem('account-quota-collapsed')).toBeNull();
  slot.remove();
});

it('a dialog opened from the card outlives it and gets the first Escape', async () => {
  vi.mocked(api.agentConnections.quota).mockImplementation(async id => Response.json({ connectionId: id, windows: claudeWindows }));
  vi.mocked(api.agentConnections.claudeResetStatus).mockImplementation(async id => Response.json(claudeStatus(id)));
  const { slot } = renderInHeader('claude:a');
  fireEvent.click(await within(slot).findByRole('button', { name: /^账号额度/ }));
  fireEvent.click(await screen.findByRole('button', { name: '使用重置卡（3）' }));
  const dialog = await screen.findByRole('dialog');
  fireEvent.pointerDown(within(dialog).getByRole('button', { name: '确认使用一张' }));
  expect(screen.getByRole('region', { name: '当前账号额度', hidden: true })).toBeTruthy();
  fireEvent.keyDown(document.body, { key: 'Escape' });
  await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(screen.getByRole('region', { name: '当前账号额度' })).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: '使用重置卡（3）' }));
  await screen.findByRole('dialog');
  fireEvent.pointerDown(document.body);
  expect(screen.queryByRole('dialog')).toBeTruthy();
  slot.remove();
});

it('the short form keeps only the entry that runs out first', async () => {
  appearance.quotaWidgetMode = 'compact';
  vi.mocked(api.agentConnections.quota).mockImplementation(async id => Response.json({ connectionId: id, windows: claudeWindows }));
  vi.mocked(api.agentConnections.claudeResetStatus).mockImplementation(async id => Response.json(claudeStatus(id)));
  const { slot } = renderInHeader('claude:a');
  const line = await within(slot).findByRole('button', { name: /^账号额度：/ });
  expect(line.textContent).toBe('Opus12%');
  slot.remove();
});

it('the header line says when the account needs a new sign-in or has a managed quota', async () => {
  vi.mocked(api.agentConnections.quota).mockImplementation(async id => Response.json(id === 'codex:revoked'
    ? { connectionId: id, status: 'auth_expired', authExpired: true, windows: claudeWindows }
    : { connectionId: id, status: 'managed', quotaMode: 'managed', planType: 'Gemini Teams Premium', windows: [] }));
  const { slot, view } = renderInHeader('codex:revoked');
  expect((await within(slot).findByText('授权已失效'))).toBeTruthy();
  expect(slot.textContent).not.toContain('%');
  view.rerender(<AccountQuota id="antigravity:team" floating headerSlot={slot} />);
  expect((await within(slot).findByText('团队配额'))).toBeTruthy();
  slot.remove();
});

it('hidden means that nothing is shown and nothing is asked for', async () => {
  appearance.quotaWidgetMode = 'hidden';
  const { slot, view } = renderInHeader('claude:a');
  await act(async () => { await Promise.resolve(); });
  expect(slot.textContent).toBe('');
  expect(view.container.textContent).toBe('');
  expect(api.agentConnections.quota).not.toHaveBeenCalled();
  slot.remove();
});
