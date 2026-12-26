import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AgentConnections } from '@/modules/agent-connections/AgentConnections';
import { OPEN_ACCOUNT_MANAGER_EVENT } from '@/shared/constants';
import { api } from '@/shared/api';
import type { AgentConnectionChoice, LLMProvider } from '@/shared/types';
const fixtures = [
  { id: 'codex:c', accountId: 'c', provider: 'codex', kind: 'chatgpt', name: 'Codex A', current: true, authorized: true },
  { id: 'antigravity:a', accountId: 'a', provider: 'antigravity', kind: 'antigravity', name: 'agy A', current: true, authorized: true },
  { id: 'claude:h', accountId: 'h', provider: 'claude', kind: 'claude', name: 'Claude A', current: true, authorized: false },
  { id: 'cursor:default', accountId: 'default', provider: 'cursor', kind: 'cursor', name: 'Cursor', current: true, authorized: false },
  { id: 'opencode:default', accountId: 'default', provider: 'opencode', kind: 'opencode', name: 'OpenCode', current: true, authorized: false },
  { id: 'codex:api', accountId: 'api', provider: 'codex', kind: 'api', name: 'API A', authorized: true },
];
vi.mock('@/shared/api', () => ({ api: { providers: { authStatus: vi.fn(async () => Response.json({ data: { installed: true, authenticated: false, email: null } })) }, agentConnections: { list: vi.fn(), quotas: vi.fn(), select: vi.fn(), quota: vi.fn(), saveClaude: vi.fn(), claudeLogin: vi.fn(), claudeLoginStatus: vi.fn(), claudeLoginCode: vi.fn(), cancelClaudeLogin: vi.fn(), claudeResetStatus: vi.fn(), useClaudeReset: vi.fn(), startOfficialLogin: vi.fn(), officialLoginStatus: vi.fn(), submitOfficialLogin: vi.fn(), cancelOfficialLogin: vi.fn() }, codexConnections: { save: vi.fn(), discoverModels: vi.fn(), login: vi.fn(), loginStatus: vi.fn(), loginCode: vi.fn(), cancelLogin: vi.fn() }, antigravity: { removeAccount: vi.fn(), verification: vi.fn() } }, readApiJson: async (response: Response) => response.json() }));
vi.mock('@/modules/standalone-shell', () => ({ StandaloneShell: () => <div>Official login terminal</div> }));
beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  vi.mocked(api.agentConnections.quotas).mockResolvedValue(Response.json({ connections: [], quotas: {}, refreshing: false }));
  vi.spyOn(window, 'open').mockReturnValue(null);
});
afterEach(cleanup);
it('all native providers share the account manager and selection carries the raw account identity', async () => {
  let activeId = 'codex:c';
  vi.mocked(api.agentConnections.list).mockImplementation(async () => Response.json({ activeId, connections: fixtures }));
  vi.mocked(api.agentConnections.select).mockImplementation(async id => { activeId = id; return Response.json({ activeId, connections: fixtures }); });
  vi.mocked(api.agentConnections.quota).mockImplementation(async id => Response.json({ connectionId: id, windows: [], reason: '尚未读取' }));
  const onChoice = vi.fn();
  function Workbench() {
    const [provider, setProvider] = useState<LLMProvider>('codex');
    return <AgentConnections provider={provider} sessionId="old-session" disabled={false} onChoice={onChoice} onProviderChange={setProvider} />;
  }
  render(<Workbench />);
  await screen.findByRole('option', { name: 'agy · agy A' });
  fireEvent.change(screen.getByLabelText('切换账号'), { target: { value: 'antigravity:a' } });
  await waitFor(() => expect(onChoice).toHaveBeenLastCalledWith(expect.objectContaining({ provider: 'antigravity', accountId: 'a' })));
  expect(api.agentConnections.select).toHaveBeenCalledWith('antigravity:a', 'old-session');
  expect((screen.getByLabelText('切换账号') as HTMLSelectElement).value).toBe('antigravity:a');
  fireEvent.click(screen.getByRole('button', { name: '管理账号' }));
  const dialog = await screen.findByRole('dialog', { name: '账号管理' });
  expect(dialog.querySelectorAll('[aria-label="所有账号"] button')).toHaveLength(6);
  fireEvent.click(screen.getByRole('button', { name: '＋ 添加账号 / API' }));
  const types = screen.getByLabelText('账号类型') as HTMLSelectElement;
  expect(Array.from(types.options).map(item => item.value)).toEqual(['chatgpt', 'claude', 'cursor', 'opencode', 'antigravity', 'api']);
  expect(screen.queryByRole('tab', { name: /Antigravity/ })).toBeNull();
});


it.each(['cursor', 'opencode'] as const)('%s uses the same account manager without a Codex credential form', async provider => {
  vi.mocked(api.agentConnections.list).mockImplementation(async () => Response.json({ activeId: 'codex:c', connections: fixtures }));
  vi.mocked(api.agentConnections.quota).mockImplementation(async id => Response.json({ connectionId: id, windows: [], reason: '请在官方控制台查看额度' }));
  render(<AgentConnections provider={provider} sessionId="existing" disabled={false} onChoice={vi.fn()} onProviderChange={vi.fn()} />);
  await screen.findByRole('option', { name: new RegExp(provider === 'cursor' ? 'Cursor · Cursor' : 'OpenCode · OpenCode') });
  fireEvent.click(screen.getByRole('button', { name: '管理账号' }));
  await screen.findByText('未登录');
  expect(screen.queryByLabelText('账号类型')).toBeNull();
  expect(screen.getByRole('button', { name: '检查登录状态' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '使用原生登录终端（其他方式）' }));
  expect(screen.getByText('Official login terminal')).toBeTruthy();
  expect(api.agentConnections.quota).toHaveBeenCalledWith(`${provider}:default`, false);
});


