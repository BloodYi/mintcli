import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

import ReviewCycle from '@/modules/project-workspace/ReviewCycle';
import TaskReply from '@/modules/project-workspace/TaskReply';
import { createReplyDraftStore, ReplyDrafts } from '@/modules/project-workspace/replyDraftStore';
import type { Project } from '@/shared/types';

const { send, running, subscribe } = vi.hoisted(() => ({ send: vi.fn(), running: vi.fn(), subscribe: vi.fn(() => vi.fn()) }));
vi.mock('@/shared/context/WebSocketContext', () => ({
  useWebSocket: () => ({ connectionStatus: 'connected', sendMessage: send, subscribe }),
}));
vi.mock('@/shared/api', () => ({
  readApiJson: async (value: unknown) => value,
  api: {
    runningSessions: running,
    providers: { createSession: async () => ({data:{sessionId:'a'}}) },
    worktrees: { create: async () => ({data:{worktreePath:'/tree'}}) },
    agentConnections: { list: async () => ({connections:['one','two'].map(id =>
      ({id,accountId:id,name:id,authorized:true,provider:'codex'}))}) },
    codexConnections: { models: async () => ({models:['gpt-6-astra']}) },
  },
}));
const run = {sessionId:'a',provider:'codex',startedAt:1};
test('draft survives closing and stale preflight cannot unlock or send another request', async () => {
  send.mockClear();
  const store = createReplyDraftStore();
  const editor = <ReplyDrafts.Provider value={store}><TaskReply run={run}/></ReplyDrafts.Provider>;
  const view = render(editor);
  fireEvent.click(screen.getByText('补充指令'));
  const type = () => fireEvent.change(screen.getByRole('textbox'),{target:{value:'continue'}});
  type();
  view.rerender(<div/>);
  view.rerender(editor);
  expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('continue');
  const pending: Array<(value:unknown)=>void> = [];
  running.mockImplementation(() => new Promise(resolve => pending.push(resolve)));
  fireEvent.click(screen.getByText('发送补充'));
  fireEvent.click(screen.getByText('取消'));
  fireEvent.click(screen.getByText('补充指令'));
  type();
  fireEvent.click(screen.getByText('发送补充'));
  await act(async () => pending[0]({data:{sessions:[run]}}));
  expect(send).not.toHaveBeenCalled();
  expect(screen.getByText('核对任务中…')).toBeTruthy();
  await act(async () => pending[1]({data:{sessions:[{...run,background:true}]}}));
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('发送补充'));
  await act(async () => pending[2]({data:{sessions:[run]}}));
  expect(send.mock.calls).toEqual([[{type:'chat.send',sessionId:'a',content:'continue',options:{}}]]);
  view.unmount();
});

test.each([true,false])('review waits for background work, close=%s', async close => {
  send.mockClear();
  vi.stubGlobal('confirm',()=>true);
  running.mockReset().mockResolvedValueOnce({data:{sessions:[{...run,background:true}]}}).mockResolvedValue({data:{sessions:[]}});
  const view = render(<ReviewCycle project={{projectId:'p'} as Project} open={vi.fn()}/>);
  await screen.findAllByText(/one ·/);
  for (const [label,value] of [['执行账号','one'],['审查账号','two']]) {
    fireEvent.change(screen.getByLabelText(label),{target:{value}});
  }
  fireEvent.change(screen.getByRole('textbox'),{target:{value:'test'}});
  const start = screen.getByText('开始协作') as HTMLButtonElement;
  await waitFor(()=>expect(start.disabled).toBe(false));
  fireEvent.click(start);
  await waitFor(()=>expect(send).toHaveBeenCalledTimes(1));
  const emit = (subscribe.mock.calls as unknown as Array<[(e:unknown)=>void]>)[subscribe.mock.calls.length - 1][0];
  await act(async () => {
    emit({sessionId:'a',kind:'text',role:'assistant',content:'done'});
    emit({sessionId:'a',kind:'complete',exitCode:0});
  });
  expect(screen.getByText(/等待后台工作结束/)).toBeTruthy();
  expect(send).toHaveBeenCalledTimes(1);
  if (close) view.unmount();
  await act(async () => { await new Promise(resolve => setTimeout(resolve,1650)); });
  expect(send).toHaveBeenCalledTimes(close ? 1 : 2);
  view.unmount();
  vi.unstubAllGlobals();
});
