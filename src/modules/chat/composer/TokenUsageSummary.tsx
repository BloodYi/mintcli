import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ActivityIcon, Database, Gauge, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useTokenMonitor } from '@/modules/token-monitor';
import { api, readApiJson } from '@/shared/api';
import { describeMonitorCost, formatMonitorUsd, formatTokenSpeed, summarizeMonitorSessionCost } from '@/shared/utils';

type TokenUsageSummaryProps = {
  usage: Record<string, unknown> | null;
  onClick?: () => void;
  provider?: string;
  model?: string;
  connectionId?: string | null;
};

type CardAnchor = {
  left: number;
  bottom: number;
  width: number;
  maxHeight: number;
};

const CARD_WIDTH = 320;
const CARD_GAP = 8;
const VIEWPORT_MARGIN = 8;

type QuotaWindowItem = {
  bucket: string;
  model?: string;
  type?: string;
  minutes?: number | null;
  remainingPercent: number | null;
  resetsAt: number | null;
};

type QuotaSnapshot = {
  connectionId: string;
  status: string;
  planType?: string;
  checkedAt?: number;
  reason?: string;
  source?: string;
  windows: QuotaWindowItem[];
};

const formatTokenCount = (value: number) => {
  if (!Number.isFinite(value) || value <= 0) {
    return '0';
  }
  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1)}M`;
  }
  if (value >= 10_000) {
    return `${Math.round(value / 1_000)}K`;
  }
  if (value >= 1_000) {
    return `${(value / 1_000).toFixed(1)}K`;
  }
  return value.toLocaleString();
};

const readUsageNumber = (value: unknown) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
};

function inferContextWindowLimit(provider?: string, model?: string): number {
  const m = (model || '').toLowerCase();
  const p = (provider || '').toLowerCase();
  if (m.includes('1m') || m.includes('gemini-2.5') || m.includes('gemini-3') || m.includes('gemini-4')) {
    return 1_000_000;
  }
  if (m.includes('256k') || m.includes('grok-4.')) {
    return 256_000;
  }
  if (m.includes('gpt-5') || m.includes('codex')) {
    return 272_000;
  }
  if (m.includes('o3') || m.includes('o4') || m.includes('claude')) {
    return 200_000;
  }
  if (p === 'antigravity') return 512_000;
  if (p === 'codex') return 272_000;
  return 200_000;
}

function formatProviderName(provider?: string): string {
  const p = (provider || '').toLowerCase();
  if (p === 'antigravity') return 'Antigravity';
  if (p === 'codex') return 'Codex';
  if (p === 'claude') return 'Claude Code';
  if (p === 'cursor') return 'Cursor';
  if (p === 'opencode') return 'OpenCode';
  return provider || 'Session';
}

function formatResetCountdown(resetsAt: number | null): string {
  if (!resetsAt || !Number.isFinite(resetsAt)) return '';
  const ms = resetsAt > 1e12 ? resetsAt - Date.now() : resetsAt * 1000 - Date.now();
  if (ms <= 0) return '即将重置';
  const totalMinutes = Math.ceil(ms / 60_000);
  if (totalMinutes < 60) return `${totalMinutes}m 后重置`;
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  if (hours < 24) return mins ? `${hours}h${mins}m 后重置` : `${hours}h 后重置`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours ? `${days}d${remHours}h 后重置` : `${days}d 后重置`;
}

function formatWindowLabel(win: QuotaWindowItem): string {
  if (win.type === 'five_hour' || win.minutes === 300) return '5h 额度';
  if (win.type === 'weekly' || win.minutes === 10080) return '周额度';
  const base = win.model || win.bucket || '额度';
  if (/^Gemini Models$/i.test(base)) return 'Gemini';
  if (/^Claude and GPT models$/i.test(base)) return 'Claude & GPT';
  return base;
}

/**
 * Compact Antigrative-Dashboard style pill + hover telemetry card.
 * Unified across Antigravity, Codex, and Claude Code:
 * - Always-visible pill: tokens, context window usage, cache hit rate (tok/s is on the monitor button beside it).
 * - Hover card: token breakdown, model speed, and live 5h/weekly account quota.
 * - Click: preserves existing detailed token breakdown modal & TokenMonitor shortcut.
 */
function TokenUsageSummary({ usage, onClick, provider, model, connectionId }: TokenUsageSummaryProps) {
  const { t } = useTranslation();
  const monitor = useTokenMonitor();
  const [open, setOpen] = useState(false);
  const [quota, setQuota] = useState<QuotaSnapshot | null>(null);
  const [quotaBusy, setQuotaBusy] = useState(false);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [anchor, setAnchor] = useState<CardAnchor | null>(null);

  // The card is portalled to <body> with fixed coordinates: rendered inside the
  // composer it was clipped by the prompt form's overflow-hidden, cutting off
  // the quota rows at the top.
  const updateAnchor = useCallback(() => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    const width = Math.min(CARD_WIDTH, viewportWidth - VIEWPORT_MARGIN * 2);
    // Preferred: beside the pill with its bottom edge level with the pill's, so
    // the card lines up with the composer's button row instead of towering over
    // the transcript, and the pill itself stays visible and clickable.
    const besideLeft = rect.right + CARD_GAP;
    if (besideLeft + width <= viewportWidth - VIEWPORT_MARGIN) {
      setAnchor({
        left: besideLeft,
        bottom: Math.max(VIEWPORT_MARGIN, viewportHeight - rect.bottom),
        width,
        maxHeight: Math.max(160, Math.min(rect.bottom, viewportHeight - VIEWPORT_MARGIN) - VIEWPORT_MARGIN),
      });
      return;
    }
    // Narrow screens: no room beside the pill, so open above it.
    const left = Math.max(VIEWPORT_MARGIN, Math.min(rect.left, viewportWidth - VIEWPORT_MARGIN - width));
    setAnchor({
      left,
      bottom: viewportHeight - rect.top + CARD_GAP,
      width,
      maxHeight: Math.max(160, rect.top - CARD_GAP - VIEWPORT_MARGIN),
    });
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    updateAnchor();
    window.addEventListener('resize', updateAnchor);
    window.addEventListener('scroll', updateAnchor, true);
    return () => {
      window.removeEventListener('resize', updateAnchor);
      window.removeEventListener('scroll', updateAnchor, true);
    };
  }, [open, updateAnchor]);

  const breakdown =
    usage?.breakdown && typeof usage.breakdown === 'object'
      ? (usage.breakdown as Record<string, unknown>)
      : null;

  const snap = monitor?.snapshot ?? null;
  const totals = snap?.totals ?? null;

  const inputTokens = readUsageNumber(usage?.inputTokens ?? breakdown?.input ?? totals?.input);
  const outputTokens = readUsageNumber(usage?.outputTokens ?? breakdown?.output ?? totals?.output);
  const cacheReadTokens = readUsageNumber(
    usage?.cacheReadTokens ?? usage?.cacheRead ?? breakdown?.cacheRead ?? totals?.cacheRead,
  );
  const cacheWriteTokens = readUsageNumber(
    usage?.cacheWriteTokens ?? usage?.cacheWrite ?? breakdown?.cacheWrite ?? totals?.cacheWrite,
  );
  const reasoningTokens = readUsageNumber(usage?.reasoningTokens ?? breakdown?.reasoning ?? totals?.reasoning);

  const usedTokens =
    readUsageNumber(usage?.used) ||
    inputTokens + outputTokens ||
    readUsageNumber(totals?.total);

  const explicitLimit = readUsageNumber(usage?.total ?? usage?.limit ?? usage?.contextWindow);
  const activeModel = snap?.returnedModel || model || snap?.configuredModel || '';
  const activeProvider = provider || snap?.provider || '';
  const contextLimit = explicitLimit || inferContextWindowLimit(activeProvider, activeModel);

  const latestTurn = snap?.usage?.length ? snap.usage[0] : null;
  const currentContextTokens = activeProvider === 'antigravity' && latestTurn?.newInputTokens == null ? 0 : latestTurn
    ? latestTurn.tokens.input + latestTurn.tokens.cacheRead + latestTurn.tokens.cacheWrite
    : usedTokens;
  const contextPercent = contextLimit > 0 ? Math.min(100, Math.round((currentContextTokens / contextLimit) * 100)) : 0;

  const totalPromptBasis = inputTokens + cacheReadTokens + cacheWriteTokens;
  const cacheHitPercent = activeProvider === 'antigravity'
    ? snap?.cacheReadShare == null ? null : Math.round(snap.cacheReadShare * 100)
    : totalPromptBasis > 0 && cacheReadTokens > 0
      ? Math.min(100, Math.round((cacheReadTokens / totalPromptBasis) * 100))
      : null;

  // API-equivalent cost of the whole session, from the monitor's per-model usage and list prices.
  const sessionCost = snap ? summarizeMonitorSessionCost(snap, snap.pricing) : null;
  const costLabel = sessionCost && sessionCost.pricedTokens > 0 ? formatMonitorUsd(sessionCost.cost.total) : null;

  const speedValue = snap?.latestSpeed ?? snap?.speed ?? null;
  const speedText = formatTokenSpeed(speedValue);

  const fetchQuota = useCallback(
    async (force = false) => {
      if (!connectionId) return;
      setQuotaBusy(true);
      try {
        const result = await readApiJson<QuotaSnapshot>(await api.agentConnections.quota(connectionId, force));
        if (result.connectionId === connectionId) {
          setQuota(result);
        }
      } catch {
        // Keep hover telemetry resilient if quota endpoint is temporarily unavailable.
      } finally {
        setQuotaBusy(false);
      }
    },
    [connectionId],
  );

  const currentQuota = quota?.connectionId === connectionId ? quota : null;

  useEffect(() => {
    if (!open || !connectionId) return;
    if (currentQuota && Date.now() - (currentQuota.checkedAt ?? 0) < 45_000) {
      return;
    }
    void fetchQuota(false);
  }, [open, connectionId, currentQuota, fetchQuota]);

  useEffect(() => () => {
    if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
  }, []);

  const handleOpen = () => {
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    setOpen(true);
  };

  const handleClose = () => {
    if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    closeTimerRef.current = setTimeout(() => setOpen(false), 160);
  };

  const quotaWindows = useMemo(() => {
    if (!currentQuota) return [];
    return currentQuota.windows.slice(0, 4);
  }, [currentQuota]);

  const contextBarTone =
    contextPercent >= 88
      ? 'bg-destructive'
      : contextPercent >= 70
        ? 'bg-amber-500'
        : 'bg-primary';

  return (
    <div
      className="relative inline-flex items-center"
      onMouseEnter={handleOpen}
      onMouseLeave={handleClose}
      onFocus={handleOpen}
      onBlur={(event) => {
        const next = event.relatedTarget as Node | null;
        if (!event.currentTarget.contains(next) && !cardRef.current?.contains(next)) {
          setOpen(false);
        }
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        onClick={onClick}
        className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border/70 bg-background/75 px-2 text-xs text-muted-foreground shadow-sm transition-colors hover:border-primary/35 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 sm:gap-2 sm:px-2.5"
        title={t('chat:misc.tokensUsed', { count: usedTokens })}
        aria-label={t('chat:misc.showTokenUsage')}
      >
        <span className="grid h-5 w-5 shrink-0 place-items-center rounded-md bg-primary/10 text-primary">
          <ActivityIcon className="h-3.5 w-3.5" />
        </span>

        <span className="sm:hidden">{t('chat:composer.usageCost')}</span>
        <span className="font-mono font-medium text-foreground">{formatTokenCount(usedTokens)}</span>

        {contextPercent > 0 && (
          <span
            className={`hidden font-mono text-[11px] sm:inline ${
              contextPercent >= 88
                ? 'text-destructive'
                : contextPercent >= 70
                  ? 'text-amber-600 dark:text-amber-400'
                  : 'text-muted-foreground'
            }`}
          >
            {contextPercent}%
          </span>
        )}

        {/* No tok/s here: the monitor button beside the model menu shows the same speed,
            and both together pushed the composer's controls onto a second row. */}

        {cacheHitPercent !== null && (
          <span className="hidden items-center gap-0.5 font-mono text-[11px] text-sky-600 dark:text-sky-400 lg:inline-flex">
            <Database className="h-3 w-3" />
            {cacheHitPercent}%
          </span>
        )}

        {costLabel && (
          <span className="hidden font-mono text-[11px] text-amber-700 dark:text-amber-400 lg:inline" title="本会话 API 等价费用">
            {costLabel}
          </span>
        )}
      </button>

      {open && anchor && createPortal(
        <div
          ref={cardRef}
          role="tooltip"
          onMouseEnter={handleOpen}
          onMouseLeave={handleClose}
          className="fixed z-[100] overflow-y-auto overscroll-contain rounded-xl border border-border bg-popover/95 p-3 text-xs text-popover-foreground shadow-xl backdrop-blur-md"
          style={{ left: anchor.left, bottom: anchor.bottom, width: anchor.width, maxHeight: anchor.maxHeight }}
        >
          <div className="flex items-center justify-between gap-2 border-b border-border/70 pb-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <Gauge className="h-3.5 w-3.5 shrink-0 text-primary" />
              <span className="truncate font-semibold text-foreground">
                {formatProviderName(activeProvider)}
              </span>
              {activeModel && (
                <span className="truncate rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                  {activeModel}
                </span>
              )}
            </div>
            {monitor && (
              <button
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  setOpen(false);
                  monitor.toggle();
                }}
                className="shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium text-primary hover:bg-primary/10"
              >
                监控面板 ↗
              </button>
            )}
          </div>

          <div className="mt-2.5 space-y-1.5">
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-muted-foreground">上下文占用</span>
              <span className="font-mono font-medium text-foreground">
                {formatTokenCount(currentContextTokens)} / {formatTokenCount(contextLimit)} ({contextPercent}%)
              </span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
              <div
                className={`h-full rounded-full transition-all duration-300 ${contextBarTone}`}
                style={{ width: `${Math.max(contextPercent, usedTokens > 0 ? 2 : 0)}%` }}
              />
            </div>
          </div>

          <dl className="mt-2.5 grid grid-cols-3 gap-1.5 text-[11px]">
            <div className="rounded-lg border border-border/60 bg-muted/35 px-2 py-1.5">
              <dt className="text-[10px] text-muted-foreground">生成速率</dt>
              <dd className="mt-0.5 font-mono font-semibold text-emerald-600 dark:text-emerald-400">
                {speedText || '—'}
              </dd>
            </div>
            <div className="rounded-lg border border-border/60 bg-muted/35 px-2 py-1.5">
              <dt className="text-[10px] text-muted-foreground">输入中缓存读取占比</dt>
              <dd className="mt-0.5 font-mono font-semibold text-sky-600 dark:text-sky-400">
                {cacheHitPercent !== null ? `${cacheHitPercent}%` : '—'}
              </dd>
            </div>
            <div className="rounded-lg border border-border/60 bg-muted/35 px-2 py-1.5">
              <dt className="text-[10px] text-muted-foreground">会话总计</dt>
              <dd className="mt-0.5 font-mono font-semibold text-foreground">
                {formatTokenCount(totals?.total || usedTokens)}
              </dd>
            </div>
            <div className="rounded-lg border border-border/60 bg-muted/25 px-2 py-1">
              <dt className="text-[10px] text-muted-foreground">输入</dt>
              <dd className="font-mono text-foreground">{formatTokenCount(inputTokens)}</dd>
            </div>
            <div className="rounded-lg border border-border/60 bg-muted/25 px-2 py-1">
              <dt className="text-[10px] text-muted-foreground">输出</dt>
              <dd className="font-mono text-foreground">{formatTokenCount(outputTokens)}</dd>
            </div>
            <div className="rounded-lg border border-border/60 bg-muted/25 px-2 py-1">
              <dt className="text-[10px] text-muted-foreground">{reasoningTokens > 0 ? '推理' : '缓存读'}</dt>
              <dd className="font-mono text-foreground">
                {formatTokenCount(reasoningTokens > 0 ? reasoningTokens : cacheReadTokens)}
              </dd>
            </div>
          </dl>

          {sessionCost && snap?.pricing && (
            <div
              className="mt-1.5 flex items-center justify-between gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 px-2 py-1.5 text-[11px]"
              title={describeMonitorCost(sessionCost.cost)}
            >
              <span className="text-muted-foreground">
                API 等价费用
                {sessionCost.unpricedTokens > 0 && <span className="ml-1 text-[10px]">（部分模型未计价）</span>}
              </span>
              <span className="font-mono font-semibold text-amber-700 dark:text-amber-400">
                {costLabel ?? '未计价'}
              </span>
            </div>
          )}

          {connectionId && (
            <div className="mt-2.5 border-t border-border/70 pt-2">
              <div className="mb-1.5 flex items-center justify-between">
                <span className="text-[11px] font-medium text-foreground">
                  5h / 周额度
                  {currentQuota?.planType ? (
                    <span className="ml-1.5 rounded-full bg-primary/10 px-1.5 py-0.5 text-[10px] text-primary">
                      {currentQuota.planType}
                    </span>
                  ) : null}
                </span>
                <button
                  type="button"
                  disabled={quotaBusy}
                  onClick={(event) => {
                    event.stopPropagation();
                    void fetchQuota(true);
                  }}
                  className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
                >
                  <RefreshCw className={`h-3 w-3 ${quotaBusy ? 'animate-spin' : ''}`} />
                  刷新
                </button>
              </div>

              {quotaWindows.length > 0 ? (
                <div className="space-y-1.5">
                  {quotaWindows.map((win, idx) => {
                    const pct = win.remainingPercent ?? 0;
                    const barColor =
                      pct <= 15 ? 'bg-destructive' : pct <= 35 ? 'bg-amber-500' : 'bg-emerald-500';
                    const resetLabel = formatResetCountdown(win.resetsAt);
                    return (
                      <div key={`${win.bucket}-${win.type || idx}`} className="space-y-0.5">
                        <div className="flex items-center justify-between gap-2 text-[11px]">
                          <span className="truncate text-muted-foreground">{formatWindowLabel(win)}</span>
                          <span className="shrink-0 font-mono text-foreground">
                            {win.remainingPercent !== null ? `剩余 ${Math.round(win.remainingPercent)}%` : '—'}
                            {resetLabel ? ` · ${resetLabel}` : ''}
                          </span>
                        </div>
                        <div className="h-1 w-full overflow-hidden rounded-full bg-muted">
                          <div
                            className={`h-full rounded-full ${barColor}`}
                            style={{ width: `${Math.max(0, Math.min(100, pct))}%` }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <p className="text-[11px] text-muted-foreground">
                  {quotaBusy
                    ? '正在读取当前账号额度…'
                    : currentQuota?.reason || '当前连接暂无实时窗口额度（点击刷新或使用官方账号登录获取）。'}
                </p>
              )}
            </div>
          )}
        </div>,
        document.body,
      )}
    </div>
  );
}

/** Memoized: the composer re-renders on every keystroke and this row's numbers only move when a turn ends. */
export default memo(TokenUsageSummary);
