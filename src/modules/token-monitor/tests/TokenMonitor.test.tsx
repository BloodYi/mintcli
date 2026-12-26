import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { AccountQuota } from '@/modules/agent-connections';
import { MonitorButton, TokenMonitorProvider } from '@/modules/token-monitor';
import { api } from '@/shared/api';
vi.mock('@/shared/api', () => ({ api: { tokenMonitor: { replyModels: vi.fn().mockImplementation(async id => Response.json({sessionId:id,status:'ok',models:[]})), updateTask: vi.fn().mockImplementation(async () => Response.json({ task: null })), startUpdate: vi.fn(), snapshot: vi.fn(), updates: vi.fn(), sessions: vi.fn().mockImplementation(async () => Response.json({ sessions: [] })) }, agentConnections: { quota: vi.fn() } }, readApiJson: async (response: Response) => response.json() }));
const snapshot = (sessionId: string, model: string | null) => ({ sessionId, provider: 'codex', configuredModel: 'configured', returnedModel: model, checkedAt: Date.now(), status: 'ok', limited: false, totals: null, alerts: [], replies: [], usage: [] });
afterEach(() => { cleanup(); localStorage.clear(); });
function Workbench({ id }: { id: string }) {
  return <TokenMonitorProvider sessionId={id} model="configured"><AccountQuota id="codex:a" /><MonitorButton model /></TokenMonitorProvider>;
}
it('both entry points share one window and quota collapse persists while keeping monitor accessible', async () => {
  vi.mocked(api.tokenMonitor.snapshot).mockImplementation(async id => Response.json(snapshot(id, 'returned-model')));
  vi.mocked(api.tokenMonitor.updates).mockResolvedValue(Response.json({ status: 'ok', updateAvailable: false, installedVersion: '0.81.0', latestVersion: '0.81.0', url: 'https://github.com/Javis603/token-monitor' }));
  vi.mocked(api.agentConnections.quota).mockResolvedValue(Response.json({ connectionId: 'codex:a', windows: [{ bucket: 'Codex', remainingPercent: 58 }] }));
  const view = render(<Workbench id="first" />);
  await screen.findByText('返回：returned-model');
  const quota = await screen.findByRole('region', { name: 'Codex额度' });
  expect(within(quota).getByText('58%')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '收起账号额度' }));
  expect(screen.queryByRole('region', { name: 'Codex额度' })).toBeNull();
  expect(localStorage.getItem('account-quota-collapsed')).toBe('true');
  fireEvent.click(screen.getByRole('button', { name: '开关监控窗口' }));
  await screen.findByRole('dialog');
  expect(screen.getByText('returned-model')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '关闭监控窗口' }));
  fireEvent.click(screen.getByRole('button', { name: '查看真实返回模型与 token' }));
  await screen.findByRole('dialog');
  view.unmount();
  render(<Workbench id="first" />);
  expect(screen.getByRole('button', { name: '展开账号额度' })).toBeTruthy();
});
it('switching sessions discards slow previous model metadata', async () => {
  let finish: (value: Response) => void = () => {};
  vi.mocked(api.tokenMonitor.snapshot).mockImplementation(async id => id === 'first' ? new Promise(resolve => { finish = resolve; }) : Response.json(snapshot(id, null)));
  const view = render(<Workbench id="first" />);
  view.rerender(<Workbench id="second" />);
  await waitFor(() => expect(api.tokenMonitor.snapshot).toHaveBeenCalledWith('second', expect.any(AbortSignal)));
  finish(Response.json(snapshot('first', 'stale-model')));
  await Promise.resolve();
  expect(screen.queryByText('返回：stale-model')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '查看真实返回模型与 token' }));
  await screen.findByText('未报告（不使用所选模型推断）');
});
it('history can inspect an archived conversation without changing the active chat and can return', async () => {
  vi.mocked(api.tokenMonitor.sessions).mockImplementation(async () => Response.json({ sessions: [
    { sessionId: 'archived', title: '旧 Gemini 对话', provider: 'antigravity', archived: true, recordedModels: ['gemini-requested'], reportedModels: ['gemini-returned'], totals: { total: 1234 } },
  ] }));
  vi.mocked(api.tokenMonitor.snapshot).mockImplementation(async id => Response.json(snapshot(id, id === 'archived' ? 'gemini-returned' : 'current-returned')));
  render(<Workbench id="current" />);
  await screen.findByText('返回：current-returned');
  fireEvent.click(screen.getByRole('button', { name: '开关监控窗口' }));
  await screen.findByText('全部历史会话（1，含归档）');
  fireEvent.click(screen.getByText('全部历史会话（1，含归档）'));
  expect(screen.getByText('请求模型：gemini-requested')).toBeTruthy();
  expect(screen.getByText('Token：1,234')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /旧 Gemini 对话/ }));
  await screen.findByText('gemini-returned', { selector: 'dd' });
  fireEvent.click(screen.getByRole('button', { name: '返回当前会话' }));
  await screen.findByText('current-returned', { selector: 'dd' });
});

