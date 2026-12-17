import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockGetConfig = vi.fn();
const mockUpdateConfig = vi.fn();
const mockTest = vi.fn();
const mockIdleCompactionConfig = vi.fn();
const mockUpdateIdleCompactionConfig = vi.fn();

vi.mock('@/shared/api', () => ({
  api: {
    textGeneration: {
      getConfig: () => mockGetConfig(),
      updateConfig: (patch: Record<string, unknown>) => mockUpdateConfig(patch),
      test: (patch?: Record<string, unknown>) => mockTest(patch),
    },
    scheduledMessages: {
      idleCompactionConfig: () => mockIdleCompactionConfig(),
      updateIdleCompactionConfig: (patch: Record<string, unknown>) => mockUpdateIdleCompactionConfig(patch),
    },
  },
}));

import LightTextAndCompactionSection from '@/modules/settings/tabs/api-settings/sections/LightTextAndCompactionSection';

describe('LightTextAndCompactionSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetConfig.mockResolvedValue(
      new Response(
        JSON.stringify({
          config: {
            enabled: true,
            connectionId: 'claude-relay',
            protocol: 'openai_compatible',
            baseUrl: '',
            hasApiKey: false,
            model: 'sn-deepseek-v4-1-flash-1214',
            allowLocalhost: false,
            tasks: { commitMessage: true, sessionTitle: true, voicePolish: false, sideChat: true },
          },
          connections: [
            {
              id: 'claude-relay',
              name: '商场小浣熊 (Claude Code)',
              model: 'sn-deepseek-v4-1-flash-1214',
              protocol: 'anthropic',
              baseUrl: 'https://example.com/v1',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    mockIdleCompactionConfig.mockResolvedValue(
      new Response(JSON.stringify({ data: {} }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    );
  });

  it('displays structured AppError error.message instead of [object Object]', async () => {
    mockTest.mockResolvedValue(
      new Response(
        JSON.stringify({
          success: false,
          error: {
            code: 'TEXT_GEN_HTTP_ERROR',
            message: '轻量文本模型返回 HTTP 401：invalid api key',
          },
        }),
        { status: 502, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    render(<LightTextAndCompactionSection />);
    await waitFor(() => expect(mockGetConfig).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole('button', { name: /测试连通性/ }));

    await waitFor(() => {
      expect(screen.getByText('轻量文本模型返回 HTTP 401：invalid api key')).toBeTruthy();
    });
    expect(screen.queryByText('[object Object]')).toBeNull();
  });
});
