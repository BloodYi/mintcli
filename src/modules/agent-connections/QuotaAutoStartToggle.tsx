import { Timer } from 'lucide-react';
import { useId, useState } from 'react';

import type { AgentConnectionChoice } from '@/shared/types';
import { cn } from '@/shared/utils';

/** Used in AgentConnections to control countdowns for one account without switching the active chat. */
export function QuotaAutoStartToggle({ account, pending, onSave }: {
  account: AgentConnectionChoice;
  pending: boolean;
  onSave: (id: string, enabled: boolean) => Promise<void>;
}) {
  const hintId = useId();
  // Save errors belong to the edited account and disappear when the manager selects another one.
  const [error, setError] = useState('');
  if (!account.quotaAutoStart) return null;
  const { enabled, lastAttemptAt, lastResult } = account.quotaAutoStart;
  const unavailable = !account.authorized || account.authExpired || account.verification?.blocked;
  const toggle = async () => {
    setError('');
    try {
      await onSave(account.id, !enabled);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '设置保存失败，请重试');
    }
  };

  return (
    <section className="space-y-1.5 rounded-lg border border-border p-3 text-xs">
      <div className="flex items-center justify-between gap-2">
        <h3 className="flex min-w-0 items-center gap-1.5 font-medium">
          <Timer aria-hidden="true" className="h-4 w-4 shrink-0 text-primary" />
          <span>自动启动 5 小时倒计时</span>
        </h3>
        <button
          type="button"
          role="switch"
          aria-checked={enabled}
          aria-label="自动启动 5 小时倒计时"
          aria-describedby={hintId}
          disabled={pending || (!enabled && unavailable)}
          onClick={() => void toggle()}
          className={cn(
            'inline-flex min-h-8 shrink-0 items-center gap-2 rounded-full border px-2.5 font-medium transition-colors focus-visible:ring-2 focus-visible:ring-primary/50 disabled:opacity-50',
            enabled ? 'border-primary/30 bg-primary/10 text-primary' : 'border-border bg-muted/50 text-muted-foreground',
          )}
        >
          {enabled ? '已开启' : '已关闭'}
          <span aria-hidden="true" className={cn('inline-flex h-4 w-7 items-center rounded-full', enabled ? 'bg-primary' : 'bg-muted-foreground/40')}>
            <span className={cn('h-3 w-3 rounded-full bg-background shadow-sm transition-transform', enabled ? 'translate-x-3.5' : 'translate-x-0.5')} />
          </span>
        </button>
      </div>
      <p id={hintId} className="leading-5 text-muted-foreground">
        此账号的 5 小时额度回满时，后台会发一条短消息，消耗少量 token，不写入聊天记录。
        {account.provider === 'antigravity' && '不同模型组的额度分别计时。'}
      </p>
      {unavailable ? (
        <p className="text-muted-foreground">请先完成账号登录或验证。</p>
      ) : lastResult && (
        <p role="status" className={lastResult === 'failed' ? 'text-amber-700 dark:text-amber-400' : 'text-muted-foreground'}>
          {lastResult === 'pending' ? '正在发送…' : lastResult === 'sent' ? '上次发送成功' : '上次发送失败'}
          {lastAttemptAt != null && ` · ${new Date(lastAttemptAt).toLocaleString('zh-CN')}`}
        </p>
      )}
      {error && <p role="alert" className="break-words text-destructive">{error}</p>}
    </section>
  );
}
