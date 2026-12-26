import { useEffect, useState } from 'react';
import { ExternalLink, Loader2, Wallet } from 'lucide-react';

import { api, readApiJson } from '@/shared/api';
import type { OverageBalanceInfo, OverageControlMode } from '@/shared/types';
import { cn } from '@/shared/utils';

const MODE_BADGES: Record<OverageControlMode, string> = {
  native_remote: '官方同步',
  native_local: '原生配置',
  local_guard: '本地守卫',
  managed: '管理员托管',
};

const ALLOWED_BILLING_URLS = new Set([
  'https://antigravity.google/g1-credits',
  'https://gemini.admin.google.com',
  'https://chatgpt.com/settings/usage',
  'https://claude.ai/settings/usage',
  'https://cursor.com/dashboard?tab=usage',
]);

type ToggleResult = {
  ok: boolean;
  overageBalance: OverageBalanceInfo;
  nativeUpdated: boolean;
  message: string;
};

/**
 * Compact per-account own-balance / overage switch shown inside AccountQuota (floating, embedded, and bar).
 */
export function AccountBalanceToggle({
  balance,
  compact = false,
  onUpdated,
}: {
  balance: OverageBalanceInfo;
  compact?: boolean;
  onUpdated?: (next: OverageBalanceInfo) => void;
}) {
  const [current, setCurrent] = useState<OverageBalanceInfo>(balance);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');

  useEffect(() => {
    setCurrent(balance);
  }, [balance]);

  const handleToggle = async () => {
    if (busy || !current.canToggle || typeof api?.agentConnections?.setOverage !== 'function') return;
    setBusy(true);
    setNotice('');
    const targetEnabled = !current.enabled;
    try {
      const result = await readApiJson<ToggleResult>(
        await api.agentConnections.setOverage(current.connectionId, { enabled: targetEnabled }),
      );
      if (result.overageBalance) {
        setCurrent(result.overageBalance);
        onUpdated?.(result.overageBalance);
      }
      if (result.message) setNotice(result.message);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '切换余额开关失败');
    } finally {
      setBusy(false);
    }
  };

  const billingUrl = current.dashboardUrl && ALLOWED_BILLING_URLS.has(current.dashboardUrl)
    ? current.dashboardUrl
    : undefined;

  return (
    <div
      data-testid="account-balance-toggle"
      className={cn(
        'border-border/60 text-xs',
        compact
          ? 'mt-1.5 space-y-1 border-t pt-2'
          : 'w-full space-y-1 rounded-xl border bg-background/80 px-2.5 py-2',
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <Wallet aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-primary" />
          <span className="truncate font-medium text-foreground">余额跑任务</span>
          <span className="shrink-0 rounded-full bg-muted px-1.5 py-px text-[10px] font-medium text-muted-foreground">
            {MODE_BADGES[current.controlMode]}
          </span>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={current.enabled}
          aria-label={`${current.enabled ? '关闭' : '开启'}余额跑任务`}
          disabled={busy || !current.canToggle}
          onClick={() => void handleToggle()}
          className={cn(
            'inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full border px-2 text-[10.5px] font-medium transition-colors disabled:opacity-50',
            current.enabled
              ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300'
              : 'border-border bg-muted/60 text-muted-foreground hover:bg-muted',
          )}
        >
          {busy ? (
            <Loader2 aria-hidden="true" className="h-3 w-3 animate-spin" />
          ) : (
            <span
              aria-hidden="true"
              className={cn(
                'h-2 w-2 rounded-full',
                current.enabled ? 'bg-emerald-500' : 'bg-muted-foreground/50',
              )}
            />
          )}
          <span>{current.enabled ? '已开启' : '已关闭'}</span>
        </button>
      </div>

      <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
        <span className="min-w-0 truncate" title={current.note || current.balanceLabel}>
          {current.balanceLabel}
        </span>
        {billingUrl && (
          <a
            href={billingUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex shrink-0 items-center gap-0.5 font-medium text-primary hover:underline"
          >
            <span>余额页</span>
            <ExternalLink aria-hidden="true" className="h-2.5 w-2.5" />
          </a>
        )}
      </div>

      {notice && (
        <p role="status" className="text-[10.5px] leading-4 text-muted-foreground">
          {notice}
        </p>
      )}
    </div>
  );
}
