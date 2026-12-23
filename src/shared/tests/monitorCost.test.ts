import { describe, expect, it } from 'vitest';

import type { MonitorModelPrice, MonitorPricing } from '@/shared/types';
import {
  computeMonitorTokenCost,
  describeMonitorCost,
  describeMonitorSupplement,
  formatMonitorLedgerUsd,
  formatMonitorUsd,
  sumMonitorLedger,
  summarizeMonitorCost,
  summarizeMonitorSessionCost,
} from '@/shared/utils';

const opus: MonitorModelPrice = {
  model: 'claude-opus-5-5', matchedKey: 'claude-opus-5-5', match: 'exact', provider: 'anthropic',
  input: 4e-6, output: 2e-5, cacheRead: 2e-7, cacheWrite: 5e-6, cacheWrite1h: 8e-6,
};
const pricing: MonitorPricing = {
  currency: 'USD', basis: 'api-list-price', source: 'test', sourceUrl: 'https://example.invalid',
  origin: 'bundled', updatedAt: 1, error: null,
  models: { 'claude-opus-5-5': opus, 'gpt-oss-120b-medium': null },
};
const carbonAlias: MonitorModelPrice = {
  model: 'gemini-pro-orchestrator', matchedKey: 'gemini/gemini-4-carbon', match: 'alias', provider: 'gemini',
  input: 2e-6, output: 1.2e-5, cacheRead: 2e-7, cacheWrite: 2e-6, cacheWrite1h: 2e-6,
};

describe('monitor cost helpers', () => {
  it('prices disjoint buckets once and bills 1-hour cache writes at their own rate', () => {
    const cost = computeMonitorTokenCost(
      { input: 1_000_000, output: 100_000, cacheRead: 10_000_000, cacheWrite: 1_000_000, cacheWrite1h: 600_000, reasoning: 50_000, total: 12_100_000 },
      opus,
    );
    expect(cost?.input).toBeCloseTo(4);
    expect(cost?.output).toBeCloseTo(2); // reasoning is inside output, not billed again
    expect(cost?.cacheRead).toBeCloseTo(2);
    expect(cost?.cacheWrite).toBeCloseTo(400_000 * 5e-6 + 600_000 * 8e-6);
    expect(cost?.total).toBeCloseTo(4 + 2 + 2 + 6.8);
    expect(computeMonitorTokenCost({ input: 10, total: 10 }, null)).toBeNull();
  });

  it('bills tokens of a surcharge tier at that tier only, and ignores tiers without a price', () => {
    const long = { input: 8e-6, output: 4e-5, cacheRead: 4e-7, cacheWrite: 1e-5, cacheWrite1h: 1.6e-5 };
    const billed = { input: 400_000, output: 10_000, cacheRead: 0, cacheWrite: 100_000, cacheWrite1h: 100_000 };
    const cost = computeMonitorTokenCost(
      { input: 1_000_000, output: 100_000, cacheRead: 0, cacheWrite: 100_000, cacheWrite1h: 100_000, total: 1_200_000, billing: { long: billed, unknown: billed } },
      { ...opus, longContextAbove: 200_000, tiers: { long } },
    );
    expect(cost?.input).toBeCloseTo(600_000 * 4e-6 + 400_000 * 8e-6);
    expect(cost?.output).toBeCloseTo(90_000 * 2e-5 + 10_000 * 4e-5);
    expect(cost?.cacheWrite).toBeCloseTo(1.6);
    expect(cost?.total).toBeCloseTo(cost!.input + cost!.output + cost!.cacheWrite);
    expect(describeMonitorCost(cost!, { ...opus, longContextAbove: 200_000, tiers: { long } })).toContain('单次提示词超过 200,000 Token：输入 $8 · 输出 $40');
  });

  it('sums ledger rows and labels supplemental sources', () => {
    const row = { source: 'think-translate', provider: 'api', items: 1200, tokens: 50, usd: 0, unpriced: 50 };
    expect(describeMonitorSupplement(row)).toEqual({ label: '思考翻译', items: '1,200 次调用' });
    expect(describeMonitorSupplement({ ...row, source: 'agy-unlisted', items: 2 }).items).toBe('2 个对话');
    expect(sumMonitorLedger([row, { tokens: 10, usd: 1.5, unpriced: 0 }])).toEqual({ tokens: 60, usd: 1.5, unpriced: 50 });
    expect(formatMonitorLedgerUsd(row)).toBe('未计价');
    expect(formatMonitorLedgerUsd({ tokens: 0, usd: 0, unpriced: 0 })).toBe('$0.00');
  });

  it('keeps unpriced models out of the total and lists them', () => {
    const summary = summarizeMonitorCost([
      { model: 'claude-opus-5-5', tokens: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 1_000_000 } },
      { model: 'gpt-oss-120b-medium', tokens: { input: 500, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 500 } },
      { model: '__unattributed', tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0 } },
    ], pricing);
    expect(summary.cost.total).toBeCloseTo(4);
    expect(summary.pricedTokens).toBe(1_000_000);
    expect(summary.unpricedTokens).toBe(500);
    expect(summary.unpricedModels).toEqual(['gpt-oss-120b-medium']);
    expect(summary.normalized).toBe(false);
    expect(summary.aliased).toBe(false);
  });

  it('flags older AGY route IDs priced through their upstream Gemini 4 alias', () => {
    const summary = summarizeMonitorCost([
      { model: 'gemini-pro-orchestrator', tokens: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 1_000_000 } },
    ], { ...pricing, models: { 'gemini-pro-orchestrator': carbonAlias } });
    expect(summary.cost.total).toBeCloseTo(2);
    expect(summary.unpricedModels).toEqual([]);
    expect(summary.aliased).toBe(true);
    const text = describeMonitorCost({ input: 2, output: 0, cacheRead: 0, cacheWrite: 0, total: 2 }, carbonAlias);
    expect(text).toContain('价格来源：gemini/gemini-4-carbon（AGY 旧路由 ID');
  });

  it('falls back to the reported model when a session has no per-model rows', () => {
    const summary = summarizeMonitorSessionCost({
      totals: { input: 0, output: 1_000_000, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 1_000_000 },
      reportedModels: ['claude-opus-5-5'],
      configuredModel: 'opus',
    }, pricing);
    expect(summary?.cost.total).toBeCloseTo(20);
    expect(summarizeMonitorSessionCost({ totals: null }, pricing)).toBeNull();
    expect(summarizeMonitorSessionCost({ totals: { total: 1 } }, undefined)).toBeNull();
  });

  it('formats amounts and explains the price source', () => {
    expect(formatMonitorUsd(0)).toBe('$0.00');
    expect(formatMonitorUsd(0.004)).toBe('<$0.01');
    expect(formatMonitorUsd(0.1234)).toBe('$0.123');
    expect(formatMonitorUsd(1.005)).toBe('$1.01');
    expect(formatMonitorUsd(0.1235)).toBe('$0.124');
    expect(formatMonitorUsd(12.345)).toBe('$12.35');
    expect(formatMonitorUsd(12345.6)).toBe('$12,346');
    const text = describeMonitorCost({ input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0.25, total: 3.75 }, opus);
    expect(text).toContain('输出 $2.00');
    expect(text).toContain('缓存写 $5（1 小时 $8）');
    expect(text).toContain('claude-opus-5-5');
    const grouped = describeMonitorCost(
      { input: 1250, output: 0, cacheRead: 0, cacheWrite: 0, total: 1250 },
      { ...opus, input: 1.25e-3 },
    );
    expect(grouped).toContain('输入 $1,250');
  });
});
