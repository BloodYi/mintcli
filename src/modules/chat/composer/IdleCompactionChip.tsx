import { useEffect, useState } from 'react';
import { Minimize2, X } from 'lucide-react';

import { api } from '@/shared/api';

type IdleCompactionHintPayload = {
  action: 'none' | 'waiting_window' | 'compact_now' | 'expired_recommend_compact';
  usedTokens: number;
  thresholdTokens: number;
  cacheExpiresAt: string | null;
  remainingMs: number | null;
  autoCompactEnabled: boolean;
};

type IdleCompactionChipProps = {
  sessionId: string | null;
  provider?: string;
  isLoading: boolean;
  tokenBudget: Record<string, unknown> | null;
  onTriggerCompact: () => void;
};

function formatK(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  return `${Math.round(tokens / 1_000)}K`;
}

/**
 * Shown near the composer send button for idle high-context Claude sessions (>200K tokens)
 * whose prompt cache has expired or is close to expiring. Lets the user trigger `/compact`
 * in one click or click "Keep" to dismiss for this turn.
 */
export default function IdleCompactionChip({
  sessionId,
  provider,
  isLoading,
  tokenBudget,
  onTriggerCompact,
}: IdleCompactionChipProps) {
  const [hint, setHint] = useState<IdleCompactionHintPayload | null>(null);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);

  const usedFromBudget = Number(tokenBudget?.used ?? 0) || 0;

  useEffect(() => {
    if (!sessionId || provider !== 'claude' || isLoading) {
      return;
    }

    let cancelled = false;
    const fetchHint = async () => {
      try {
        const res = await api.scheduledMessages.idleCompactionHint(sessionId);
        if (!res.ok || cancelled) return;
        const json = (await res.json()) as { data?: IdleCompactionHintPayload };
        if (!cancelled && json?.data) {
          setHint(json.data);
        }
      } catch {
        // Ignore transient hint lookup failures.
      }
    };

    void fetchHint();
    const timer = window.setInterval(() => { if (!document.hidden) void fetchHint(); }, 60_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [isLoading, provider, sessionId, usedFromBudget]);

  if (!sessionId || provider !== 'claude' || isLoading || !hint) {
    return null;
  }

  const shouldOffer =
    hint.action === 'expired_recommend_compact'
    || (hint.action === 'waiting_window' && hint.remainingMs !== null && hint.remainingMs <= 5 * 60_000)
    || hint.action === 'compact_now';

  const currentKey = `${sessionId}:${hint.usedTokens}:${hint.cacheExpiresAt ?? 'none'}`;
  if (!shouldOffer || dismissedKey === currentKey) {
    return null;
  }

  const isExpired = hint.action === 'expired_recommend_compact';
  const remainingMin = hint.remainingMs !== null ? Math.max(1, Math.ceil(hint.remainingMs / 60_000)) : 0;
  const tooltip = isExpired
    ? `当前上下文 ${formatK(hint.usedTokens)} tokens，Claude Prompt Cache 已过期。先执行 /compact 可大幅节省冷读额度。`
    : `当前上下文 ${formatK(hint.usedTokens)} tokens，Prompt Cache 约 ${remainingMin} 分钟后过期。趁缓存仍热时压缩更省额度。`;

  return (
    <div
      className="inline-flex h-8 shrink-0 items-center overflow-hidden rounded-lg border border-amber-500/40 bg-amber-500/10 text-xs font-medium text-amber-700 dark:text-amber-300"
      title={tooltip}
    >
      <button
        type="button"
        onClick={() => {
          setDismissedKey(currentKey);
          onTriggerCompact();
        }}
        className="inline-flex h-full items-center gap-1 px-2 transition-colors hover:bg-amber-500/20"
      >
        <Minimize2 className="h-3.5 w-3.5" />
        <span>{isExpired ? 'Compact' : `Compact (${remainingMin}m)`}</span>
      </button>
      <button
        type="button"
        aria-label="Keep context without compacting"
        title="保留当前上下文（本轮不再提示）"
        onClick={() => setDismissedKey(currentKey)}
        className="inline-flex h-full items-center border-l border-amber-500/30 px-1.5 text-[11px] hover:bg-amber-500/20"
      >
        <X className="h-3 w-3" />
      </button>
    </div>
  );
}
