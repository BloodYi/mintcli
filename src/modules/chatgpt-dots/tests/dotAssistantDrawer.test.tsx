import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DotAssistantDrawer } from '@/modules/chatgpt-dots';
import { api } from '@/shared/api';

vi.mock('@/shared/api', () => ({
  api: {
    externalMcp: {
      dotAssistant: {
        state: vi.fn(),
        models: vi.fn(),
        updateConfig: vi.fn(),
        clear: vi.fn(),
        abort: vi.fn(),
        chat: vi.fn(),
      },
    },
  },
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function buildSseResponse(events: unknown[]): Response {
  const encoder = new TextEncoder();
  const payload = events.map((e) => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join('');
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(payload));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

const mockState = {
  config: {
    name: 'Dot',
    connectionId: '',
    model: 'gpt-5.4',
    systemPrompt: '你是内置 Dot 控制助手',
    maxPermissionMode: 'default' as const,
    allowWriteTools: true,
    allowApproveTools: true,
    customBaseUrl: '',
    customProtocol: 'responses' as const,
    hasCustomApiKey: false,
  },
  connections: [
    {
      id: 'acc-1',
      name: 'Plus Account',
      kind: 'chatgpt' as const,
      protocol: 'responses',
      model: '',
      authorized: true,
      email: 'user@example.com',
      subscriptionTier: 'Plus',
    },
  ],
  activeConnectionId: 'acc-1',
  models: [{ value: 'gpt-5.4', label: 'GPT-5.4' }],
  defaultModel: 'gpt-5.4',
  tools: [
    {
      name: 'mintcli_start_thread',
      title: 'Start Thread',
      description: 'Start a thread',
      scope: 'mintcli:write' as const,
      readOnlyHint: false,
      destructiveHint: false,
      enabled: true,
    },
  ],
  messages: [],
  oauthSummary: {
    enabled: true,
    mcpUrl: 'https://mintcli.example.com/mcp',
    activeTokenCount: 0,
  },
};

describe('DotAssistantDrawer', () => {
  it('streams tool call + reply and navigates to created session', async () => {
    vi.mocked(api.externalMcp.dotAssistant.state).mockResolvedValue(
      Response.json({ success: true, data: mockState }),
    );
    vi.mocked(api.externalMcp.dotAssistant.chat).mockResolvedValue(
      buildSseResponse([
        { type: 'start', turnId: 't1', model: 'gpt-5.4', connectionName: 'Plus Account', protocol: 'responses' },
        { type: 'tool_call', callId: 'c1', name: 'mintcli_start_thread', arguments: { projectPath: '/opt/mintcli' } },
        {
          type: 'tool_result',
          step: {
            callId: 'c1',
            name: 'mintcli_start_thread',
            arguments: { projectPath: '/opt/mintcli' },
            ok: true,
            summary: '已启动 claude 会话 (running)',
            sessionId: 'sess-dot-123',
          },
        },
        { type: 'delta', text: '已经在当前项目为你创建了新会话。' },
        {
          type: 'done',
          message: {
            id: 'm1',
            role: 'assistant',
            content: '已经在当前项目为你创建了新会话。',
            model: 'gpt-5.4',
            connectionName: 'Plus Account',
            toolSteps: [
              {
                callId: 'c1',
                name: 'mintcli_start_thread',
                arguments: { projectPath: '/opt/mintcli' },
                ok: true,
                summary: '已启动 claude 会话 (running)',
                sessionId: 'sess-dot-123',
              },
            ],
            createdAt: new Date().toISOString(),
          },
        },
        '[DONE]',
      ]),
    );

    render(
      <MemoryRouter initialEntries={['/']}>
        <Routes>
          <Route
            path="/"
            element={(
              <DotAssistantDrawer
                isOpen
                isMobile={false}
                selectedProject={{
                  projectId: 'p1',
                  name: 'mintcli',
                  displayName: 'mintcli',
                  path: '/opt/mintcli',
                  fullPath: '/opt/mintcli',
                  sessions: [],
                }}
                onClose={() => undefined}
              />
            )}
          />
          <Route path="/session/:sessionId" element={<div>Session Route Opened</div>} />
        </Routes>
      </MemoryRouter>,
    );

    await screen.findByText(/额度来源：Plus Account · gpt-5.4/);

    const textarea = screen.getByPlaceholderText(/向 Dot 下达指令/);
    fireEvent.change(textarea, { target: { value: '在当前项目启动一个 Claude 会话' } });
    fireEvent.click(screen.getByLabelText('发送给 Dot'));

    await screen.findByText('已经在当前项目为你创建了新会话。');
    expect(screen.getByText('mintcli_start_thread')).toBeTruthy();

    fireEvent.click(screen.getByText('打开会话'));
    await screen.findByText('Session Route Opened');
  });

  it('opens settings and saves updated persona & permission ceiling', async () => {
    vi.mocked(api.externalMcp.dotAssistant.state).mockResolvedValue(
      Response.json({ success: true, data: mockState }),
    );
    vi.mocked(api.externalMcp.dotAssistant.updateConfig).mockResolvedValue(
      Response.json({ success: true, data: { config: { ...mockState.config, name: 'My Dot' } } }),
    );

    render(
      <MemoryRouter>
        <DotAssistantDrawer isOpen isMobile={false} onClose={() => undefined} />
      </MemoryRouter>,
    );

    await screen.findByText(/Plus Account · gpt-5.4/);
    fireEvent.click(screen.getByLabelText('Dot 设置'));
    expect(screen.getByText(/Dot 没有独立额度/)).toBeTruthy();

    const promptArea = screen.getByPlaceholderText(/可粘贴你的 ChatGPT Dot/);
    fireEvent.change(promptArea, { target: { value: '严格按架构师风格回答' } });
    fireEvent.click(screen.getByText('保存设置'));

    await waitFor(() => {
      expect(api.externalMcp.dotAssistant.updateConfig).toHaveBeenCalledWith(
        expect.objectContaining({ systemPrompt: '严格按架构师风格回答' }),
      );
    });
    await screen.findByText('Dot 配置已保存');
  });
});
