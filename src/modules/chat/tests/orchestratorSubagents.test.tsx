import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

import { api } from '@/shared/api';
import { DelegatedTasksContext } from '@/modules/chat/context/DelegatedTasksContext';
import { DelegatedTaskCard, isDelegatedTaskToolName } from '@/modules/chat/orchestrator/DelegatedTaskCard';
import ChildApprovalsBanner from '@/modules/chat/orchestrator/ChildApprovalsBanner';
import ParentSessionBanner from '@/modules/chat/orchestrator/ParentSessionBanner';
import DelegatedSubagentsDrawer from '@/modules/chat/orchestrator/DelegatedSubagentsDrawer';
import type { ChildPendingApproval, DelegatedTaskRecord } from '@/modules/chat/orchestrator/types';

const sampleTask: DelegatedTaskRecord = {
  id: 'task_demo01',
  parentSessionId: 'parent-1',
  childSessionId: 'child-1',
  rootSessionId: 'parent-1',
  provider: 'codex',
  model: 'gpt-5.4',
  effort: 'high',
  role: 'implementation',
  title: 'Implement retry queue',
  taskPrompt: 'Implement retry queue in worker.ts',
  isolation: 'worktree',
  worktreePath: '/tmp/repo-wt/retry',
  branchName: 'subagent/implement-retry-taskdemo',
  permissionMode: 'acceptEdits',
  mode: 'async',
  status: 'running',
  depth: 1,
  resultSummary: null,
  error: null,
  wakeupSent: false,
  createdAt: '2026-12-13T10:00:00.000Z',
  updatedAt: '2026-12-13T10:00:05.000Z',
  completedAt: null,
};