it('shows recorded usage for the selected tool across history and archives regardless of the search', async () => {
  vi.mocked(api.tokenMonitor.sessions).mockImplementationOnce(async () => Response.json({ sessions: [
    { sessionId: 'active', title: '当前 Codex', provider: 'codex', totals: { total: 100 } },
    { sessionId: 'archive', title: '归档 Codex', provider: 'codex', archived: true, totals: { total: 150 } },
    { sessionId: 'agy', title: 'AGY 对话', provider: 'antigravity', totals: { total: 750 } },
    { sessionId: 'unknown', title: 'Claude 对话', provider: 'claude', totals: null },
    { sessionId: 'zero', title: '零用量对话', provider: 'zero-tool', totals: { total: 0 } },
  ].map(row => ({ recordedModels: [], reportedModels: [], archived: false, ...row })) }));
  render(<TokenMonitorProvider sessionId="active"><MonitorButton /></TokenMonitorProvider>);
  fireEvent.click(screen.getByRole('button', { name: '开关监控窗口' }));
  fireEvent.click(await screen.findByText('全部历史会话（5，含归档）'));

  const tool = screen.getByRole('combobox', { name: '按工具筛选历史会话' });
  const search = screen.getByRole('textbox', { name: '搜索历史会话' });
  expect(screen.queryByLabelText('工具 Token 小计')).toBeNull();
  fireEvent.change(tool, { target: { value: 'codex' } });
  const subtotal = within(screen.getByLabelText('工具 Token 小计'));
  expect(subtotal.getByText('Codex 已记录 Token')).toBeTruthy();
  expect(subtotal.getByText('250')).toBeTruthy();
  expect(subtotal.getByText('25%')).toBeTruthy();
  fireEvent.change(search, { target: { value: 'no matches' } });
  expect(screen.getByText('没有匹配的会话。')).toBeTruthy();
  expect(subtotal.getByText('250')).toBeTruthy();
  expect(subtotal.getByText('25%')).toBeTruthy();

  fireEvent.change(tool, { target: { value: 'claude' } });
  expect(subtotal.getByText('未记录')).toBeTruthy();
  expect(subtotal.queryByText('占全部已记录 Token')).toBeNull();
  fireEvent.change(tool, { target: { value: 'zero-tool' } });
  expect(subtotal.getByText('0', { exact: true })).toBeTruthy();
  expect(subtotal.getByText('0%')).toBeTruthy();
  fireEvent.change(tool, { target: { value: '' } });
  expect(screen.queryByLabelText('工具 Token 小计')).toBeNull();
});

it('toggles compact session detail counts while preserving exact counts and zero', async () => {
  const tokens = { total: 123456, input: 120000, output: 3456, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
  vi.mocked(api.tokenMonitor.snapshot).mockImplementation(async id => Response.json({
    ...snapshot(id, 'returned-model'),
    totals: tokens,
    usage: [{ timestamp: 1795900000, tokens }],
  }));
  render(<TokenMonitorProvider sessionId="compact"><MonitorButton /></TokenMonitorProvider>);
  fireEvent.click(screen.getByRole('button', { name: '开关监控窗口' }));
  const totals = await screen.findByLabelText('token 统计');
  const toggle = screen.getByRole('button', { name: '缩写 Token 数量', pressed: false });
  const detail = screen.getByRole('table');
  const exact = tokens.total.toLocaleString();
  const short = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 }).format(tokens.total);
  expect(within(totals).getByText(exact)).toBeTruthy();
  expect(within(detail).getByText(exact)).toBeTruthy();
  fireEvent.click(toggle);
  expect(screen.getByRole('button', { name: '缩写 Token 数量', pressed: true })).toBe(toggle);
  expect(within(totals).getByText(short)).toBeTruthy();
  expect(within(detail).getByText(short)).toBeTruthy();
  expect(within(detail).getAllByText('0')).toHaveLength(3);
  fireEvent.click(toggle);
  expect(within(totals).getByText(exact)).toBeTruthy();
  expect(within(detail).getByText(exact)).toBeTruthy();
});