const renderNewAccount = async () => {
  vi.mocked(api.agentConnections.list).mockResolvedValue(Response.json({ activeId: 'codex:c', connections: fixtures }));
  vi.mocked(api.agentConnections.list).mockImplementation(async () => Response.json({ activeId: 'codex:c', connections: fixtures }));
  vi.mocked(api.agentConnections.quota).mockImplementation(async id => Response.json({ connectionId: id, windows: [] }));
  render(<AgentConnections provider="codex" sessionId="existing" disabled={false} onChoice={vi.fn()} onProviderChange={vi.fn()} />);
  await screen.findByRole('option', { name: /Codex A/ });
  fireEvent.click(screen.getByRole('button', { name: '管理账号' }));
  fireEvent.click(screen.getByRole('button', { name: '＋ 添加账号 / API' }));
};

it('creates a Codex profile from one authorization click, accepts a callback and keeps the current account selected', async () => {
  vi.mocked(api.codexConnections.save).mockImplementation(async()=>Response.json({id:'new-codex'}));
  vi.mocked(api.codexConnections.login).mockImplementation(async()=>Response.json({status:'pending',method:'browser',url:'https://auth.openai.com/oauth/authorize?state=fixture',acceptsCode:true}));
  vi.mocked(api.codexConnections.loginCode).mockImplementation(async()=>Response.json({status:'authorized',authorized:true}));
  await renderNewAccount();
  fireEvent.change(screen.getByLabelText('名称'),{target:{value:'New Codex'}});
  fireEvent.click(screen.getByRole('button',{name:'打开官方授权 / 添加账号'}));
  await screen.findByLabelText('授权返回码 / 回调地址');
  expect(api.codexConnections.save).toHaveBeenCalledWith({name:'New Codex',kind:'chatgpt'});
  expect(api.codexConnections.login).toHaveBeenCalledWith('new-codex','browser');
  fireEvent.change(screen.getByLabelText('授权返回码 / 回调地址'),{target:{value:'http://localhost:1455/auth/callback?code=fixture&state=fixture'}});
  fireEvent.click(screen.getByRole('button',{name:'提交授权并完成登录'}));
  await screen.findByText('登录成功，账号已添加');
  expect(api.codexConnections.loginCode).toHaveBeenCalledWith('new-codex','http://localhost:1455/auth/callback?code=fixture&state=fixture');
  expect(api.agentConnections.select).not.toHaveBeenCalled();
});

it('starts Claude authorization before a manual save and sends the returned code to that new profile', async () => {
  vi.mocked(api.agentConnections.saveClaude).mockImplementation(async()=>Response.json({id:'new-claude'}));
  vi.mocked(api.agentConnections.claudeLogin).mockImplementation(async()=>Response.json({status:'pending',url:'https://claude.ai/oauth/authorize?state=fixture'}));
  vi.mocked(api.agentConnections.claudeLoginCode).mockImplementation(async()=>Response.json({status:'authorized',authorized:true}));
  await renderNewAccount();
  fireEvent.change(screen.getByLabelText('账号类型'),{target:{value:'claude'}});
  fireEvent.change(screen.getByLabelText('名称'),{target:{value:'New Claude'}});
  fireEvent.click(screen.getByRole('button',{name:'打开官方授权 / 添加账号'}));
  await screen.findByLabelText('授权返回码 / 回调地址');
  fireEvent.change(screen.getByLabelText('授权返回码 / 回调地址'),{target:{value:'fixture-code'}});
  fireEvent.click(screen.getByRole('button',{name:'提交授权并完成登录'}));
  await screen.findByText('登录成功，账号已添加');
  expect(api.agentConnections.claudeLoginCode).toHaveBeenCalledWith('new-claude','fixture-code');
  expect(api.codexConnections.loginCode).not.toHaveBeenCalled();
});

it('agy offers Google authorization and paste-back directly in the new-account form', async () => {
  vi.mocked(api.agentConnections.startOfficialLogin).mockImplementation(async()=>Response.json({id:'google-flow',status:'pending',url:'https://accounts.google.com/o/oauth2/auth?state=fixture',acceptsCode:true}));
  vi.mocked(api.agentConnections.submitOfficialLogin).mockImplementation(async()=>Response.json({id:'google-flow',status:'authorized',authorized:true}));
  await renderNewAccount();
  expect(api.agentConnections.startOfficialLogin).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('账号类型'),{target:{value:'antigravity'}});
  fireEvent.click(screen.getByRole('button',{name:'打开官方授权 / 添加账号'}));
  await screen.findByLabelText('授权返回码 / 回调地址');
  fireEvent.change(screen.getByLabelText('授权返回码 / 回调地址'),{target:{value:'google-return-code'}});
  fireEvent.click(screen.getByRole('button',{name:'提交授权并完成登录'}));
  await screen.findByText('登录成功，账号已添加');
  expect(api.agentConnections.submitOfficialLogin).toHaveBeenCalledWith('google-flow','google-return-code');
  expect(screen.queryByRole('button', { name: '保存账号' })).toBeNull();
});

it('discovers models from the API form without saving, then saves the chosen default', async () => {
  vi.mocked(api.codexConnections.discoverModels).mockResolvedValue(Response.json({ models: ['discovered-model'] }));
  vi.mocked(api.codexConnections.save).mockResolvedValue(Response.json({ id: 'new-api' }));
  await renderNewAccount();
  fireEvent.change(screen.getByLabelText('账号类型'), { target: { value: 'api' } });
  fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'My API' } });
  fireEvent.change(screen.getByLabelText('API 地址'), { target: { value: 'https://example.com/v1' } });
  fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'private-key' } });
  fireEvent.click(screen.getByRole('button', { name: '拉取模型' }));
  await screen.findByRole('option', { name: 'discovered-model' });
  expect(api.codexConnections.save).not.toHaveBeenCalled();
  expect(api.agentConnections.select).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('选择已拉取模型'), { target: { value: 'discovered-model' } });
  fireEvent.click(screen.getByRole('button', { name: '保存账号' }));
  await waitFor(() => expect(api.codexConnections.save).toHaveBeenCalledWith(expect.objectContaining({ model: 'discovered-model', baseUrl: 'https://example.com/v1', apiKey: 'private-key' })));
  await screen.findByText('已保存；可在上方切换到这个账号');
  expect((screen.getByLabelText('API Key') as HTMLInputElement).value).toBe('');
});