describe('Cross-provider delegated subagents UI', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('recognizes delegate_task tool names across providers', () => {
    expect(isDelegatedTaskToolName('mcp__mintcli_orchestrator__delegate_task')).toBe(true);
    expect(isDelegatedTaskToolName('mintcli_orchestrator:delegate_task')).toBe(true);
    expect(isDelegatedTaskToolName('delegate_task')).toBe(true);
    expect(isDelegatedTaskToolName('Bash')).toBe(false);
    expect(isDelegatedTaskToolName(undefined)).toBe(false);
  });

  it('renders DelegatedTaskCard with live status, open session, and stop actions', () => {
    const onOpenSession = vi.fn();
    const onCancelTask = vi.fn().mockResolvedValue(undefined);

    render(
      <DelegatedTasksContext.Provider value={{ tasks: [sampleTask], onOpenSession, onCancelTask }}>
        <DelegatedTaskCard
          toolInput={{ provider: 'codex', title: 'Implement retry queue', task: 'Implement retry queue' }}
          toolResult={{
            content: JSON.stringify({ task: { id: 'task_demo01', childSessionId: 'child-1', status: 'running' } }),
          }}
        />
      </DelegatedTasksContext.Provider>,
    );

    expect(screen.getByText('Codex')).toBeTruthy();
    expect(screen.getByText('Implement retry queue')).toBeTruthy();
    expect(screen.getByText('running')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /打开子会话/ }));
    expect(onOpenSession).toHaveBeenCalledWith('child-1');

    fireEvent.click(screen.getByRole('button', { name: /停止/ }));
    expect(onCancelTask).toHaveBeenCalledWith('task_demo01');
  });

  it('renders ChildApprovalsBanner and dispatches allow/deny and open actions', () => {
    const onResolve = vi.fn();
    const onOpenSession = vi.fn();
    const approvals: ChildPendingApproval[] = [
      {
        taskId: 'task_demo01',
        childSessionId: 'child-1',
        childTitle: 'Implement retry queue',
        childProvider: 'claude',
        requestId: 'req-child-1',
        toolName: 'Bash',
        input: { command: 'npm test' },
      },
    ];

    render(
      <ChildApprovalsBanner
        approvals={approvals}
        onResolve={onResolve}
        onOpenSession={onOpenSession}
      />,
    );

    expect(screen.getByText(/子代理审批 · claude/)).toBeTruthy();
    expect(screen.getByText('Bash')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '允许一次' }));
    expect(onResolve).toHaveBeenCalledWith('req-child-1', { allow: true });

    fireEvent.click(screen.getByRole('button', { name: /打开子会话/ }));
    expect(onOpenSession).toHaveBeenCalledWith('child-1');
  });

  it('renders ParentSessionBanner with return navigation', () => {
    const onNavigateToParent = vi.fn();
    render(
      <ParentSessionBanner
        parentTask={sampleTask}
        onNavigateToParent={onNavigateToParent}
      />,
    );

    expect(screen.getByText(/Implement retry queue/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /返回父会话/ }));
    expect(onNavigateToParent).toHaveBeenCalledWith('parent-1');
  });

  it('renders DelegatedSubagentsDrawer with tasks and triggers cancel/open', () => {
    const onOpenSession = vi.fn();
    const onCancelTask = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();

    render(
      <DelegatedSubagentsDrawer
        isOpen={true}
        isMobile={false}
        sessionId="parent-1"
        parentPermissionMode="acceptEdits"
        tasks={[sampleTask]}
        chatMessages={[]}
        loading={false}
        onRefresh={vi.fn().mockResolvedValue(undefined)}
        onOpenSession={onOpenSession}
        onCancelTask={onCancelTask}
        onSendTaskMessage={vi.fn().mockResolvedValue(undefined)}
        onCreateTask={vi.fn().mockResolvedValue(sampleTask)}
        onClose={onClose}
      />,
    );

    expect(screen.getByText(/子代理中心/)).toBeTruthy();
    expect(screen.getByText('Implement retry queue')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /打开子会话/ }));
    expect(onOpenSession).toHaveBeenCalledWith('child-1');
    fireEvent.click(screen.getByRole('button', { name: /停止/ }));
    expect(onCancelTask).toHaveBeenCalledWith('task_demo01');
  });

  it('allows selecting a configured third-party API target in DelegatedSubagentsDrawer', async () => {
    const onCreateTask = vi.fn().mockResolvedValue({
      ...sampleTask,
      provider: 'claude',
      connectionId: 'api:openrouter-1',
      connectionName: 'OpenRouter',
      model: 'anthropic/claude-sonnet-4',
    });

    vi.spyOn(api.orchestrator, 'getCapabilities').mockResolvedValue(
      new Response(JSON.stringify({
        success: true,
        data: {
          enabled: true,
          limits: {
            maxConcurrencyPerParent: 4,
            maxDepth: 1,
            currentDepth: 0,
            canDelegate: true,
            defaultWaitTimeoutSec: 300,
          },
          providers: [
            { provider: 'claude', installed: true, authenticated: true, defaultModel: 'claude-sonnet-4-5', models: [], permissionModes: ['default'], supportsEffort: false, effortLevels: [] },
            { provider: 'codex', installed: true, authenticated: true, defaultModel: 'gpt-5.4', models: [], permissionModes: ['default'], supportsEffort: false, effortLevels: [] },
          ],
          apiConnections: [
            {
              id: 'openrouter-1',
              connectionId: 'api:openrouter-1',
              name: 'OpenRouter',
              agent: 'claude',
              provider: 'claude',
              protocol: 'anthropic',
              baseUrl: 'https://openrouter.ai/api/v1',
              defaultModel: 'anthropic/claude-sonnet-4',
              authorized: true,
              supportsTools: true,
            },
          ],
        },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    );
    vi.spyOn(api.codexConnections, 'models').mockResolvedValue(
      new Response(JSON.stringify({ models: ['anthropic/claude-sonnet-4', 'openai/gpt-5'] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    render(
      <DelegatedSubagentsDrawer
        isOpen={true}
        isMobile={false}
        sessionId="parent-1"
        parentPermissionMode="acceptEdits"
        tasks={[]}
        chatMessages={[]}
        loading={false}
        onRefresh={vi.fn().mockResolvedValue(undefined)}
        onOpenSession={vi.fn()}
        onCancelTask={vi.fn().mockResolvedValue(undefined)}
        onSendTaskMessage={vi.fn().mockResolvedValue(undefined)}
        onCreateTask={onCreateTask}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /派发任务/ }));

    const targetSelect = await screen.findByLabelText(/目标引擎/);
    await waitFor(() => {
      expect(screen.getByText(/API · OpenRouter/)).toBeTruthy();
    });

    fireEvent.change(targetSelect, { target: { value: 'api:openrouter-1' } });
    fireEvent.change(screen.getByPlaceholderText(/输入交给子代理的完整任务说明/), {
      target: { value: 'Use third-party API to audit utils.ts' },
    });
    fireEvent.click(screen.getByRole('button', { name: /启动子代理/ }));

    await waitFor(() => {
      expect(onCreateTask).toHaveBeenCalledWith(expect.objectContaining({
        provider: 'claude',
        connectionId: 'api:openrouter-1',
        model: 'anthropic/claude-sonnet-4',
        task: 'Use third-party API to audit utils.ts',
      }));
    });
  });
});
