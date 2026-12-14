import { ModelUsageOverview } from '@/modules/token-monitor/ModelUsageOverview';
import { ReplyModelProvider } from '@/modules/token-monitor/ReplyModels';
import { MonitorUpdater } from '@/modules/token-monitor/MonitorUpdater';
import { SessionHistory } from '@/modules/token-monitor/SessionHistory';
import { ThinkTranslateOverview } from '@/modules/token-monitor/ThinkTranslateOverview';
import { MonitorPricingNote } from '@/modules/token-monitor/MonitorPricingNote';
import { createContext, useContext, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { Activity, X } from 'lucide-react';
import { api, readApiJson } from '@/shared/api';
import type {
  MonitorCostSummary,
  MonitorPricing,
  MonitorSessionModelUsage,
  MonitorSessionsPayload,
  MonitorTokens,
} from '@/shared/types';
import { Dialog, DialogContent, DialogTitle } from '@/shared/ui';
import {
  computeMonitorTokenCost,
  describeMonitorCost,
  formatMonitorDuration,
  formatMonitorSharePercent,
  formatMonitorUsd,
  formatTokenSpeed,
  summarizeMonitorSessionCost,
} from '@/shared/utils';

type MonitorUsageRow = {
  kind?: string;
  newInputTokens?: number | null;
  reasoningTokens?: number | null;
  timestamp: string | number;
  tokens: MonitorTokens;
  model?: string | null;
  requestedModel?: string | null;
  durationMs?: number | null;
  tokensPerSec?: number | null;
};

/** Server snapshot for one session; configured and returned model identities remain separate. */
export type MonitorSnapshot = {
  cacheReadShare?: number | null;
  reasoningTokens?: number | null;
  sessionId: string;
  provider: string;
  configuredModel: string | null;
  returnedModel: string | null;
  checkedAt: number;
  recordedModels?: string[];
  reportedModels?: string[];
  status: string;
  reason?: string;
  limited: boolean;
  totals: MonitorTokens | null;
  totalsScope?: string;
  speed?: number | null;
  latestSpeed?: number | null;
  timedOutputTokens?: number;
  timedDurationMs?: number;
  modelUsage?: MonitorSessionModelUsage[];
  /** API list prices for this session's models (cost estimates are derived client-side). */
  pricing?: MonitorPricing;
  usageNote?: string;
  alerts: string[];
  replies: { id: string; timestamp: string; model: string | null; content: string; raw: Record<string, unknown>; truncated: boolean }[];
  usage: MonitorUsageRow[];
};

/**
 * Cached upstream release check; unavailable is distinct from no update.
 * `parserChanged` is null when the server cannot prove the bundled parser inputs are unchanged.
 */
type MonitorUpdate = {
  checkedAt: number; installedVersion: string; latestVersion: string | null; updateAvailable: boolean; status: string; url: string;
  parserChanged?: boolean | null; parserChangedFiles?: string[];
};

// Only releases that change (or may change) the bundled parser warrant the reminder dot.
const updateNeedsReminder = (update: MonitorUpdate | null) =>
  Boolean(update && (update.status === 'unavailable' || update.updateAvailable && update.parserChanged !== false));

function releaseStatusText(update: MonitorUpdate) {
  if (update.status !== 'ok') return '上游版本检查暂不可用，稍后自动重试';
  if (!update.updateAvailable) return `上游版本已检查：${update.latestVersion}`;
  if (update.parserChanged === false) return `上游新版本 ${update.latestVersion} 未改动本适配器使用的解析器文件，不提醒；可选更新版本记录`;
  if (update.parserChanged) return `发现上游新版本 ${update.latestVersion}，解析器有 ${update.parserChangedFiles?.length ?? 0} 个文件变化，可更新适配器并检查接口兼容性`;
  return `发现上游新版本 ${update.latestVersion}，暂无法确认解析器是否变化，可更新适配器并检查接口兼容性`;
}

type MonitorContextValue = { open: boolean; toggle: () => void; snapshot: MonitorSnapshot | null; warning: boolean; stale: string | null };
const MonitorContext = createContext<MonitorContextValue | null>(null);

/** Exposes live session token monitor telemetry (tok/s, cache, breakdown) to composer widgets. */
export function useTokenMonitor(): MonitorContextValue | null {
  return useContext(MonitorContext);
}
const compactTokenCount = new Intl.NumberFormat(undefined, {
  notation: 'compact',
  maximumFractionDigits: 1,
});

function TokenCounts({ tokens, native = false, reasoning, count }: {
  tokens: MonitorTokens;
  native?: boolean;
  reasoning?: number | null;
  count: (value: number) => string;
}) {
  return <dl className="grid grid-cols-2 gap-2 sm:grid-cols-3" aria-label="token 统计">
    {([['总计', tokens.total], [native ? '输入（原生）' : '输入（未缓存）', tokens.input], [native ? '输出（原生）' : '输出（含推理）', tokens.output], ['缓存读取', tokens.cacheRead], ['缓存写入', tokens.cacheWrite], [native ? '推理（原生）' : '推理（输出子集）', reasoning === undefined ? tokens.reasoning : reasoning]] as const).map(([label, value]) => <div key={label} className="rounded-lg border border-border bg-muted/30 p-3"><dt className="text-xs text-muted-foreground">{label}</dt><dd className="mt-1 font-mono text-lg">{value === null ? '未单独上报' : count(value)}</dd></div>)}
  </dl>;
}

function SessionCost({ summary, pricing }: { summary: MonitorCostSummary; pricing: MonitorPricing }) {
  const { cost } = summary;
  return (
    <div className="mt-3 rounded-lg border border-amber-500/30 bg-amber-500/5 p-3" aria-label="本会话 API 等价费用">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="text-xs text-muted-foreground">本会话 API 等价费用</span>
        <span className="font-mono text-lg font-semibold text-amber-700 dark:text-amber-400">{formatMonitorUsd(cost.total)}</span>
      </div>
      <dl className="mt-1.5 flex flex-wrap gap-x-4 gap-y-0.5 font-mono text-[11px] text-muted-foreground">
        {([['输入', cost.input], ['输出', cost.output], ['缓存读', cost.cacheRead], ['缓存写', cost.cacheWrite]] as const).map(([label, value]) => (
          <div key={label} className="flex gap-1.5"><dt>{label}</dt><dd className="text-foreground">{formatMonitorUsd(value)}</dd></div>
        ))}
      </dl>
      <div className="mt-2"><MonitorPricingNote pricing={pricing} summary={summary} /></div>
    </div>
  );
}

function SessionModelBreakdown({ rows, count, pricing }: {
  rows: MonitorSessionModelUsage[];
  count: (value: number) => string;
  pricing?: MonitorPricing;
}) {
  if (!rows.length) return null;
  return (
    <details open={rows.length > 1} className="mt-3 rounded-lg border border-border bg-muted/20 p-3">
      <summary className="cursor-pointer text-xs font-medium">
        本会话各模型用量与速度（{rows.length}）
      </summary>
      <div className="mt-2 space-y-1.5">
        {rows.map(item => {
          const speedLabel = formatTokenSpeed(item.speed);
          const label = item.model === '__unattributed' ? '未标注模型' : item.model;
          const price = pricing?.models[item.model] ?? null;
          const cost = computeMonitorTokenCost(item.tokens, price);
          return (
            <div
              key={item.model}
              className="flex flex-wrap items-center justify-between gap-2 rounded border border-border/70 bg-background px-2.5 py-1.5 text-xs"
            >
              <span className="min-w-0 break-all font-mono font-medium">
                {label}
                {item.source === 'requested' && (
                  <span className="ml-1.5 font-sans text-[11px] text-muted-foreground">（请求记录）</span>
                )}
              </span>
              <span className="flex shrink-0 items-center gap-2 font-mono">
                {speedLabel && (
                  <span className="text-emerald-700 dark:text-emerald-400">⚡ {speedLabel}</span>
                )}
                {pricing && (
                  <span
                    className={cost ? 'text-amber-700 dark:text-amber-400' : 'font-sans text-[11px] text-muted-foreground'}
                    title={cost ? describeMonitorCost(cost, price) : '价格表中没有此模型，未计入费用'}
                  >
                    {cost ? formatMonitorUsd(cost.total) : '未计价'}
                  </span>
                )}
                <span>{count(item.tokens.total)}</span>
                <span className="text-muted-foreground">{formatMonitorSharePercent(item.share)}</span>
              </span>
            </div>
          );
        })}
      </div>
    </details>
  );
}

/** Used by chat, account quotas and plugin tabs to open the same session inspector. */
export function MonitorButton({
  model = false,
  variant = 'compact',
  onBeforeOpen,
}: {
  model?: boolean;
  variant?: 'compact' | 'card';
  onBeforeOpen?: () => void;
}) {
  const monitor = useContext(MonitorContext);
  if (!monitor) return null;
  const speedLabel = formatTokenSpeed(monitor.snapshot?.latestSpeed ?? monitor.snapshot?.speed);
  const handleClick = () => {
    onBeforeOpen?.();
    monitor.toggle();
  };
  if (variant === 'card') {
    const parts = [monitor.snapshot?.returnedModel, speedLabel].filter(Boolean);
    const subtitle = parts.length ? parts.join(' · ') : '用量与真实返回';
    return (
      <button
        type="button"
        aria-label={monitor.stale ? '开关监控窗口 · ' + monitor.stale : '开关监控窗口'}
        aria-haspopup="dialog"
        aria-expanded={monitor.open}
        onClick={handleClick}
        title={monitor.stale || 'Token Monitor'}
        className="flex min-w-0 items-center gap-2.5 rounded-2xl border border-border/55 bg-card/85 px-3 py-2.5 text-left transition-all active:scale-[0.98] hover:bg-muted/50"
      >
        <span
          className={
            monitor.warning
              ? 'relative flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-amber-500/15 text-amber-600 dark:text-amber-400'
              : 'relative flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-emerald-500/12 text-emerald-600 dark:text-emerald-400'
          }
        >
          <Activity className="h-4 w-4" />
          {monitor.warning && (
            <span
              role="status"
              aria-label="监控有提醒"
              className="absolute -right-0.5 -top-0.5 h-2.5 w-2.5 rounded-full bg-amber-500 ring-2 ring-background"
            />
          )}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13px] font-semibold leading-tight text-foreground">监控窗口</span>
          <span className={monitor.stale ? 'mt-0.5 block break-all text-[11px] text-amber-600' : 'mt-0.5 block truncate text-[11px] leading-tight text-muted-foreground'}>{monitor.stale || subtitle}</span>
        </span>
      </button>
    );
  }
  return <button type="button" aria-label={[(model ? '查看真实返回模型与 token' : '开关监控窗口'), monitor.stale].filter(Boolean).join(' · ')} aria-haspopup="dialog" aria-expanded={monitor.open}
    onClick={handleClick} title={monitor.stale || (model ? '查看接口报告的模型、速度、回复与用量' : 'Token Monitor')}
    className="flex h-8 min-w-0 items-center gap-1 rounded-lg border border-border px-2 text-xs hover:bg-muted">
    <Activity className="h-3.5 w-3.5 shrink-0" />
    {/* data-composer-shrink: the chat composer may shorten this label to keep its footer on one row. */}
    {monitor.stale ? (
      <span className="flex min-w-0 items-center gap-1 text-amber-600">
        <span className="shrink-0">{monitor.snapshot ? '已过期' : '读取失败'}</span>
        {monitor.snapshot && <span className="hidden max-w-48 truncate sm:inline">上次返回：{monitor.snapshot.returnedModel || '未报告'}</span>}
      </span>
    ) :
    <span className={model ? 'hidden max-w-32 truncate sm:inline' : ''} data-composer-shrink={model ? '' : undefined}>{model ? (monitor.snapshot?.returnedModel ? '返回：' + monitor.snapshot.returnedModel : '真实返回') : '监控窗口'}</span>}
    {!monitor.stale && model && speedLabel && <span className="hidden shrink-0 font-mono text-[11px] text-emerald-700 dark:text-emerald-400 md:inline">· {speedLabel}</span>}
    {monitor.warning && <span role="status" className="text-amber-600" aria-label="监控有提醒">●</span>}
  </button>;
}