it.each(['codex', 'claude', 'antigravity'] as const)('saves %s as a real agent over the same Chat Completions API', async agent => {
  vi.mocked(api.codexConnections.save).mockImplementation(async () => Response.json({ id: 'new-api' }));
  await renderNewAccount();
  fireEvent.change(screen.getByLabelText('账号类型'), { target: { value: 'api' } });
  fireEvent.change(screen.getByLabelText('执行 Agent'), { target: { value: agent } });
  expect((screen.getByLabelText('协议') as HTMLSelectElement).value).toBe('chat_completions');
  expect(screen.getByText(/自动转换为 Chat Completions/)).toBeTruthy();
  fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'API ' + agent } });
  fireEvent.change(screen.getByLabelText('API 地址'), { target: { value: 'https://example.com/v1' } });
  fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'private-api-key' } });
  fireEvent.change(screen.getByLabelText('默认模型'), { target: { value: 'custom-model' } });
  fireEvent.click(screen.getByRole('button', { name: '保存账号' }));
  await waitFor(() => expect(api.codexConnections.save).toHaveBeenCalledWith(expect.objectContaining({ agent, protocol: 'chat_completions', model: 'custom-model' })));
});

it('restricts native protocols to the chosen agent while preserving legacy text-only accounts', async () => {
  await renderNewAccount();
  fireEvent.change(screen.getByLabelText('账号类型'), { target: { value: 'api' } });
  fireEvent.change(screen.getByLabelText('执行 Agent'), { target: { value: 'claude' } });
  expect(Array.from((screen.getByLabelText('协议') as HTMLSelectElement).options).map(item => item.value)).toEqual(['chat_completions', 'anthropic']);
  fireEvent.change(screen.getByLabelText('协议'), { target: { value: 'anthropic' } });
  fireEvent.change(screen.getByLabelText('执行 Agent'), { target: { value: 'antigravity' } });
  expect((screen.getByLabelText('协议') as HTMLSelectElement).value).toBe('gemini');
  fireEvent.change(screen.getByLabelText('执行 Agent'), { target: { value: 'chat' } });
  expect((screen.getByLabelText('协议') as HTMLSelectElement).options.length).toBe(1);
  expect((screen.getByLabelText('协议') as HTMLSelectElement).value).toBe('chat_completions');
});


it('official reset controls are present inside the unified account manager without switching accounts',async()=>{
  vi.mocked(api.agentConnections.list).mockResolvedValue(Response.json({activeId:'codex:c',connections:fixtures}));
  vi.mocked(api.agentConnections.quota).mockImplementation(async id=>Response.json({connectionId:id,windows:[],resetCredits:{availableCount:2,credits:null}}));
  render(<AgentConnections provider="codex" sessionId="existing" disabled={false} onChoice={vi.fn()} onProviderChange={vi.fn()}/>);
  await screen.findByRole('option',{name:/Codex A/});
  fireEvent.click(screen.getByRole('button',{name:'管理账号'}));
  const manager=await screen.findByRole('dialog',{name:'账号管理'});
  expect(await within(manager).findByRole('button',{name:'使用重置卡（2）'})).toBeTruthy();
  expect(api.agentConnections.select).not.toHaveBeenCalled();
});

it('displays official subscription tiers after account labels across Codex, Claude and Antigravity', async () => {
  const tieredFixtures = [
    { id: 'codex:c', accountId: 'c', provider: 'codex', kind: 'chatgpt', name: 'Business', email: 'biz@example.com', subscriptionTier: 'Team', current: true, authorized: true },
    { id: 'claude:h', accountId: 'h', provider: 'claude', kind: 'claude', name: 'Claude Max', email: 'max@example.com', subscriptionTier: 'Max 20x', current: true, authorized: true },
    { id: 'antigravity:u', accountId: 'u', provider: 'antigravity', kind: 'antigravity', name: 'UltraAcc', email: 'u@example.com', subscriptionTier: 'Ultra', current: true, authorized: true },
    { id: 'antigravity:fp', accountId: 'fp', provider: 'antigravity', kind: 'antigravity', name: 'FreeProAcc', email: 'fp@example.com', subscriptionTier: 'FreePro', current: false, authorized: true },
    { id: 'antigravity:pp', accountId: 'pp', provider: 'antigravity', kind: 'antigravity', name: 'PaidProAcc', email: 'pp@example.com', subscriptionTier: 'PaidPro', current: false, authorized: true },
  ];
  vi.mocked(api.agentConnections.list).mockResolvedValue(Response.json({ activeId: 'codex:c', connections: tieredFixtures }));
  vi.mocked(api.agentConnections.quota).mockImplementation(async id => Response.json({ connectionId: id, windows: [] }));
  render(<AgentConnections provider="codex" sessionId="existing" disabled={false} onChoice={vi.fn()} onProviderChange={vi.fn()} />);
  expect(await screen.findByRole('option', { name: 'Codex · Business · biz@example.com · Team' })).toBeTruthy();
  expect(screen.getByRole('option', { name: 'Claude · Claude Max · max@example.com · Max 20x' })).toBeTruthy();
  expect(screen.getByRole('option', { name: 'agy · UltraAcc · u@example.com · Ultra' })).toBeTruthy();
  expect(screen.getByRole('option', { name: 'agy · FreeProAcc · fp@example.com · FreePro' })).toBeTruthy();
  expect(screen.getByRole('option', { name: 'agy · PaidProAcc · pp@example.com · PaidPro' })).toBeTruthy();
});