it('shows the reminder dot only for releases that change parser code mintcli runs', async () => {
  vi.mocked(api.tokenMonitor.snapshot).mockImplementation(async id => Response.json(snapshot(id, 'returned-model')));
  const release = { status: 'ok', updateAvailable: true, installedVersion: '0.102.1', latestVersion: '0.103.0', url: 'https://github.com/Javis603/token-monitor/releases/latest' };
  const cases = [
    { parserChanged: false, parserChangedCode: [], dot: false, text: '上游新版本 0.103.0 未改动 mintcli 使用的解析代码，无需更新' },
    { parserChanged: true, parserChangedCode: ['makeTokens'], dot: true, text: '上游新版本 0.103.0 修改了 mintcli 使用的解析代码（1 处），建议更新' },
    // A server from before 1.32.0 counts every bundled file and does not name the code that matters.
    { parserChanged: true, dot: false, text: '发现上游新版本 0.103.0，暂时无法确认是否影响 mintcli，稍后自动重试' },
    { parserChanged: null, parserChangedCode: [], dot: false, text: '发现上游新版本 0.103.0，暂时无法确认是否影响 mintcli，稍后自动重试' },
    { status: 'unavailable', updateAvailable: false, latestVersion: null, parserChanged: null, parserChangedCode: [], dot: false, text: '上游版本检查暂不可用，稍后自动重试' },
  ];
  for (const { dot, text, ...parser } of cases) {
    vi.mocked(api.tokenMonitor.updates).mockResolvedValue(Response.json({ ...release, ...parser }));
    render(<Workbench id="release" />);
    await screen.findByText('返回：returned-model');
    await waitFor(() => expect(api.tokenMonitor.updates).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: '开关监控窗口' }));
    await screen.findByText(text, { exact: false });
    fireEvent.click(screen.getByRole('button', { name: '关闭监控窗口' }));
    expect(screen.queryAllByLabelText('监控有提醒').length > 0).toBe(dot);
    cleanup(); vi.mocked(api.tokenMonitor.updates).mockClear();
  }
});

it('shows prompt cache-hit ratio for Codex and Claude sessions only when cache activity is reported', async () => {
  vi.mocked(api.tokenMonitor.updates).mockResolvedValue(Response.json({
    status: 'ok', updateAvailable: false, installedVersion: '0.112.0', latestVersion: '0.112.0',
    url: 'https://github.com/Javis603/token-monitor/releases/latest',
  }));
  vi.mocked(api.tokenMonitor.snapshot).mockImplementation(async id => Response.json({
    ...snapshot(id, 'gpt-6.3-astra'),
    totals: { total: 120, input: 25, output: 20, cacheRead: 75, cacheWrite: 0, reasoning: 0 },
    cacheReadShare: id === 'cached' ? 0.75 : null,
  }));
  render(<TokenMonitorProvider sessionId="cached"><MonitorButton /></TokenMonitorProvider>);
  fireEvent.click(screen.getByRole('button', { name: '开关监控窗口' }));
  expect(await screen.findByText(/输入中缓存读取占比：75%/)).toBeTruthy();
  expect(screen.getByText(/mintcli 适配版 v1\.32\.0/)).toBeTruthy();
  cleanup();

  render(<TokenMonitorProvider sessionId="uncached"><MonitorButton /></TokenMonitorProvider>);
  fireEvent.click(screen.getByRole('button', { name: '开关监控窗口' }));
  await screen.findByLabelText('token 统计');
  expect(screen.queryByText(/输入中缓存读取占比/)).toBeNull();
});
