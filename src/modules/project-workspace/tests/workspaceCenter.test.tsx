import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, expect, test, vi } from 'vitest';

import WorkspaceCenter from '@/modules/project-workspace/WorkspaceCenter';

const {retry, history, subscribe} = vi.hoisted(() => ({retry:vi.fn(), history:vi.fn(), subscribe:vi.fn()}));
vi.mock('@/modules/auth', () => ({ useAuth: () => ({user:{id:123}}) }));
vi.mock('@/shared/context/WebSocketContext', () => ({
  useWebSocket: () => ({subscribe,connectionStatus:'connected',sendMessage:vi.fn()}),
}));
vi.mock('@/shared/api', () => ({
  readApiJson: async (value:unknown) => value,
  api: {
    scheduledMessages:{history,retry},
    runningSessions:async()=>({data:{sessions:[]}}),
    user:{drafts:async()=>({drafts:[]})},
    tokenMonitor:{project:async()=>({sessions:[{sessionId:'a',title:'示例',projectPath:'/project',totals:{total:42}}]})},
  },
}));

beforeEach(() => {
  localStorage.clear();
  HTMLDialogElement.prototype.showModal = function() { this.setAttribute('open',''); };
  HTMLDialogElement.prototype.close = function() { this.removeAttribute('open'); };
  history.mockResolvedValue({data:[{id:'one',sessionId:'test',content:'检查修改',status:'failed',scheduledFor:new Date().toISOString()}]});
  render(<MemoryRouter><WorkspaceCenter project={{projectId:'p1',displayName:'测试',fullPath:'/project'}} session={null} chat={vi.fn()} onClose={vi.fn()}/></MemoryRouter>);
});

test('retry asks for confirmation and sends the edited command for the chosen task',async()=>{
  await screen.findByText('检查修改');
  vi.spyOn(window,'prompt').mockReturnValueOnce(null).mockReturnValueOnce('检查提交');
  const retryButton = screen.getByText('编辑并重试');
  fireEvent.click(retryButton);
  expect(retry).not.toHaveBeenCalled();
  fireEvent.click(retryButton);
  await waitFor(()=>expect(retry).toHaveBeenCalledWith('one','检查提交'));
});

test('project usage and templates stay accessible from the task center',async()=>{
  await screen.findByText('检查修改');
  fireEvent.click(screen.getByText('用量'));
  await screen.findByText('示例');
  fireEvent.click(screen.getByText('模板'));
  fireEvent.change(screen.getByRole('textbox'),{target:{value:'只做代码审查'}});
  fireEvent.click(screen.getByText('保存到本机'));
  expect(localStorage.getItem('workspace-center/123/p1/templates')).toContain('只做代码审查');
});