it('desktop chat puts a compact multi-page account switcher in the header slot and opens provider pages on click', async () => {
  let activeId = 'codex:c';
  vi.mocked(api.agentConnections.list).mockImplementation(async () => Response.json({ activeId, connections: fixtures }));
  vi.mocked(api.agentConnections.select).mockImplementation(async id => { activeId = id; return Response.json({ activeId, connections: fixtures }); });
  vi.mocked(api.agentConnections.quota).mockImplementation(async id => Response.json({ connectionId: id, windows: [] }));
  const slot = document.createElement('div');
  document.body.appendChild(slot);
  const onChoice = vi.fn();
  try {
    function Workbench() {
      const [provider, setProvider] = useState<LLMProvider>('codex');
      return <AgentConnections provider={provider} sessionId="existing" disabled={false} onChoice={onChoice} onProviderChange={setProvider} desktopHeader desktopSlot={slot} />;
    }
    render(<Workbench />);
    const chip = await within(slot).findByRole('button', { name: '切换账号' });
    await waitFor(() => expect(chip.textContent).toContain('Codex A'));
    // The full-width row is gone on desktop: no select, no separate manager button.
    expect(screen.queryByRole('combobox', { name: '切换账号' })).toBeNull();
    fireEvent.click(chip);
    const menu = await screen.findByRole('menu');
    // Accounts that still need sign-in live in the manager only; the switcher counts them on the manage item.
    expect(within(menu).queryByRole('menuitem', { name: /Cursor|OpenCode|Claude/ })).toBeNull();
    expect(within(menu).getByRole('menuitem', { name: /3 个待登录/ })).toBeTruthy();
    expect(within(menu).getByRole('menuitem', { name: /重新检查账号权益/ })).toBeTruthy();

    // Open Codex dedicated page and check the active account item.
    fireEvent.click(within(menu).getByRole('menuitem', { name: /^Codex/ }));
    const activeItem = within(menu).getByRole('menuitem', { name: /Codex A/ });
    expect(activeItem.getAttribute('aria-current')).toBe('true');
    expect(within(menu).queryByRole('menuitem', { name: /agy A/ })).toBeNull();
    fireEvent.click(activeItem);
    expect(api.agentConnections.select).not.toHaveBeenCalled();

    // Return to overview, then open the agy page and switch accounts.
    fireEvent.click(within(menu).getByRole('button', { name: '返回账号分类' }));
    fireEvent.click(within(menu).getByRole('menuitem', { name: /^agy/ }));
    fireEvent.click(within(menu).getByRole('menuitem', { name: /agy A/ }));
    await waitFor(() => expect(onChoice).toHaveBeenLastCalledWith(expect.objectContaining({ provider: 'antigravity', accountId: 'a' })));
    expect(api.agentConnections.select).toHaveBeenCalledWith('antigravity:a', 'existing');
    await waitFor(() => expect(within(slot).getByRole('button', { name: '切换账号' }).textContent).toContain('agy A'));
    window.dispatchEvent(new Event(OPEN_ACCOUNT_MANAGER_EVENT));
    expect(await screen.findByRole('dialog', { name: '账号管理' })).toBeTruthy();
  } finally {
    slot.remove();
  }
});

it('the desktop account switcher isolates agy, Codex, and Claude into separate openable pages with lateral switching', async () => {
  const multiProvider: AgentConnectionChoice[] = [
    { id: 'codex:biz', accountId: 'biz', provider: 'codex', kind: 'chatgpt', name: 'Business', email: 'biz@example.com', subscriptionTier: 'Team Standard', current: true, authorized: true },
    { id: 'claude:pro', accountId: 'pro', provider: 'claude', kind: 'claude', name: 'blood1999', email: 'claude@example.com', subscriptionTier: 'Pro', current: true, authorized: true },
    { id: 'antigravity:1', accountId: '1', provider: 'antigravity', kind: 'antigravity', name: 'agy-one@example.com', email: 'agy-one@example.com', subscriptionTier: 'PaidPro', current: true, authorized: true },
    { id: 'antigravity:2', accountId: '2', provider: 'antigravity', kind: 'antigravity', name: 'agy-two@example.com', email: 'agy-two@example.com', subscriptionTier: 'Antigravity Starter Quota', current: false, authorized: true },
  ];
  vi.mocked(api.agentConnections.list).mockResolvedValue(Response.json({ activeId: 'antigravity:1', connections: multiProvider }));
  vi.mocked(api.agentConnections.quota).mockImplementation(async id => Response.json({ connectionId: id, windows: [] }));
  const slot = document.createElement('div');
  document.body.appendChild(slot);
  try {
    render(<AgentConnections provider="antigravity" sessionId="existing" disabled={false} onChoice={vi.fn()} onProviderChange={vi.fn()} desktopHeader desktopSlot={slot} />);
    const chip = await within(slot).findByRole('button', { name: '切换账号' });
    await waitFor(() => expect(chip.textContent).toContain('agy-one'));
    fireEvent.click(chip);
    const menu = await screen.findByRole('menu');
    // Overview lists agy, Codex, Claude as separate openable entries.
    expect(within(menu).getByRole('menuitem', { name: /^agy/ })).toBeTruthy();
    expect(within(menu).getByRole('menuitem', { name: /^Codex/ })).toBeTruthy();
    expect(within(menu).getByRole('menuitem', { name: /^Claude/ })).toBeTruthy();

    // Open agy page -> only agy accounts visible.
    fireEvent.click(within(menu).getByRole('menuitem', { name: /^agy/ }));
    expect(within(menu).getByRole('menuitem', { name: /agy-one@example\.com/ })).toBeTruthy();
    expect(within(menu).getByRole('menuitem', { name: /agy-two@example\.com/ })).toBeTruthy();
    expect(within(menu).queryByRole('menuitem', { name: /Business/ })).toBeNull();
    expect(within(menu).queryByRole('menuitem', { name: /blood1999/ })).toBeNull();

    // Switch laterally to Codex page via tab -> only Codex visible.
    fireEvent.click(within(menu).getByRole('tab', { name: /Codex/ }));
    expect(within(menu).getByRole('menuitem', { name: /Business/ })).toBeTruthy();
    expect(within(menu).queryByRole('menuitem', { name: /agy-one/ })).toBeNull();

    // Switch laterally to Claude page via tab -> only Claude visible.
    fireEvent.click(within(menu).getByRole('tab', { name: /Claude/ }));
    expect(within(menu).getByRole('menuitem', { name: /blood1999/ })).toBeTruthy();
    expect(within(menu).queryByRole('menuitem', { name: /Business/ })).toBeNull();

    // Clicking "添加 Claude 账号" opens the account manager pre-selected to Claude.
    fireEvent.click(within(menu).getByRole('menuitem', { name: '添加 Claude 账号' }));
    const dialog = await screen.findByRole('dialog', { name: '账号管理' });
    expect((within(dialog).getByLabelText('账号类型') as HTMLSelectElement).value).toBe('claude');
  } finally {
    slot.remove();
  }
});

