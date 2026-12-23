import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ModelUsageOverview } from '@/modules/token-monitor/ModelUsageOverview';
import { ReplyModelDetails, ReplyModelProvider } from '@/modules/token-monitor/ReplyModels';
import { MonitorButton, TokenMonitorProvider } from '@/modules/token-monitor';
import { api } from '@/shared/api';
import type { MonitorSessionsPayload } from '@/shared/types';

vi.mock('@/shared/api', () => ({
  api: {
    tokenMonitor: {
      replyModels: vi.fn().mockImplementation(async id => Response.json({ sessionId: id, status: 'ok', models: [] })),
      updateTask: vi.fn().mockImplementation(async () => Response.json({ task: null })),
      startUpdate: vi.fn(),
      snapshot: vi.fn(),
      updates: vi.fn().mockResolvedValue(
        Response.json({
          status: 'ok',
          updateAvailable: false,
          installedVersion: '0.97.0',
          latestVersion: '0.97.0',
          url: 'https://github.com/Javis603/token-monitor',
        }),
      ),
      sessions: vi.fn(),
    },
  },
  readApiJson: async (response: Response) => response.json(),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const samplePayload: MonitorSessionsPayload = {
  sessions: [
    {
      sessionId: 's1',
      provider: 'codex',
      title: 'Codex 主力会话',
      archived: false,
      recordedModels: ['gpt-6.2-sol'],
      reportedModels: ['gpt-6.2-sol'],
      totals: { input: 1000, output: 500, cacheRead: 4000, cacheWrite: 0, reasoning: 100, total: 5500 },
      speed: 42.5,
      timedOutputTokens: 500,
      timedDurationMs: 11765,
      modelUsage: [
        {
          model: 'gpt-6.2-sol',
          source: 'reported',
          tokens: { input: 1000, output: 500, cacheRead: 4000, cacheWrite: 0, reasoning: 100, total: 5500 },
          reportedTokens: { input: 1000, output: 500, cacheRead: 4000, cacheWrite: 0, reasoning: 100, total: 5500 },
          turnCount: 3,
          timedOutputTokens: 500,
          timedDurationMs: 11765,
          speed: 42.5,
          share: 1,
        },
      ],
    },
    {
      sessionId: 's2',
      provider: 'antigravity',
      title: 'AGY 高速会话',
      archived: true,
      recordedModels: ['gemini-4-neon-medium'],
      reportedModels: ['gemini-4-neon'],
      totals: { input: 500, output: 1200, cacheRead: 300, cacheWrite: 0, reasoning: 0, total: 2000 },
      speed: 96.4,
      timedOutputTokens: 1200,
      timedDurationMs: 12448,
      modelUsage: [
        {
          model: 'gemini-4-neon',
          source: 'reported',
          tokens: { input: 500, output: 1200, cacheRead: 300, cacheWrite: 0, reasoning: 0, total: 2000 },
          reportedTokens: { input: 500, output: 1200, cacheRead: 300, cacheWrite: 0, reasoning: 0, total: 2000 },
          turnCount: 2,
          timedOutputTokens: 1200,
          timedDurationMs: 12448,
          speed: 96.4,
          share: 1,
        },
      ],
    },
    {
      sessionId: 's3',
      provider: 'codex',
      title: '旧版仅请求记录',
      archived: true,
      recordedModels: ['legacy-requested-only'],
      reportedModels: [],
      totals: { input: 300, output: 100, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 400 },
      speed: null,
      timedOutputTokens: 0,
      timedDurationMs: 0,
      modelUsage: [
        {
          model: 'legacy-requested-only',
          source: 'requested',
          tokens: { input: 300, output: 100, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 400 },
          reportedTokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0 },
          turnCount: 1,
          timedOutputTokens: 0,
          timedDurationMs: 0,
          speed: null,
          share: 1,
        },
      ],
    },
  ],
};

it('renders all-model token usage, tok/s speed, scope toggle and speed sorting', () => {
  render(<ModelUsageOverview data={samplePayload} />);
  const section = screen.getByRole('group', { name: '全部模型用量与速度统计' });
  expect(within(section).getByText(/3 个模型 · 总计 7,900/)).toBeTruthy();
  expect(within(section).getByText('⚡ 42.5 tok/s')).toBeTruthy();
  expect(within(section).getByText('⚡ 96.4 tok/s')).toBeTruthy();
  expect(within(section).getByText('legacy-requested-only')).toBeTruthy();

  // Filter strictly to response-reported models
  fireEvent.change(within(section).getByRole('combobox', { name: '模型归因口径' }), {
    target: { value: 'reported' },
  });
  expect(within(section).queryByText('legacy-requested-only')).toBeNull();
  expect(within(section).getByText(/2 个模型 · 总计 7,500/)).toBeTruthy();
  expect(within(section).getByText('2 个有记录会话')).toBeTruthy();

  // Sort by fastest output speed (gemini-4-neon 96.4 tok/s ahead of gpt-6.2-sol 42.5 tok/s)
  fireEvent.change(within(section).getByRole('combobox', { name: '模型统计排序' }), {
    target: { value: 'speed' },
  });
  const text = section.textContent || '';
  expect(text.indexOf('gemini-4-neon')).toBeLessThan(text.indexOf('gpt-6.2-sol'));

  // Filter by tool
  fireEvent.change(within(section).getByRole('combobox', { name: '按工具筛选模型统计' }), {
    target: { value: 'antigravity' },
  });
  expect(within(section).queryByText('gpt-6.2-sol')).toBeNull();
  expect(within(section).getByText('gemini-4-neon')).toBeTruthy();
});

it('filters model names within the selected tool and attribution scope while keeping the aggregate', () => {
  render(<ModelUsageOverview data={samplePayload} />);
  const section = within(screen.getByRole('group', { name: '全部模型用量与速度统计' }));
  const search = section.getByRole('searchbox', { name: '搜索模型用量' });
  const heading = section.getByText(/3 个模型 · 总计 7,900/);

  fireEvent.change(search, { target: { value: '  GEMINI-4  ' } });
  expect(section.getByText('gemini-4-neon')).toBeTruthy();
  expect(section.queryByText('gpt-6.2-sol')).toBeNull();
  expect(section.getByText(/3 个模型 · 总计 7,900/)).toBe(heading);

  fireEvent.change(section.getByRole('combobox', { name: '按工具筛选模型统计' }), {
    target: { value: 'codex' },
  });
  expect(section.getByRole('status').textContent).toContain('暂无匹配');
  expect(section.getByText(/2 个模型 · 总计 5,900/)).toBeTruthy();

  fireEvent.change(search, { target: { value: 'LEGACY' } });
  expect(section.getByText('legacy-requested-only')).toBeTruthy();
  fireEvent.change(section.getByRole('combobox', { name: '模型归因口径' }), {
    target: { value: 'reported' },
  });
  expect(section.queryByText('legacy-requested-only')).toBeNull();
  expect(section.getByRole('status').textContent).toContain('暂无匹配');
  expect(section.getByText(/1 个模型 · 总计 5,500/)).toBeTruthy();

  fireEvent.change(search, { target: { value: '' } });
  expect(section.getByText('gpt-6.2-sol')).toBeTruthy();
});

it('renders session tok/s speed in MonitorButton, inspector dialog, and per-reply annotations', async () => {
  vi.mocked(api.tokenMonitor.sessions).mockResolvedValue(Response.json(samplePayload));
  vi.mocked(api.tokenMonitor.snapshot).mockResolvedValue(
    Response.json({
      sessionId: 's1',
      provider: 'codex',
      configuredModel: 'gpt-6.2-sol',
      returnedModel: 'gpt-6.2-sol',
      checkedAt: Date.now(),
      status: 'ok',
      limited: false,
      totals: { input: 1000, output: 500, cacheRead: 4000, cacheWrite: 0, reasoning: 100, total: 5500 },
      totalsScope: 'session',
      speed: 42.5,
      latestSpeed: 48.2,
      timedOutputTokens: 500,
      timedDurationMs: 11765,
      modelUsage: samplePayload.sessions[0].modelUsage,
      alerts: [],
      replies: [],
      usage: [
        {
          timestamp: '2026-11-25T00:00:10Z',
          tokens: { input: 1000, output: 500, cacheRead: 4000, cacheWrite: 0, reasoning: 100, total: 5500 },
          model: 'gpt-6.2-sol',
          durationMs: 10373,
          tokensPerSec: 48.2,
        },
      ],
    }),
  );
  vi.mocked(api.tokenMonitor.replyModels).mockResolvedValue(
    Response.json({
      sessionId: 's1',
      status: 'ok',
      models: [
        {
          messageIds: ['msg-speed'],
          timestamp: '2026-11-25T00:00:10Z',
          requestedModel: 'gpt-6.2-sol',
          reportedModel: 'gpt-6.2-sol',
          durationMs: 10373,
          tokensPerSec: 48.2,
        },
      ],
    }),
  );

  render(
    <TokenMonitorProvider sessionId="s1" model="gpt-6.2-sol">
      <MonitorButton variant="card" />
      <MonitorButton model />
      <ReplyModelProvider sessionId="s1">
        <ReplyModelDetails sessionId="s1" messageId="msg-speed" timestamp="2026-11-25T00:00:10Z" provider="codex" />
      </ReplyModelProvider>
    </TokenMonitorProvider>,
  );

  await screen.findByText('gpt-6.2-sol · 48.2 tok/s');
  await screen.findByText('48.2 tok/s (10.4s)');

  fireEvent.click(screen.getByRole('button', { name: '查看真实返回模型与 token' }));
  const dialog = await screen.findByRole('dialog');
  expect(within(dialog).getByText('模型输出速度')).toBeTruthy();
  expect(within(dialog).getAllByText(/42\.5 tok\/s/).length).toBeGreaterThan(0);
  await within(dialog).findByText(/3 个模型 · 总计 7,900/);
});

it('renders ThinkTranslateOverview failover diagnostics and AGY channel/plugin annotations', async () => {
  vi.mocked(api.tokenMonitor.sessions).mockResolvedValue(
    Response.json({
      ...samplePayload,
      thinkTranslate: {
        configuredAccountId: 'agy:agy-user@example.com',
        configuredModel: 'gemini-4-hydrogen-medium',
        totalCalls: 4,
        cachedCalls: 1,
        fallbackCalls: 2,
        failedCalls: 0,
        tokens: { input: 18000, output: 360, cacheRead: 6000, cacheWrite: 0, reasoning: 0, total: 24360 },
        timedOutputTokens: 360,
        timedDurationMs: 6000,
        speed: 60,
        models: [
          {
            model: 'gemini-3.8-flash-low',
            platform: 'agy',
            callCount: 3,
            tokens: { input: 18000, output: 360, cacheRead: 6000, cacheWrite: 0, reasoning: 0, total: 24360 },
            timedOutputTokens: 360,
            timedDurationMs: 6000,
            speed: 60,
          },
        ],
        cooldowns: [
          {
            accountId: 'agy:agy-user@example.com',
            model: '',
            reason: '翻译模型额度已耗尽（HTTP 429，约 163h 后重置）',
            remainingSeconds: 18000,
          },
        ],
        recent: [
          {
            timestamp: '2026-11-25T16:58:00Z',
            platform: 'agy',
            accountLabel: 'agy:agy-user2@example.com',
            requestedModel: 'gemini-3.8-flash-low',
            reportedModel: 'gemini-3.8-flash-low',
            tokens: { input: 6000, output: 120, cacheRead: 2000, cacheWrite: 0, reasoning: 0, total: 8120 },
            durationMs: 2000,
            tokensPerSec: 60,
            cached: false,
            fallbackUsed: true,
            fallbackReason: '原账号 429',
            status: 'ok',
            errorMessage: null,
          },
        ],
      },
    }),
  );
  vi.mocked(api.tokenMonitor.snapshot).mockResolvedValue(
    Response.json({
      sessionId: 'agy-1',
      provider: 'antigravity',
      configuredModel: 'gemini-4-carbon-high',
      returnedModel: 'gemini-4-carbon',
      checkedAt: Date.now(),
      status: 'ok',
      limited: false,
      totals: { input: 1000, output: 200, cacheRead: 500, cacheWrite: 0, reasoning: 50, total: 1700 },
      totalsScope: 'session',
      speed: 50,
      latestSpeed: 50,
      timedOutputTokens: 200,
      timedDurationMs: 4000,
      modelUsage: [],
      alerts: [],
      replies: [],
      usage: [],
    }),
  );
  vi.mocked(api.tokenMonitor.replyModels).mockResolvedValue(
    Response.json({
      sessionId: 'agy-1',
      status: 'ok',
      models: [
        {
          messageIds: ['msg-agy-1'],
          timestamp: '2026-11-25T16:58:10Z',
          requestedModel: 'gemini-4-carbon-high',
          reportedModel: 'gemini-4-carbon',
          durationMs: 4000,
          tokensPerSec: 50,
          transport: 'claude_agy',
          plugins: ['Armor', 'agy-fast'],
        },
      ],
    }),
  );

  render(
    <TokenMonitorProvider sessionId="agy-1" model="gemini-4-carbon-high">
      <MonitorButton />
      <ReplyModelProvider sessionId="agy-1">
        <ReplyModelDetails sessionId="agy-1" messageId="msg-agy-1" timestamp="2026-11-25T16:58:10Z" provider="antigravity" />
      </ReplyModelProvider>
    </TokenMonitorProvider>,
  );

  await screen.findByText('Claude → agy · Armor · agy-fast');
  fireEvent.click(screen.getByRole('button', { name: '开关监控窗口' }));
  const dialog = await screen.findByRole('dialog');
  await within(dialog).findByText(/思考翻译模型监控/);
  expect(within(dialog).getByText(/已自动旁路额度受限的翻译账号/)).toBeTruthy();
  expect(within(dialog).getByText(/容灾成功/)).toBeTruthy();
  expect(within(dialog).getByText(/mintcli 适配版 v1\.31\.0/)).toBeTruthy();
});

it('shows API-equivalent cost per model and in total, leaving unknown models unpriced', () => {
  const price = (model: string, input: number, output: number, cacheRead: number) => ({
    model, matchedKey: model, match: 'exact' as const, provider: 'test', input, output, cacheRead, cacheWrite: input, cacheWrite1h: input,
  });
  render(
    <ModelUsageOverview
      data={{
        ...samplePayload,
        pricing: {
          currency: 'USD', basis: 'api-list-price', source: 'test', sourceUrl: 'https://example.invalid',
          origin: 'bundled', updatedAt: Date.UTC(2026, 11, 3), error: null,
          models: { 'gpt-6.2-sol': price('gpt-6.2-sol', 2e-6, 1e-5, 1e-7), 'gemini-4-neon': null },
        },
      }}
    />,
  );
  // gpt-6.2-sol: 1000*2e-6 + 500*1e-5 + 4000*1e-7 = 0.0074; gemini-4-neon has no price.
  const overview = screen.getByLabelText('全部模型用量与速度统计');
  expect(within(overview).getAllByText('<$0.01').length).toBeGreaterThan(0);
  expect(within(overview).getAllByText('未计价').length).toBeGreaterThan(0);
  expect(within(overview).getByText(/未计价：gemini-4-neon/)).toBeTruthy();
  fireEvent.change(within(overview).getByLabelText('模型统计排序'), { target: { value: 'cost' } });
  const names = within(overview).getAllByText(/^(gpt-6\.2-sol|gemini-4-neon)$/).map(node => node.textContent);
  expect(names[0]).toBe('gpt-6.2-sol');
});

it('hides cost controls when the server sent no price table', () => {
  render(<ModelUsageOverview data={samplePayload} />);
  const overview = screen.getByLabelText('全部模型用量与速度统计');
  expect(within(overview).queryByText('API 等价费用')).toBeNull();
  expect(within(overview).queryByRole('option', { name: '等价费用最高' })).toBeNull();
});

it('states the total of all sources and prices translation, keeping them out of the per-model list', async () => {
  const price = { model: 'gemini-3.8-flash-low', matchedKey: 'gemini/gemini-3.8-flash', match: 'normalized' as const, provider: 'gemini',
    input: 1e-3, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 };
  const tokens = { input: 3000, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 3000 };
  const row = { platform: 'agy', callCount: 3, timedOutputTokens: 0, timedDurationMs: 0, speed: null };
  vi.mocked(api.tokenMonitor.sessions).mockResolvedValue(Response.json({
    ...samplePayload,
    thinkTranslate: {
      configuredAccountId: '', configuredModel: '', totalCalls: 6, cachedCalls: 0, fallbackCalls: 0, failedCalls: 0, tokens: { ...tokens, total: 3500 },
      timedOutputTokens: 0, timedDurationMs: 0, speed: null, cooldowns: [], recent: [],
      models: [{ ...row, model: 'gemini-3.8-flash-low', tokens }, { ...row, model: 'default', tokens: { ...tokens, input: 500, total: 500 } }],
    },
    pricing: { currency: 'USD', basis: 'api-list-price', source: 'test', sourceUrl: 'https://example.invalid', origin: 'bundled', updatedAt: 1, error: null,
      models: { 'gemini-3.8-flash-low': price, default: null } },
    ledger: {
      providers: [{ provider: 'codex', sessions: 4, tokens: 10_000, usd: 20, unpriced: 0 }],
      supplement: [
        { source: 'codex-unlisted', provider: 'codex', items: 6, tokens: 2000, usd: 5, unpriced: 0 },
        { source: 'think-translate', provider: 'api', items: 6, tokens: 3500, usd: 3, unpriced: 500 },
      ],
      scanning: false,
    },
  }));
  vi.mocked(api.tokenMonitor.snapshot).mockResolvedValue(Response.json({ sessionId: 's1', provider: 'codex', configuredModel: null, returnedModel: null,
    checkedAt: Date.now(), status: 'ok', limited: false, totals: null, alerts: [], replies: [], usage: [] }));
  render(<TokenMonitorProvider sessionId="s1" model="x"><MonitorButton /></TokenMonitorProvider>);
  fireEvent.click(screen.getByRole('button', { name: '开关监控窗口' }));
  const ledger = await screen.findByLabelText('全部来源合计');
  expect(within(ledger).getByText('≈ $28.00')).toBeTruthy();
  expect(within(ledger).getByText(/15,500 Token/)).toBeTruthy();
  expect(within(ledger).getByText('Codex 旧线程（切换引擎后留下）')).toBeTruthy();
  expect(within(ledger).getByText(/500 Token 暂无可靠价格/)).toBeTruthy();
  const dialog = screen.getByRole('dialog');
  expect(within(dialog).getByText('≈ $3.00')).toBeTruthy();
  expect(within(dialog).getByText('默认模型').parentElement?.textContent).toContain('未计价');
});

it('merges surcharge tiers when a tool filter rebuilds the model rows', () => {
  const tokens = { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 1000, billing: { long: { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0 } } };
  const session = (id: string) => ({ ...samplePayload.sessions[0], sessionId: id, totals: tokens,
    modelUsage: [{ ...samplePayload.sessions[0].modelUsage![0], tokens, reportedTokens: tokens }] });
  const rates = { input: 1e-3, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 };
  render(<ModelUsageOverview data={{ sessions: [session('a'), session('b')], pricing: { currency: 'USD', basis: 'api-list-price', source: 'test',
    sourceUrl: 'https://example.invalid', origin: 'bundled', updatedAt: 1, error: null,
    models: { 'gpt-6.2-sol': { model: 'gpt-6.2-sol', matchedKey: 'gpt-6.2-sol', match: 'exact', provider: 'openai', ...rates, longContextAbove: 1, tiers: { long: { ...rates, input: 2e-3 } } } } } }} />);
  fireEvent.change(screen.getByLabelText('按工具筛选模型统计'), { target: { value: 'codex' } });
  expect(within(screen.getByLabelText('全部模型用量与速度统计')).getAllByText('$4.00').length).toBeGreaterThan(0);
});
