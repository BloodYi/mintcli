import type { MonitorCostSummary, MonitorPricing } from '@/shared/types';

const ORIGIN_LABEL: Record<MonitorPricing['origin'], string> = {
  live: '今日在线更新',
  cache: '本地缓存',
  bundled: '内置快照',
  none: '不可用',
};

/**
 * Used by the model overview and the session inspector to state how monitor costs are derived:
 * API list prices, not a bill, plus catalog freshness and any models left unpriced.
 */
export function MonitorPricingNote({ pricing, summary }: { pricing: MonitorPricing; summary?: MonitorCostSummary | null }) {
  const updated = pricing.updatedAt ? new Date(pricing.updatedAt).toLocaleDateString() : '未知日期';
  const unpriced = summary?.unpricedModels.map(model => (model === '__unattributed' ? '未标注模型' : model)) ?? [];
  return (
    <p className="mb-2.5 text-[11px] leading-relaxed text-muted-foreground">
      费用按各家官方 API 标价折算（美元，非账单）：输入、输出（含推理）、缓存读、缓存写分别计价，Claude 缓存写区分 5 分钟 / 1 小时档，超长提示词和返回中标明的 Fast / Priority 档按各自标价计；订阅账号与 AGY 实际不按此扣费。
      价格表：
      <a href={pricing.sourceUrl} target="_blank" rel="noopener noreferrer" className="underline">LiteLLM</a>
      （{ORIGIN_LABEL[pricing.origin]} · {updated}）
      {pricing.error ? ` · ${pricing.error}` : ''}
      {summary?.normalized ? ' · 带强度后缀的模型按基础型号计价' : ''}
      {summary?.aliased ? ' · AGY 旧路由 ID 按上游别名对应的 Gemini 4 型号计价' : ''}
      {unpriced.length > 0 ? ` · 未计价：${unpriced.join('、')}` : ''}
    </p>
  );
}
