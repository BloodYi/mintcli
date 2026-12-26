import { useMemo, useState } from 'react';
import type {
  MonitorGlobalModelUsage,
  MonitorModelAttributionSource,
  MonitorSessionsPayload,
  MonitorTokens,
} from '@/shared/types';
import {
  computeMonitorTokenCost,
  describeMonitorCost,
  formatMonitorDuration,
  formatMonitorSharePercent,
  formatMonitorUsd,
  formatTokenSpeed,
  summarizeMonitorCost,
} from '@/shared/utils';
import { MonitorPricingNote } from '@/modules/token-monitor/MonitorPricingNote';

const UNATTRIBUTED_MODEL = '__unattributed';

type SortMode = 'tokens' | 'cost' | 'speed' | 'output' | 'sessions';
type ScopeMode = 'all' | 'reported';

function emptyTokens(): MonitorTokens {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0 };
}

function addTokens(target: MonitorTokens, delta: Partial<MonitorTokens> | null | undefined): void {
  if (!delta) return;
  target.input += Number(delta.input) || 0;
  target.output += Number(delta.output) || 0;
  target.cacheRead += Number(delta.cacheRead) || 0;
  target.cacheWrite += Number(delta.cacheWrite) || 0;
  target.reasoning += Number(delta.reasoning) || 0;
  target.total += Number(delta.total) || 0;
  // 1-hour cache writes are a billed subset of cacheWrite; keep them for cost estimates.
  const write1h = Number(delta.cacheWrite1h) || 0;
  if (write1h > 0) target.cacheWrite1h = (target.cacheWrite1h || 0) + write1h;
  // Surcharge tiers are subsets too; without them a merged row would be priced at the standard rate.
  for (const [tier, tokens] of Object.entries(delta.billing ?? {})) {
    const billing = (target.billing ??= {});
    const sum = (billing[tier] ??= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    for (const key of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) sum[key] += tokens[key];
    if (tokens.cacheWrite1h) sum.cacheWrite1h = (sum.cacheWrite1h ?? 0) + tokens.cacheWrite1h;
  }
}

function computeSpeed(timedOutput: number, timedDurationMs: number): number | null {
  if (timedDurationMs <= 0 || timedOutput <= 0) return null;
  return Math.round(((timedOutput * 1000) / timedDurationMs) * 10) / 10;
}

function providerLabel(provider: string): string {
  if (provider === 'antigravity') return 'AGY';
  if (provider === 'codex') return 'Codex';
  if (provider === 'claude') return 'Claude';
  if (provider === 'cursor') return 'Cursor';
  if (provider === 'opencode') return 'OpenCode';
  return provider;
}

function sourceBadge(source: MonitorModelAttributionSource): { text: string; className: string } {
  if (source === 'reported') {
    return {
      text: '真实返回',
      className: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-400',
    };
  }
  if (source === 'mixed') {
    return {
      text: '含请求记录',
      className: 'bg-amber-500/12 text-amber-700 dark:text-amber-400',
    };
  }
  if (source === 'requested') {
    return {
      text: '请求记录',
      className: 'bg-muted text-muted-foreground',
    };
  }
  return {
    text: '未标注',
    className: 'bg-muted text-muted-foreground',
  };
}

type DerivedModelRow = MonitorGlobalModelUsage & {
  reportedSpeed?: number | null;
};

function computeReportedScopeStats(
  sessions: MonitorSessionsPayload['sessions'],
  providerFilter: string,
): {
  reportedSessionsWithUsage: number;
  reportedTimedOutputTokens: number;
  reportedTimedDurationMs: number;
  reportedByModel: Map<string, { out: number; dur: number }>;
} {
  let reportedSessionsWithUsage = 0;
  let reportedTimedOutputTokens = 0;
  let reportedTimedDurationMs = 0;
  const reportedByModel = new Map<string, { out: number; dur: number }>();

  for (const session of sessions) {
    if (providerFilter && session.provider !== providerFilter) continue;
    if (!session.totals) continue;
    const hasReported = session.modelUsage?.length
      ? session.modelUsage.some(item => item.reportedTokens.total > 0)
      : session.reportedModels.length > 0;
    if (hasReported) reportedSessionsWithUsage += 1;
    if (session.modelUsage?.length) {
      for (const item of session.modelUsage) {
        if (item.reportedTokens.total <= 0 || item.timedOutputTokens <= 0 || item.timedDurationMs <= 0) continue;
        const ratio = item.tokens.total > 0 ? Math.min(1, item.reportedTokens.total / item.tokens.total) : 1;
        const out = Math.round(item.timedOutputTokens * ratio);
        const dur = Math.round(item.timedDurationMs * ratio);
        if (out > 0 && dur > 0) {
          reportedTimedOutputTokens += out;
          reportedTimedDurationMs += dur;
          const prev = reportedByModel.get(item.model) || { out: 0, dur: 0 };
          prev.out += out;
          prev.dur += dur;
          reportedByModel.set(item.model, prev);
        }
      }
    } else if (hasReported) {
      const sOut = Number(session.timedOutputTokens) || 0;
      const sDur = Number(session.timedDurationMs) || 0;
      if (sOut > 0 && sDur > 0) {
        reportedTimedOutputTokens += sOut;
        reportedTimedDurationMs += sDur;
        const rep = session.reportedModels[0];
        if (rep) {
          const prev = reportedByModel.get(rep) || { out: 0, dur: 0 };
          prev.out += sOut;
          prev.dur += sDur;
          reportedByModel.set(rep, prev);
        }
      }
    }
  }
  return { reportedSessionsWithUsage, reportedTimedOutputTokens, reportedTimedDurationMs, reportedByModel };
}

function deriveModelsFromSessions(
  payload: MonitorSessionsPayload,
  providerFilter: string,
): {
  rows: DerivedModelRow[];
  totals: MonitorTokens;
  reportedTotals: MonitorTokens;
  sessionsWithUsage: number;
  reportedSessionsWithUsage: number;
  timedOutputTokens: number;
  timedDurationMs: number;
  speed: number | null;
  reportedTimedDurationMs: number;
  reportedSpeed: number | null;
} {
  const repStats = computeReportedScopeStats(payload.sessions, providerFilter);

  // Fast path: use pre-aggregated server models when viewing all providers and server summary exists.
  if (!providerFilter && payload.models && payload.summary) {
    const rows: DerivedModelRow[] = payload.models.map(row => {
      const rep = repStats.reportedByModel.get(row.model);
      return {
        ...row,
        reportedSpeed: rep ? computeSpeed(rep.out, rep.dur) : row.source === 'reported' ? row.speed : null,
      };
    });
    return {
      rows,
      totals: payload.summary.tokens,
      reportedTotals: payload.summary.reportedTokens,
      sessionsWithUsage: payload.summary.sessionsWithUsage,
      reportedSessionsWithUsage: repStats.reportedSessionsWithUsage,
      timedOutputTokens: payload.summary.timedOutputTokens,
      timedDurationMs: payload.summary.timedDurationMs,
      speed: payload.summary.speed,
      reportedTimedDurationMs: repStats.reportedTimedDurationMs,
      reportedSpeed: computeSpeed(repStats.reportedTimedOutputTokens, repStats.reportedTimedDurationMs),
    };
  }

  const totals = emptyTokens();
  const reportedTotals = emptyTokens();
  let sessionsWithUsage = 0;
  let timedOutputTokens = 0;
  let timedDurationMs = 0;
  const map = new Map<
    string,
    {
      model: string;
      providers: Set<string>;
      hasReported: boolean;
      hasRequested: boolean;
      unattributed: boolean;
      tokens: MonitorTokens;
      reportedTokens: MonitorTokens;
      sessionCount: number;
      reportedSessionCount: number;
      turnCount: number;
      timedOutputTokens: number;
      timedDurationMs: number;
    }
  >();

  for (const session of payload.sessions) {
    if (providerFilter && session.provider !== providerFilter) continue;
    const sOut = Number(session.timedOutputTokens) || 0;
    const sDur = Number(session.timedDurationMs) || 0;
    if (sOut > 0 && sDur > 0) {
      timedOutputTokens += sOut;
      timedDurationMs += sDur;
    }
    if (!session.totals) continue;
    sessionsWithUsage += 1;
    addTokens(totals, session.totals);

    if (session.modelUsage?.length) {
      for (const item of session.modelUsage) {
        let bucket = map.get(item.model);
        if (!bucket) {
          bucket = {
            model: item.model,
            providers: new Set(),
            hasReported: false,
            hasRequested: false,
            unattributed: item.model === UNATTRIBUTED_MODEL,
            tokens: emptyTokens(),
            reportedTokens: emptyTokens(),
            sessionCount: 0,
            reportedSessionCount: 0,
            turnCount: 0,
            timedOutputTokens: 0,
            timedDurationMs: 0,
          };
          map.set(item.model, bucket);
        }
        bucket.providers.add(session.provider);
        bucket.sessionCount += 1;
        bucket.turnCount += item.turnCount;
        bucket.timedOutputTokens += item.timedOutputTokens;
        bucket.timedDurationMs += item.timedDurationMs;
        addTokens(bucket.tokens, item.tokens);
        addTokens(bucket.reportedTokens, item.reportedTokens);
        addTokens(reportedTotals, item.reportedTokens);
        if (item.source === 'reported') {
          bucket.hasReported = true;
          bucket.reportedSessionCount += 1;
        } else if (item.source === 'mixed') {
          bucket.hasReported = true;
          bucket.hasRequested = true;
          if (item.reportedTokens.total > 0) bucket.reportedSessionCount += 1;
        } else if (item.source === 'requested') {
          bucket.hasRequested = true;
        } else {
          bucket.unattributed = true;
        }
      }
    } else {
      // Fallback when mocked history rows omit per-session `modelUsage`.
      const rep = session.reportedModels[0] || null;
      const rec = session.recordedModels[0] || session.configuredModel || null;
      const key = rep || rec || UNATTRIBUTED_MODEL;
      let bucket = map.get(key);
      if (!bucket) {
        bucket = {
          model: key,
          providers: new Set(),
          hasReported: false,
          hasRequested: false,
          unattributed: key === UNATTRIBUTED_MODEL,
          tokens: emptyTokens(),
          reportedTokens: emptyTokens(),
          sessionCount: 0,
          reportedSessionCount: 0,
          turnCount: 0,
          timedOutputTokens: 0,
          timedDurationMs: 0,
        };
        map.set(key, bucket);
      }
      bucket.providers.add(session.provider);
      bucket.sessionCount += 1;
      addTokens(bucket.tokens, session.totals);
      if (rep) {
        bucket.hasReported = true;
        bucket.reportedSessionCount += 1;
        addTokens(bucket.reportedTokens, session.totals);
        addTokens(reportedTotals, session.totals);
      } else if (rec) {
        bucket.hasRequested = true;
      } else {
        bucket.unattributed = true;
      }
    }
  }

  const rows: DerivedModelRow[] = [...map.values()]
    .filter(b => b.tokens.total > 0 || b.timedDurationMs > 0)
    .map(b => {
      const source: MonitorModelAttributionSource =
        b.unattributed || b.model === UNATTRIBUTED_MODEL
          ? 'unattributed'
          : b.hasReported && b.hasRequested
            ? 'mixed'
            : b.hasReported
              ? 'reported'
              : 'requested';
      const overallSpeed = computeSpeed(b.timedOutputTokens, b.timedDurationMs);
      const rep = repStats.reportedByModel.get(b.model);
      return {
        model: b.model,
        providers: [...b.providers].sort(),
        source,
        tokens: b.tokens,
        reportedTokens: b.reportedTokens,
        sessionCount: b.sessionCount,
        reportedSessionCount: b.reportedSessionCount,
        turnCount: b.turnCount,
        timedOutputTokens: b.timedOutputTokens,
        timedDurationMs: b.timedDurationMs,
        speed: overallSpeed,
        reportedSpeed: rep ? computeSpeed(rep.out, rep.dur) : source === 'reported' ? overallSpeed : null,
        share: totals.total > 0 ? b.tokens.total / totals.total : 0,
      };
    });

  return {
    rows,
    totals,
    reportedTotals,
    sessionsWithUsage,
    reportedSessionsWithUsage: repStats.reportedSessionsWithUsage,
    timedOutputTokens,
    timedDurationMs,
    speed: computeSpeed(timedOutputTokens, timedDurationMs),
    reportedTimedDurationMs: repStats.reportedTimedDurationMs,
    reportedSpeed: computeSpeed(repStats.reportedTimedOutputTokens, repStats.reportedTimedDurationMs),
  };
}

/**
 * Used by the Token Monitor dialog to display cross-session token totals and tok/s speed per model.
 * Stitches model attribution ranking & tok/s speed presentation from Javis603/token-monitor and Javis603/tokscale.
 */
export function ModelUsageOverview({ data }: { data: MonitorSessionsPayload | null }) {
  // Narrows the global model leaderboard to one provider without re-polling the backend.
  const [provider, setProvider] = useState('');
  // Lets the user switch between full model attribution and strictly response-reported model evidence.
  const [scope, setScope] = useState<ScopeMode>('all');
  // Controls ranking order across total tokens, generation speed (tok/s), output tokens, or session count.
  const [sortBy, setSortBy] = useState<SortMode>('tokens');
  // Narrows the displayed model rows within the selected tool and attribution scope.
  const [query, setQuery] = useState('');

  const providers = useMemo(
    () => [...new Set(data?.sessions.map(session => session.provider) || [])].sort(),
    [data],
  );

  const computed = useMemo(() => {
    if (!data) return null;
    const base = deriveModelsFromSessions(data, provider);
    const activeTotals = scope === 'reported' ? base.reportedTotals : base.totals;
    const denominator = activeTotals.total;

    const projected = base.rows
      .map(row => {
        const activeTokens = scope === 'reported' ? row.reportedTokens : row.tokens;
        const activeSessions = scope === 'reported' ? row.reportedSessionCount : row.sessionCount;
        const activeSource: MonitorModelAttributionSource =
          scope === 'reported' ? 'reported' : row.source;
        const activeSpeed = scope === 'reported' ? (row.reportedSpeed ?? null) : row.speed;
        const price = data.pricing?.models[row.model] ?? null;
        return {
          ...row,
          price,
          cost: computeMonitorTokenCost(activeTokens, price),
          speed: activeSpeed,
          displayName: row.model === UNATTRIBUTED_MODEL ? '未标注模型' : row.model,
          activeTokens,
          activeSessions,
          activeSource,
          activeShare: denominator > 0 ? activeTokens.total / denominator : 0,
        };
      })
      .filter(row =>
        scope === 'reported'
          ? row.model !== UNATTRIBUTED_MODEL && row.activeTokens.total > 0
          : row.activeTokens.total > 0 || (row.speed !== null && row.speed > 0),
      );

    projected.sort((left, right) => {
      if (left.model === UNATTRIBUTED_MODEL && right.model !== UNATTRIBUTED_MODEL) return 1;
      if (right.model === UNATTRIBUTED_MODEL && left.model !== UNATTRIBUTED_MODEL) return -1;
      if (sortBy === 'speed') {
        const diff = (right.speed ?? -1) - (left.speed ?? -1);
        if (diff !== 0) return diff;
      } else if (sortBy === 'cost') {
        // Unpriced models sort after every priced one, including $0 rows.
        const diff = (right.cost?.total ?? -1) - (left.cost?.total ?? -1);
        if (diff !== 0) return diff;
      } else if (sortBy === 'output') {
        const diff = right.activeTokens.output - left.activeTokens.output;
        if (diff !== 0) return diff;
      } else if (sortBy === 'sessions') {
        const diff = right.activeSessions - left.activeSessions;
        if (diff !== 0) return diff;
      }
      return (
        right.activeTokens.total - left.activeTokens.total ||
        left.model.localeCompare(right.model)
      );
    });

    const maxMetric = projected.reduce((max, row) => {
      const val =
        sortBy === 'speed'
          ? row.speed ?? 0
          : sortBy === 'cost'
            ? row.cost?.total ?? 0
            : sortBy === 'output'
            ? row.activeTokens.output
            : sortBy === 'sessions'
              ? row.activeSessions
              : row.activeTokens.total;
      return Math.max(max, val);
    }, 0);

    // Cost follows the selected tool and attribution scope, before the text search narrows the list.
    const costSummary = summarizeMonitorCost(
      projected.map(row => ({ model: row.model, tokens: row.activeTokens })),
      data.pricing,
    );

    return {
      rows: projected,
      costSummary,
      totals: activeTotals,
      sessionsWithUsage: scope === 'reported' ? base.reportedSessionsWithUsage : base.sessionsWithUsage,
      speed: scope === 'reported' ? base.reportedSpeed : base.speed,
      timedDurationMs: scope === 'reported' ? base.reportedTimedDurationMs : base.timedDurationMs,
      maxMetric,
      namedModelCount: projected.filter(row => row.model !== UNATTRIBUTED_MODEL).length,
    };
  }, [data, provider, scope, sortBy]);
  const pricing = data?.pricing ?? null;

  if (!data || !computed || (computed.rows.length === 0 && data.sessions.length === 0)) {
    return null;
  }

  const globalSpeedLabel = formatTokenSpeed(computed.speed);
  const globalDurationLabel = formatMonitorDuration(computed.timedDurationMs);
  const search = query.trim().toLowerCase();
  const visibleRows = search
    ? computed.rows.filter(row => row.displayName.toLowerCase().includes(search))
    : computed.rows;

  return (
    <details open className="my-3 rounded-lg border border-border bg-muted/15 p-3" aria-label="全部模型用量与速度统计">
      <summary className="cursor-pointer select-none text-sm font-medium">
        全部模型 Token 用量与速度（{computed.namedModelCount} 个模型 · 总计 {computed.totals.total.toLocaleString()}
        {pricing ? ` · ≈ ${formatMonitorUsd(computed.costSummary.cost.total)}` : ''}
        {globalSpeedLabel ? ` · ⚡ ${globalSpeedLabel}` : ''}）
      </summary>
      <p className="my-2 text-xs text-muted-foreground">
        汇总全部历史会话（含归档）各模型的累计 Token 消耗与平均输出生成速度（排除本地工具等待耗时；AGY 沿用原生单会话快照口径不重复累加）。
      </p>

      <div className="mb-3 grid grid-cols-2 gap-2 sm:grid-cols-5">
        {pricing && (
          <div
            className="col-span-2 min-w-0 rounded-lg border border-amber-500/30 bg-amber-500/5 p-2.5 sm:col-span-1"
            title={describeMonitorCost(computed.costSummary.cost)}
          >
            <div className="text-[11px] text-muted-foreground">API 等价费用</div>
            <div className="mt-0.5 truncate font-mono text-sm font-semibold text-amber-700 dark:text-amber-400">
              {formatMonitorUsd(computed.costSummary.cost.total)}
            </div>
            <div className="truncate text-[11px] text-muted-foreground">
              {computed.costSummary.unpricedTokens > 0
                ? `未计价 ${computed.costSummary.unpricedTokens.toLocaleString()} Token`
                : `缓存读 ${formatMonitorUsd(computed.costSummary.cost.cacheRead)}`}
            </div>
          </div>
        )}
        <div className="min-w-0 rounded-lg border border-border bg-background/80 p-2.5">
          <div className="text-[11px] text-muted-foreground">全部模型总计</div>
          <div className="mt-0.5 truncate font-mono text-sm font-semibold">
            {computed.totals.total.toLocaleString()}
          </div>
          <div className="truncate text-[11px] text-muted-foreground">
            {computed.sessionsWithUsage} 个有记录会话
          </div>
        </div>
        <div className="min-w-0 rounded-lg border border-border bg-background/80 p-2.5">
          <div className="text-[11px] text-muted-foreground">原始输入 / 缓存读</div>
          <div className="mt-0.5 truncate font-mono text-sm font-semibold">
            {computed.totals.input.toLocaleString()}
          </div>
          <div className="truncate font-mono text-[11px] text-muted-foreground">
            缓存 {computed.totals.cacheRead.toLocaleString()}
          </div>
        </div>
        <div className="min-w-0 rounded-lg border border-border bg-background/80 p-2.5">
          <div className="text-[11px] text-muted-foreground">累计输出</div>
          <div className="mt-0.5 truncate font-mono text-sm font-semibold">
            {computed.totals.output.toLocaleString()}
          </div>
          <div className="truncate font-mono text-[11px] text-muted-foreground">
            {provider === 'claude' && !computed.totals.reasoning ? '推理未单独汇总' : '已统计推理 ' + computed.totals.reasoning.toLocaleString()}
          </div>
        </div>
        <div className="min-w-0 rounded-lg border border-border bg-background/80 p-2.5">
          <div className="text-[11px] text-muted-foreground">平均输出速度</div>
          <div className="mt-0.5 truncate font-mono text-sm font-semibold text-emerald-600 dark:text-emerald-400">
            {globalSpeedLabel || '未记录耗时'}
          </div>
          <div className="truncate text-[11px] text-muted-foreground">
            {globalDurationLabel ? `有效计时 ${globalDurationLabel}` : '历史记录无计时'}
          </div>
        </div>
      </div>

      <div className="mb-2.5 flex flex-wrap items-center gap-2">
        <label className="flex min-w-0 flex-[1_1_8.5rem] items-center gap-1.5 text-xs">
          <span className="shrink-0 text-muted-foreground">工具</span>
          <select
            aria-label="按工具筛选模型统计"
            value={provider}
            onChange={event => setProvider(event.target.value)}
            className="min-w-0 flex-1 rounded border border-border bg-background px-2 py-1.5 text-xs"
          >
            <option value="">全部工具</option>
            {providers.map(value => (
              <option key={value} value={value}>
                {providerLabel(value)}
              </option>
            ))}
          </select>
        </label>
        <label className="flex min-w-0 flex-[1_1_10rem] items-center gap-1.5 text-xs">
          <span className="shrink-0 text-muted-foreground">口径</span>
          <select
            aria-label="模型归因口径"
            value={scope}
            onChange={event => setScope(event.target.value as ScopeMode)}
            className="min-w-0 flex-1 rounded border border-border bg-background px-2 py-1.5 text-xs"
          >
            <option value="all">全部归因（优先真实返回）</option>
            <option value="reported">仅真实返回模型</option>
          </select>
        </label>
        <label className="flex min-w-0 flex-[1_1_9rem] items-center gap-1.5 text-xs">
          <span className="shrink-0 text-muted-foreground">排序</span>
          <select
            aria-label="模型统计排序"
            value={sortBy}
            onChange={event => setSortBy(event.target.value as SortMode)}
            className="min-w-0 flex-1 rounded border border-border bg-background px-2 py-1.5 text-xs"
          >
            <option value="tokens">总 Token 最多</option>
            {pricing && <option value="cost">等价费用最高</option>}
            <option value="speed">输出速度最快 (tok/s)</option>
            <option value="output">输出 Token 最多</option>
            <option value="sessions">会话数最多</option>
          </select>
        </label>
      </div>

      {pricing && <MonitorPricingNote pricing={pricing} summary={computed.costSummary} />}

      <input
        type="search"
        aria-label="搜索模型用量"
        placeholder="搜索模型名称"
        value={query}
        onChange={event => setQuery(event.target.value)}
        className="mb-2.5 w-full rounded border border-border bg-background px-2 py-1.5 text-xs"
      />
      <div className="max-h-64 space-y-2 overflow-y-auto pr-0.5">
        {visibleRows.map(row => {
          const badge = sourceBadge(row.activeSource);
          const speedText = formatTokenSpeed(row.speed);
          const metricVal =
            sortBy === 'speed'
              ? row.speed ?? 0
              : sortBy === 'cost'
                ? row.cost?.total ?? 0
                : sortBy === 'output'
                ? row.activeTokens.output
                : sortBy === 'sessions'
                  ? row.activeSessions
                  : row.activeTokens.total;
          const barWidth =
            computed.maxMetric > 0
              ? Math.max(2, Math.round((metricVal / computed.maxMetric) * 100))
              : 0;
          return (
            <div
              key={row.model}
              className="rounded-lg border border-border/80 bg-background p-2.5 text-xs"
            >
              <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
                <div className="flex min-w-0 flex-auto flex-wrap items-center gap-1.5">
                  <span className="min-w-0 break-words font-mono font-semibold text-foreground">
                    {row.displayName}
                  </span>
                  <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] ${badge.className}`}>
                    {badge.text}
                  </span>
                  <span className="min-w-0 break-words text-[11px] text-muted-foreground">
                    {row.providers.map(providerLabel).join(' / ')}
                  </span>
                </div>
                <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1 font-mono">
                  {speedText && (
                    <span className="rounded bg-emerald-500/10 px-1.5 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                      ⚡ {speedText}
                    </span>
                  )}
                  {pricing && (
                    <span
                      className={row.cost ? 'font-semibold text-amber-700 dark:text-amber-400' : 'text-[11px] text-muted-foreground'}
                      title={row.cost ? describeMonitorCost(row.cost, row.price) : '价格表中没有此模型，未计入费用'}
                    >
                      {row.cost ? formatMonitorUsd(row.cost.total) : '未计价'}
                    </span>
                  )}
                  <span className="font-semibold text-foreground">
                    {row.activeTokens.total.toLocaleString()}
                  </span>
                  <span className="text-[11px] text-muted-foreground">
                    {formatMonitorSharePercent(row.activeShare)}
                  </span>
                </div>
              </div>
              <div className="my-1.5 h-1.5 w-full overflow-hidden rounded-full bg-muted">
                <div
                  className="h-full rounded-full bg-emerald-500/75 transition-all"
                  style={{ width: `${barWidth}%` }}
                />
              </div>
              <div className="flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-[11px] text-muted-foreground">
                <span>输入 {row.activeTokens.input.toLocaleString()}</span>
                <span>输出 {row.activeTokens.output.toLocaleString()}</span>
                {row.activeTokens.cacheRead > 0 && (
                  <span>缓存读 {row.activeTokens.cacheRead.toLocaleString()}</span>
                )}
                {row.activeTokens.cacheWrite > 0 && (
                  <span>缓存写 {row.activeTokens.cacheWrite.toLocaleString()}</span>
                )}
                <span>{row.activeSessions} 会话</span>
              </div>
            </div>
          );
        })}
        {visibleRows.length === 0 && (
          <p role="status" className="py-2 text-xs text-muted-foreground">当前筛选条件下暂无匹配的模型用量记录。</p>
        )}
      </div>
    </details>
  );
}