it('mobile account sheet also groups agy, Codex, and Claude into separate openable pages', async () => {
  const multiProvider: AgentConnectionChoice[] = [
    { id: 'codex:biz', accountId: 'biz', provider: 'codex', kind: 'chatgpt', name: 'Business', email: 'biz@example.com', subscriptionTier: 'Team Standard', current: true, authorized: true },
    { id: 'claude:pro', accountId: 'pro', provider: 'claude', kind: 'claude', name: 'blood1999', email: 'claude@example.com', subscriptionTier: 'Pro', current: true, authorized: true },
    { id: 'antigravity:1', accountId: '1', provider: 'antigravity', kind: 'antigravity', name: 'agy-one@example.com', email: 'agy-one@example.com', subscriptionTier: 'PaidPro', current: true, authorized: true },
  ];
  vi.mocked(api.agentConnections.list).mockResolvedValue(Response.json({ activeId: 'antigravity:1', connections: multiProvider }));
  vi.mocked(api.agentConnections.quota).mockImplementation(async id => Response.json({ connectionId: id, windows: [] }));
  const slot = document.createElement('div');
  document.body.appendChild(slot);
  try {
    render(<AgentConnections provider="antigravity" sessionId="existing" disabled={false} onChoice={vi.fn()} onProviderChange={vi.fn()} mobileFolded mobileSlot={slot} />);
    const agyBtn = await within(slot).findByRole('button', { name: /^agy/ });
    expect(within(slot).getByRole('button', { name: /^Codex/ })).toBeTruthy();
    expect(within(slot).getByRole('button', { name: /^Claude/ })).toBeTruthy();

    fireEvent.click(agyBtn);
    expect(within(slot).getByRole('radiogroup', { name: 'agy 账号列表' })).toBeTruthy();
    expect(within(slot).getByRole('radio', { name: /agy-one@example\.com/ })).toBeTruthy();
    expect(within(slot).queryByRole('radio', { name: /Business/ })).toBeNull();

    fireEvent.click(within(slot).getByRole('tab', { name: /Claude/ }));
    expect(within(slot).getByRole('radiogroup', { name: 'Claude 账号列表' })).toBeTruthy();
    expect(within(slot).getByRole('radio', { name: /blood1999/ })).toBeTruthy();
  } finally {
    slot.remove();
  }
});

