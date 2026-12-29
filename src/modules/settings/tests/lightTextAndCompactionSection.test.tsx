import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import LightTextAndCompactionSection from '@/modules/settings/tabs/api-settings/sections/LightTextAndCompactionSection';
import { api } from '@/shared/api';

const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe('LightTextAndCompactionSection', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(api.textGeneration, 'getConfig').mockResolvedValue(answer({ config: { enabled: true, model: 'm' }, connections: [] }));
    vi.spyOn(api.scheduledMessages, 'idleCompactionConfig').mockResolvedValue(answer({ data: {} }));
  });

  it('shows the reason a connection test failed', async () => {
    vi.spyOn(api.textGeneration, 'test').mockResolvedValue(answer({
      success: false,
      error: { code: 'TEXT_GEN_HTTP_ERROR', message: '轻量文本模型返回 HTTP 429：请求过于频繁，请稍后重试' },
    }, 424));
    render(<LightTextAndCompactionSection />);
    fireEvent.click(await screen.findByRole('button', { name: /测试连通性/ }));
    expect(await screen.findByText('轻量文本模型返回 HTTP 429：请求过于频繁，请稍后重试')).toBeTruthy();
  });

  it('falls back to the status when the answer carries no reason', async () => {
    vi.spyOn(api.textGeneration, 'test').mockResolvedValue(new Response('<html></html>', { status: 502 }));
    render(<LightTextAndCompactionSection />);
    fireEvent.click(await screen.findByRole('button', { name: /测试连通性/ }));
    expect(await screen.findByText('HTTP 502')).toBeTruthy();
  });
});