/** Used by plugins to host the same inspector when the chat pane is unmounted. */
export function TokenMonitorPage({ sessionId }: { sessionId?: string | null }) {
  return <TokenMonitorProvider sessionId={sessionId}><div className="grid gap-4 p-6"><h2 className="font-medium">Token Monitor · 真实返回与用量</h2><p className="text-sm text-muted-foreground">查看全部模型与历史会话的 token 用量、生成速度（tok/s），或检查当前会话的回复原文。</p><div><MonitorButton /></div></div></TokenMonitorProvider>;
}

/** Used by ChatInterface to share one polling snapshot and dialog across both monitor entry points. */
export function TokenMonitorProvider({ sessionId, model, children }: { sessionId?: string | null; model?: string; children: ReactNode }) {
  // The user controls visibility without stopping background interface-health reminders.
  const [open, setOpen] = useState(false);
  // Snapshots retain session identity so a slow previous response can never appear in the new chat.
  const [snapshot, setSnapshot] = useState<(MonitorSnapshot & { receivedAt: number }) | null>(null);
  // Errors are tagged by session to keep unrelated chats from inheriting a failure.
  const [error, setError] = useState<{ sessionId: string; message: string } | null>(null);
  // Release metadata is shared by the two launch buttons and the inspector.
  const [update, setUpdate] = useState<MonitorUpdate | null>(null);
  // A manual refresh restarts the serial polling effect and aborts stale reads.
  const [revision, setRevision] = useState(0);
  // The inspector can browse history while retaining the active conversation identity.
  const [selection, setSelection] = useState<{ source: typeof sessionId; id: string } | null>(null);
  // Shares the single SessionHistory `/sessions` poll with ModelUsageOverview while the dialog is open.
  const [historyData, setHistoryData] = useState<MonitorSessionsPayload | null>(null);
  // This display preference applies across inspected sessions while the monitor is mounted.
  const [compactCounts, setCompactCounts] = useState(false);
  const count = (value: number) => compactCounts ? compactTokenCount.format(value) : value.toLocaleString();
  const inspectedId = open && selection && selection.source === sessionId ? selection.id : sessionId;
  useEffect(() => {
    const listener = (event: Event) => {
      const target = (event as CustomEvent<{ sessionId?: string }>).detail?.sessionId;
      if (!target || target === sessionId) setOpen(true);
    };
    window.addEventListener('token-monitor-open', listener);
    return () => window.removeEventListener('token-monitor-open', listener);
  }, [sessionId]);
  useEffect(() => {
    if (!inspectedId) return;
    let cancelled = false; let timer: ReturnType<typeof setTimeout>;
    const controller = new AbortController();
    const poll = async () => {
      try {
        const result = await readApiJson<MonitorSnapshot>(await api.tokenMonitor.snapshot(inspectedId, controller.signal));
        if (!cancelled && result.sessionId === inspectedId) { setSnapshot({ ...result, receivedAt: Date.now() }); setError(null); }
      } catch (reason) {
        if (!cancelled) setError({ sessionId: inspectedId, message: reason instanceof Error ? reason.message : '监控接口读取失败，请检查接口是否需要更新' });
      } finally { if (!cancelled) timer = setTimeout(poll, document.hidden ? 60000 : open ? 3000 : 15000); }
    };
    void poll();
    return () => { cancelled = true; controller.abort(); clearTimeout(timer); };
  }, [inspectedId, open, revision]);
  useEffect(() => {
    let cancelled = false; const controller = new AbortController();
    const check = async () => { try { const result = await readApiJson<MonitorUpdate>(await api.tokenMonitor.updates(controller.signal)); if (!cancelled) setUpdate(result); } catch { /* Session health remains available when release checks fail. */ } };
    void check(); const timer = setInterval(check, 300000);
    return () => { cancelled = true; controller.abort(); clearInterval(timer); };
  }, []);
  const current = snapshot && inspectedId && snapshot.sessionId === inspectedId ? snapshot : null;
  const currentError = error && inspectedId && error.sessionId === inspectedId ? error.message : null;
  const sessionSpeedLabel = formatTokenSpeed(current?.speed);
  const latestSpeedLabel = formatTokenSpeed(current?.latestSpeed);
  const sessionDurationLabel = formatMonitorDuration(current?.timedDurationMs);
  const stale = currentError === null ? null : current
    ? `数据已过期 · 上次返回：${current.returnedModel || '未报告'} · 最后成功：${new Date(current.receivedAt).toLocaleString()}`
    : '监控读取失败 · 暂无成功记录';
  const warning = Boolean(stale || current?.alerts.length || updateNeedsReminder(update));
  const sessionCost = current ? summarizeMonitorSessionCost(current, current.pricing) : null;
  return <ReplyModelProvider sessionId={sessionId}><MonitorContext.Provider value={{ open, toggle: () => setOpen(value => !value), snapshot: current, warning, stale }}>
    {children}
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-h-[85vh] max-w-3xl overflow-y-auto">
        <div className="flex items-start justify-between gap-3"><DialogTitle>Token Monitor · 真实返回与用量</DialogTitle><button type="button" aria-label="关闭监控窗口" onClick={() => setOpen(false)} className="rounded p-1 hover:bg-muted"><X className="h-4 w-4" /></button></div>
        {open && <ModelUsageOverview data={historyData} />}
        {open && <ThinkTranslateOverview summary={historyData?.thinkTranslate} />}
        {open && <SessionHistory selectedId={inspectedId} onSelect={id => setSelection({ source: sessionId, id })} revision={revision} onData={setHistoryData} />}
        {inspectedId !== sessionId && sessionId && <button type="button" className="mb-3 rounded border border-border px-3 py-1 text-xs" onClick={() => setSelection(null)}>返回当前会话</button>}
        {!inspectedId ? <p className="text-sm text-muted-foreground">展开上方历史会话选择任意对话，或发送一条消息开始监控当前会话。</p> : <>
          {stale && <p role="status" className="break-all text-amber-600">{stale}</p>}
          <dl className="my-3 grid gap-2 text-xs sm:grid-cols-3">
            <div className="rounded border border-border p-2.5"><dt className="text-muted-foreground">当前所选模型</dt><dd className="break-all font-mono">{inspectedId === sessionId ? model || current?.configuredModel || '默认' : current?.configuredModel || '未记录'}</dd></div>
            <div className="rounded border border-border p-2.5"><dt className="text-muted-foreground">{stale ? '上次返回的模型' : '最近一次回复报告的模型'}</dt><dd className="break-all font-mono">{current?.returnedModel || '未报告（不使用所选模型推断）'}</dd></div>
            <div className="rounded border border-border p-2.5"><dt className="text-muted-foreground">模型输出速度</dt><dd className="break-all font-mono text-emerald-700 dark:text-emerald-400">{sessionSpeedLabel ? `⚡ ${sessionSpeedLabel}` : '未记录耗时'}</dd>{(latestSpeedLabel || sessionDurationLabel) && <p className="mt-0.5 font-mono text-[11px] text-muted-foreground">{[latestSpeedLabel ? `最近 ${latestSpeedLabel}` : null, sessionDurationLabel ? `累计 ${sessionDurationLabel}` : null].filter(Boolean).join(' · ')}</p>}</div>
          </dl>
          {!!current?.recordedModels?.length && <p className="mb-2 break-all text-xs text-muted-foreground">历史记录的请求模型：{current.recordedModels.join('、')}（请求记录）</p>}
          <button type="button" className="mb-3 rounded border border-border px-3 py-1 text-xs" onClick={() => setRevision(value => value + 1)}>刷新监控</button>
          {currentError && <p role="alert" className="mb-3 text-sm text-destructive">{currentError}</p>}
          {current?.alerts.map(alert => <p key={alert} role="alert" className="mb-2 text-sm text-amber-600">{alert}</p>)}
          {current?.status === 'unavailable' && <p role="status" className="mb-3 text-sm text-muted-foreground">{current.reason}</p>}
          {!current && !currentError && <p role="status">正在读取原始记录…</p>}
          {(current?.totals || !!current?.usage.length) && <button type="button" aria-pressed={compactCounts}
            className="mb-2 rounded border border-border px-3 py-1 text-xs aria-pressed:bg-muted"
            onClick={() => setCompactCounts(value => !value)}>缩写 Token 数量</button>}
          {current?.totals ? <><p className="mb-2 text-xs text-muted-foreground">{current.totalsScope === 'native' ? '原生累计快照' : current.totalsScope === 'session' ? '会话累计用量' : '最近记录用量（非完整会话）'} · 按提供商原始用量口径展示</p><TokenCounts count={count} tokens={current.totals} native={current.provider === 'antigravity'} reasoning={current.provider === 'claude' ? current.reasoningTokens ?? null : undefined} />{sessionCost && current.pricing && <SessionCost summary={sessionCost} pricing={current.pricing} />}{!!current.modelUsage?.length && <SessionModelBreakdown count={count} rows={current.modelUsage} pricing={current.pricing} />}</> : current?.status === 'ok' && <p className="text-sm text-muted-foreground">原始记录尚未报告 token 用量。</p>}
          {current?.provider === 'antigravity' && current.totals && <p className="mt-2 text-xs text-muted-foreground">输入中缓存读取占比：{current.cacheReadShare == null ? '原始记录不足' : formatMonitorSharePercent(current.cacheReadShare)}（按新增输入、缓存读和缓存写合计）</p>}
          {current?.usageNote && <p className="mt-2 text-xs text-muted-foreground">{current.usageNote}</p>}
          {current?.limited && <p className="mt-2 text-xs text-muted-foreground">回复正文仅读取最近 4 MiB，最多展示 30 条回复和 60 次用量；历史用量另行扫描完整记录。</p>}
          {!!current?.usage.length && <details className="mt-4">
            <summary className="cursor-pointer text-sm">逐轮用量与耗时（最近 {current.usage.length} 条）</summary>
            <div className="mt-2 overflow-x-auto"><table className="w-full whitespace-nowrap text-left text-xs">
              <thead><tr>{['时间', '模型', '缓存读取', '新增输入', '输出', '耗时', '速度', '缓存写入', '推理', '原始总计'].map(label => <th key={label} className="p-2">{label}</th>)}</tr></thead>
              <tbody>{current.usage.map((event, index) => {
                const t = event.tokens;
                const snapshot = event.kind === 'snapshot';
                const input = current.provider === 'antigravity' ? event.newInputTokens : t.input;
                const reasoning = current.provider === 'claude' ? event.reasoningTokens : t.reasoning;
                return <tr key={index} className="border-t border-border">
                  <td className="p-2">{event.timestamp ? new Date(typeof event.timestamp === 'number' && event.timestamp < 1e12 ? event.timestamp * 1000 : event.timestamp).toLocaleTimeString() : '—'}{snapshot && '（累计快照重置）'}</td>
                  <td className="p-2">{event.model || (event.requestedModel ? event.requestedModel + '（请求）' : '未标注')}</td>
                  {[snapshot ? null : t.cacheRead, input, snapshot ? null : t.output].map((v, i) => <td key={i} className="p-2 font-mono">{v == null ? '—' : count(v)}</td>)}
                  <td className="p-2">{formatMonitorDuration(event.durationMs) || '—'}</td>
                  <td className="p-2">{formatTokenSpeed(event.tokensPerSec) || '—'}</td>
                  <td className="p-2">{snapshot ? '—' : count(t.cacheWrite)}</td>
                  <td className="p-2">{snapshot || reasoning == null ? '未单独上报' : count(reasoning)}</td>
                  <td className="p-2">{count(t.total)}</td>
                </tr>;
              })}</tbody></table></div>
          </details>}
          <h3 className="mb-2 mt-4 text-sm font-medium">回复原文与返回字段</h3>
          {current?.replies.map(reply => <article key={reply.id} className="mb-3 rounded-lg border border-border p-3 text-xs"><div className="mb-2 flex flex-wrap gap-2 text-muted-foreground"><time>{reply.timestamp ? new Date(typeof reply.timestamp === 'number' && reply.timestamp < 1e12 ? reply.timestamp * 1000 : reply.timestamp).toLocaleString() : '时间未报告'}</time><span className="break-all">返回模型：{reply.model || '未报告'}</span></div><pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words font-sans text-sm">{reply.content || '此条仅含用量或模型字段'}</pre><details className="mt-2"><summary className="cursor-pointer text-muted-foreground">查看原始返回字段（文本、模型、usage）</summary><pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-all">{JSON.stringify(reply.raw, null, 2)}</pre></details>{reply.truncated && <p>此条回复超过展示上限，已截取前 100,000 字符。</p>}</article>)}
          {current?.status === 'ok' && !current.replies.length && <p className="text-sm text-muted-foreground">尚未记录到模型回复。</p>}
          {current && <p className="text-xs text-muted-foreground">更新于 {new Date(current.checkedAt).toLocaleTimeString()}</p>}
        </>}
        <div className="mt-4 border-t border-border pt-3 text-xs text-muted-foreground"><a href="https://github.com/Javis603/token-monitor" target="_blank" rel="noopener noreferrer" className="underline">Javis603/token-monitor</a> · <a href="https://github.com/junhoyeo/tokscale" target="_blank" rel="noopener noreferrer" className="underline">tokscale</a> · <a href="https://github.com/BerriAI/litellm" target="_blank" rel="noopener noreferrer" className="underline">LiteLLM 价格表</a> · mintcli 适配版 v1.28.0{update && <> · 解析器 {update.installedVersion}<div className="mt-1 flex items-start gap-2"><p className="min-w-0 flex-1">{releaseStatusText(update)} ·<a href={update.url} target="_blank" rel="noopener noreferrer" className="underline">查看更新</a></p><MonitorUpdater available={update.status === 'ok' && update.updateAvailable} /></div></>}</div>
      </DialogContent>
    </Dialog>
  </MonitorContext.Provider></ReplyModelProvider>;
}