it('the desktop account switcher refuses to switch while a reply is running', async () => {
  vi.mocked(api.agentConnections.list).mockResolvedValue(Response.json({ activeId: 'codex:c', connections: fixtures }));
  vi.mocked(api.agentConnections.quota).mockImplementation(async id => Response.json({ connectionId: id, windows: [] }));
  const slot = document.createElement('div');
  document.body.appendChild(slot);
  try {
    render(<AgentConnections provider="codex" sessionId="existing" disabled onChoice={vi.fn()} onProviderChange={vi.fn()} desktopHeader desktopSlot={slot} />);
    const chip = await within(slot).findByRole('button', { name: '切换账号' });
    await waitFor(() => expect(chip.textContent).toContain('Codex A'));
    fireEvent.click(chip);
    const menu = await screen.findByRole('menu');
    expect(within(menu).getByText('回复生成中，结束后才能切换账号')).toBeTruthy();
    expect((within(menu).getByRole('menuitem', { name: /^管理账号…/ }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(within(menu).getByRole('menuitem', { name: /^agy/ }));
    expect((within(menu).getByRole('menuitem', { name: /agy A/ }) as HTMLButtonElement).disabled).toBe(true);
  } finally {
    slot.remove();
  }
});

it('agy accounts can be verified with a fresh Google link and deleted from the manager', async () => {
  let connections: AgentConnectionChoice[] = [
    { id: 'antigravity:cur', accountId: 'cur', provider: 'antigravity', kind: 'antigravity', name: 'Current', email: 'cur@example.com', subscriptionTier: 'PaidPro', current: true, authorized: true },
    { id: 'antigravity:blk', accountId: 'blk', provider: 'antigravity', kind: 'antigravity', name: 'Blocked', email: 'blk@example.com', subscriptionTier: 'Ultra 20x', verification: { required: true, blocked: true }, current: false, authorized: true },
  ];
  vi.mocked(api.agentConnections.list).mockImplementation(async () => Response.json({ activeId: 'antigravity:cur', connections }));
  vi.mocked(api.agentConnections.quota).mockImplementation(async id => Response.json({ connectionId: id, windows: [] }));
  const popup = { opener: {}, location: { href: '' }, close: vi.fn() };
  vi.mocked(window.open).mockReturnValue(popup as unknown as Window);
  vi.mocked(api.antigravity.verification).mockImplementation(async () => Response.json({ verification_required: true, verification_blocked: true, verification_url: 'https://accounts.google.com/v3/signin/continue?plt=fresh' }));
  vi.mocked(api.antigravity.removeAccount).mockImplementation(async () => { connections = connections.filter(item => item.accountId !== 'blk'); return Response.json({ ok: true }); });
  render(<AgentConnections provider="antigravity" disabled={false} onChoice={vi.fn()} onProviderChange={vi.fn()} />);
  await screen.findByRole('option', { name: /Blocked/ });
  fireEvent.click(screen.getByRole('button', { name: '管理账号' }));
  const dialog = await screen.findByRole('dialog', { name: '账号管理' });
  // The current account cannot be deleted; the old meaningless save form is gone.
  expect((within(dialog).getByRole('button', { name: '删除账号' }) as HTMLButtonElement).disabled).toBe(true);
  expect(within(dialog).queryByRole('button', { name: '保存账号' })).toBeNull();
  expect(within(dialog).queryByLabelText('账号类型')).toBeNull();
  fireEvent.click(within(dialog).getByRole('button', { name: /Blocked/ }));
  expect(within(dialog).getByRole('alert').textContent).toContain('Google 要求验证');
  expect((within(dialog).getByRole('button', { name: '使用此账号' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(within(dialog).getByRole('button', { name: '打开 Google 验证' }));
  await waitFor(() => expect(popup.location.href).toBe('https://accounts.google.com/v3/signin/continue?plt=fresh'));
  expect(popup.opener).toBeNull();
  expect(api.antigravity.verification).toHaveBeenCalledWith('blk');
  // Non-signin Google verification URLs (e.g. age verification) are wrapped with AccountChooser for the target email.
  vi.mocked(api.antigravity.verification).mockImplementationOnce(async () => Response.json({
    verification_required: true,
    verification_blocked: true,
    verification_url: 'https://myaccount.google.com/age-verification',
  }));
  fireEvent.click(within(dialog).getByRole('button', { name: '打开 Google 验证' }));
  await waitFor(() => expect(popup.location.href).toBe(
    'https://accounts.google.com/AccountChooser?Email=blk%40example.com&continue=https%3A%2F%2Fmyaccount.google.com%2Fage-verification',
  ));
  fireEvent.click(within(dialog).getByRole('button', { name: '删除账号' }));
  fireEvent.click(within(dialog).getByRole('button', { name: '确认删除' }));
  await waitFor(() => expect(api.antigravity.removeAccount).toHaveBeenCalledWith('blk'));
  await within(dialog).findByText('账号已删除，聊天记录保留');
  await waitFor(() => expect(within(dialog).queryByRole('button', { name: /Blocked/ })).toBeNull());
});

it('shows Gemini-only quota & reset countdown for agy plus Codex and Claude quotas, and toggles cleanly back to compact view', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const multiProvider: AgentConnectionChoice[] = [
    { id: 'codex:biz', accountId: 'biz', provider: 'codex', kind: 'chatgpt', name: 'Business', email: 'biz@example.com', subscriptionTier: 'Team Standard', current: true, authorized: true },
    { id: 'claude:pro', accountId: 'pro', provider: 'claude', kind: 'claude', name: 'blood1999', email: 'claude@example.com', subscriptionTier: 'Pro', current: true, authorized: true },
    { id: 'antigravity:1', accountId: '1', provider: 'antigravity', kind: 'antigravity', name: 'agy-one@example.com', email: 'agy-one@example.com', subscriptionTier: 'PaidPro', current: true, authorized: true },
    { id: 'antigravity:2', accountId: '2', provider: 'antigravity', kind: 'antigravity', name: 'agy-two@example.com', email: 'agy-two@example.com', subscriptionTier: 'FreePro', current: false, authorized: true },
  ];
  const quotasPayload = {
    connections: multiProvider,
    refreshing: false,
    quotas: {
      'antigravity:1': {
        connectionId: 'antigravity:1',
        status: 'available',
        windows: [
          { model: 'Gemini Models', type: 'weekly', bucket: 'Weekly Limit Remaining', remainingPercent: 31, resetsAt: nowSec + 14 * 3600 },
          { model: 'Gemini Models', type: 'five_hour', bucket: 'Five Hour Limit Remaining', remainingPercent: 6, resetsAt: nowSec + 9 * 60 },
          { model: 'Claude and GPT models', type: 'weekly', bucket: 'Weekly Limit Remaining', remainingPercent: 88, resetsAt: nowSec + 48 * 3600 },
          { model: 'Claude and GPT models', type: 'five_hour', bucket: 'Five Hour Limit Remaining', remainingPercent: 99, resetsAt: nowSec + 3600 },
        ],
      },
      'antigravity:2': {
        connectionId: 'antigravity:2',
        status: 'available',
        windows: [
          { model: 'Gemini Models', type: 'weekly', bucket: 'Weekly Limit Remaining', remainingPercent: 0, resetsAt: nowSec + 36 * 3600 },
        ],
      },
      'codex:biz': {
        connectionId: 'codex:biz',
        status: 'available',
        windows: [
          { bucket: 'codex', minutes: 300, remainingPercent: 81, resetsAt: nowSec + 3 * 3600 },
          { bucket: 'codex', minutes: 10080, remainingPercent: 97, resetsAt: nowSec + 6 * 86400 },
        ],
      },
      'claude:pro': {
        connectionId: 'claude:pro',
        status: 'available',
        windows: [
          { bucket: '5 小时', remainingPercent: 70, resetsAt: nowSec + 2 * 3600 },
          { bucket: '7 天 (all models)', remainingPercent: 40, resetsAt: nowSec + 4 * 86400 },
          { bucket: '7 天 (Opus only)', remainingPercent: 15, resetsAt: nowSec + 4 * 86400 },
        ],
      },
    },
  };
  vi.mocked(api.agentConnections.list).mockResolvedValue(Response.json({ activeId: 'antigravity:1', connections: multiProvider }));
  vi.mocked(api.agentConnections.quotas).mockImplementation(async () => Response.json(quotasPayload));
  vi.mocked(api.agentConnections.quota).mockImplementation(async id => Response.json({ connectionId: id, windows: [] }));

  const slot = document.createElement('div');
  document.body.appendChild(slot);
  try {
    render(<AgentConnections provider="antigravity" sessionId="existing" disabled={false} onChoice={vi.fn()} onProviderChange={vi.fn()} desktopHeader desktopSlot={slot} />);
    const chip = await within(slot).findByRole('button', { name: '切换账号' });
    await waitFor(() => expect(chip.textContent).toContain('agy-one'));

    fireEvent.click(chip);
    const menu = await screen.findByRole('menu');

    // Overview shows Codex & Claude single-account quotas and agy Gemini summary.
    await waitFor(() => expect(within(menu).getByText('81%')).toBeTruthy());
    expect(within(menu).getByText('97%')).toBeTruthy();
    expect(within(menu).getByText('70%')).toBeTruthy();
    expect(within(menu).getByText('40%')).toBeTruthy();
    expect(within(menu).getByText(/Gemini 1\/2 可用 · 最高周额 31%/)).toBeTruthy();

    // Open agy page -> ONLY Gemini windows shown (31%, 6%, 0%), never Claude/GPT (88%, 99%).
    fireEvent.click(within(menu).getByRole('menuitem', { name: /^agy/ }));
    expect(within(menu).getByText('仅显示 Gemini 额度与刷新')).toBeTruthy();
    expect(within(menu).getByText('31%')).toBeTruthy();
    expect(within(menu).getByText('6%')).toBeTruthy();
    expect(within(menu).getByText('0%')).toBeTruthy();
    expect(within(menu).queryByText('88%')).toBeNull();
    expect(within(menu).queryByText('99%')).toBeNull();

    // Switch laterally to Codex and Claude tabs.
    fireEvent.click(within(menu).getByRole('tab', { name: /Codex/ }));
    expect(within(menu).getByText('81%')).toBeTruthy();
    expect(within(menu).getByText('97%')).toBeTruthy();

    fireEvent.click(within(menu).getByRole('tab', { name: /Claude/ }));
    expect(within(menu).getByText('70%')).toBeTruthy();
    expect(within(menu).getByText('40%')).toBeTruthy();
    // Prefers general 7d (all models) over Opus-only weekly window.
    expect(within(menu).queryByText('15%')).toBeNull();

    // Toggle off via the small switch -> restores compact switcher and persists preference.
    const toggle = within(menu).getByRole('switch', { name: '显示账号额度' });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(localStorage.getItem('account-switcher-show-quota')).toBe('false');
    expect(within(menu).queryAllByTestId('switcher-account-quota')).toHaveLength(0);

    // Close and reopen while off -> does not trigger extra quotas summary fetch.
    const callsBefore = vi.mocked(api.agentConnections.quotas).mock.calls.length;
    fireEvent.click(chip);
    fireEvent.click(chip);
    const reopened = await screen.findByRole('menu');
    expect(within(reopened).getByRole('switch', { name: '显示账号额度' }).getAttribute('aria-checked')).toBe('false');
    expect(vi.mocked(api.agentConnections.quotas).mock.calls.length).toBe(callsBefore);
  } finally {
    slot.remove();
  }
});

it('shows Cursor Premium quota and explicit Codex revoked-auth warnings in the account switcher', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const accounts: AgentConnectionChoice[] = [
    { id: 'cursor:default', accountId: 'default', provider: 'cursor', kind: 'cursor', name: 'Cursor', email: 'fixture2@example.test', subscriptionTier: 'Premium', current: true, authorized: true },
    { id: 'codex:biz', accountId: 'biz', provider: 'codex', kind: 'chatgpt', name: 'Business', email: 'biz@example.com', subscriptionTier: 'Team Standard', current: true, authorized: true, authExpired: true },
    { id: 'codex:new', accountId: 'new', provider: 'codex', kind: 'chatgpt', name: 'Codex 新账号', email: 'new@example.com', subscriptionTier: 'Team Standard', current: false, authorized: true, authExpired: true },
  ];
  vi.mocked(api.agentConnections.list).mockResolvedValue(Response.json({ activeId: 'cursor:default', connections: accounts }));
  vi.mocked(api.agentConnections.quotas).mockResolvedValue(Response.json({
    connections: accounts,
    refreshing: false,
    quotas: {
      'cursor:default': {
        connectionId: 'cursor:default',
        status: 'available',
        planType: 'Premium',
        windows: [{ bucket: '周期额度', type: 'weekly', minutes: 10080, remainingPercent: 95, resetsAt: nowSec + 6 * 86400 }],
      },
      'codex:biz': {
        connectionId: 'codex:biz',
        status: 'auth_expired',
        authExpired: true,
        reason: '授权已失效，请重新登录',
        windows: [],
      },
      'codex:new': {
        connectionId: 'codex:new',
        status: 'auth_expired',
        authExpired: true,
        reason: '授权已失效，请重新登录',
        windows: [],
      },
    },
  }));
  vi.mocked(api.agentConnections.quota).mockImplementation(async id => Response.json({ connectionId: id, windows: [] }));

  const slot = document.createElement('div');
  document.body.appendChild(slot);
  try {
    render(<AgentConnections provider="cursor" sessionId="existing" disabled={false} onChoice={vi.fn()} onProviderChange={vi.fn()} desktopHeader desktopSlot={slot} />);
    const chip = await within(slot).findByRole('button', { name: '切换账号' });
    await waitFor(() => expect(chip.textContent).toContain('Premium'));

    fireEvent.click(chip);
    const menu = await screen.findByRole('menu');
    await waitFor(() => expect(within(menu).getAllByText('95%').length).toBeGreaterThan(0));
    expect(within(menu).getByText('2 个账号授权已失效，请重新登录')).toBeTruthy();

    fireEvent.click(within(menu).getByRole('menuitem', { name: /^Codex/ }));
    expect(within(menu).getAllByText('授权已失效，请重新登录')).toHaveLength(2);
  } finally {
    slot.remove();
  }
});

/** The page as it opens. Every list and every choice is answered by hand, in any order. */
function openPage(sessionId?: string) {
  const waiting: Array<{ what: string; settle: (answer: object | Error) => void }> = [];
  const ask = (what: string) => new Promise<Response>((resolve, reject) => {
    waiting.push({ what, settle: answer => (answer instanceof Error ? reject(answer) : resolve(Response.json(answer))) });
  });
  vi.mocked(api.agentConnections.list).mockImplementation(freshness => ask(freshness ?? 'current'));
  vi.mocked(api.agentConnections.select).mockImplementation(ask);
  vi.mocked(api.agentConnections.quota).mockImplementation(async id => Response.json({ connectionId: id, windows: [] }));
  const engines: LLMProvider[] = [];
  function Workbench() {
    const [provider, setProvider] = useState<LLMProvider>('codex');
    return <AgentConnections provider={provider} sessionId={sessionId} disabled={false} onChoice={vi.fn()} onProviderChange={next => { engines.push(next); setProvider(next); }} />;
  }
  render(<Workbench />);
  return {
    /** The engines the page has switched to. */
    engines,
    asked: () => waiting.map(request => request.what),
    /** Answers the last request of its kind. */
    answer: async (what: string, answer: object | Error) => {
      const index = waiting.map(request => request.what).lastIndexOf(what);
      expect(index, `${what} is asked for`).not.toBe(-1);
      const [request] = waiting.splice(index, 1);
      await act(async () => { request.settle(answer); await new Promise(resolve => setTimeout(resolve, 0)); });
    },
    choose: (id: string) => fireEvent.change(screen.getByLabelText('切换账号'), { target: { value: id } }),
    chosen: () => (screen.getByLabelText('切换账号') as HTMLSelectElement).value,
    listed: () => screen.getAllByRole('option').map(option => option.textContent).join(),
  };
}

it('shows an outdated list at once, but starts a new chat with the account of the current one', async () => {
  const [codex, , , cursor] = fixtures;
  const page = openPage();
  // Signed in to Cursor in a terminal: the last check does not know it, and the server falls back to Codex.
  await page.answer('known', { activeId: 'codex:c', connections: [codex], isOutdated: true });
  expect(page.listed()).toContain('Codex A');
  expect(page.engines).toEqual([]);
  await page.answer('current', { activeId: 'cursor:default', connections: [codex, cursor], isOutdated: false });
  expect(page.engines).toEqual(['cursor']);
  expect(page.chosen()).toBe('cursor:default');
  expect(page.asked()).toEqual([]);
});

it('an account chosen from an outdated list stays chosen, whenever the current list comes', async () => {
  const [codex, agy] = fixtures;
  const list = { activeId: 'codex:c', connections: [codex, agy] };
  for (const currentListComes of ['before the choice is through', 'after it']) {
    const page = openPage();
    await page.answer('known', { ...list, isOutdated: true });
    page.choose('antigravity:a');
    const finish = [
      () => page.answer('current', list),
      () => page.answer('antigravity:a', { ...list, activeId: 'antigravity:a' }),
    ];
    for (const step of currentListComes === 'after it' ? finish.reverse() : finish) await step();
    expect(page.engines, currentListComes).toEqual(['antigravity']);
    expect(page.chosen(), currentListComes).toBe('antigravity:a');
    expect(page.asked(), currentListComes).toEqual([]);
    cleanup();
  }
});

it('a choice that fails leaves the engine of a new chat to the active account', async () => {
  const [codex, agy] = fixtures;
  const list = { activeId: 'antigravity:a', connections: [codex, agy] };
  for (const currentListComes of ['before the choice has failed', 'after it']) {
    const page = openPage();
    await page.answer('known', { activeId: 'antigravity:a', connections: [codex], isOutdated: true });
    page.choose('codex:c');
    const finish = [() => page.answer('current', list), () => page.answer('codex:c', new Error('offline'))];
    for (const step of currentListComes === 'after it' ? finish.reverse() : finish) await step();
    expect(screen.getByText('offline')).toBeTruthy();
    // The list that the choice had discarded is read again.
    await page.answer('known', list);
    expect(page.engines, currentListComes).toEqual(['antigravity']);
    expect(page.listed(), currentListComes).toContain('agy A');
    cleanup();
  }
});

it('an account that is gone when it is chosen does not become the engine', async () => {
  const [codex, agy, , cursor] = fixtures;
  const page = openPage();
  await page.answer('known', { activeId: 'antigravity:a', connections: [codex, agy, cursor], isOutdated: true });
  page.choose('cursor:default');
  // Signed out in a terminal: the server answers with the account it falls back to.
  await page.answer('cursor:default', { activeId: 'antigravity:a', connections: [codex, agy] });
  expect(page.listed()).not.toContain('Cursor');
  await page.answer('known', { activeId: 'antigravity:a', connections: [codex, agy] });
  expect(page.engines).toEqual(['antigravity']);
});

it('a first list that fails leaves the decision to the next one', async () => {
  const [codex, agy] = fixtures;
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    const page = openPage();
    await page.answer('known', new Error('offline'));
    expect(page.engines).toEqual([]);
    for (const active of ['antigravity:a', 'codex:c']) {
      vi.advanceTimersByTime(30_000);
      await page.answer('current', { activeId: active, connections: [codex, agy] });
    }
    // Once settled, a later list changes nothing.
    expect(page.engines).toEqual(['antigravity']);
  } finally {
    vi.useRealTimers();
  }
});

it('an account selected in the task center is not replaced by the first list', async () => {
  const [codex, agy] = fixtures;
  const page = openPage();
  await page.answer('known', { activeId: 'codex:c', connections: [codex, agy], isOutdated: true });
  act(() => { window.dispatchEvent(new CustomEvent('mintcli-center-selected', { detail: 'antigravity:a' })); });
  expect(page.asked()).toEqual(['current', 'current']);
  // The later request is answered first.
  await page.answer('current', { activeId: 'antigravity:a', connections: [codex, agy] });
  await page.answer('current', { activeId: 'codex:c', connections: [codex, agy] });
  expect(page.engines).toEqual(['antigravity']);
});

it('an open chat keeps its engine, whatever the lists say', async () => {
  const [codex, agy] = fixtures;
  const page = openPage('existing');
  await page.answer('known', { activeId: 'antigravity:a', connections: [codex, agy], isOutdated: true });
  await page.answer('current', { activeId: 'antigravity:a', connections: [codex, agy] });
  expect(page.engines).toEqual([]);
});

it('a list that comes after the page was closed changes nothing', async () => {
  const [codex, agy] = fixtures;
  const page = openPage();
  await page.answer('known', { activeId: 'antigravity:a', connections: [codex, agy], isOutdated: true });
  cleanup();
  await page.answer('current', { activeId: 'antigravity:a', connections: [codex, agy] });
  expect(page.engines).toEqual([]);
});
