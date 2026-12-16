import { cn, quotaTone } from '@/shared/utils';
import {
  extractSwitcherQuotaItems,
  formatResetCountdown,
  isQuotaSupportedKind,
  type SwitcherQuotaSnapshot,
} from '@/modules/agent-connections/switcherQuota';

type SwitcherQuotaToggleProps = {
  checked: boolean;
  onChange: (next: boolean) => void;
  className?: string;
};

/** Compact switch inside the account switcher to show/hide per-account quota and reset countdowns. */
export function SwitcherQuotaToggle({ checked, onChange, className }: SwitcherQuotaToggleProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label="显示账号额度"
      title={checked ? '关闭额度显示，还原精简列表' : '开启额度显示（查看刷新倒计时与周额度）'}
      onClick={(event) => {
        event.stopPropagation();
        onChange(!checked);
      }}
      className={cn(
        'inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full border px-2 text-[11px] font-medium transition-colors',
        'focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/50',
        checked
          ? 'border-primary/30 bg-primary/10 text-primary hover:bg-primary/15'
          : 'border-border/75 bg-background/80 text-muted-foreground hover:bg-accent hover:text-foreground',
        className,
      )}
    >
      <span>额度</span>
      <span
        aria-hidden="true"
        className={cn(
          'relative inline-flex h-3.5 w-6 shrink-0 items-center rounded-full transition-colors',
          checked ? 'bg-primary' : 'bg-muted-foreground/30',
        )}
      >
        <span
          className={cn(
            'inline-block h-2.5 w-2.5 rounded-full bg-background shadow-xs transition-transform',
            checked ? 'translate-x-3' : 'translate-x-0.5',
          )}
        />
      </span>
    </button>
  );
}

type AccountQuotaInlineProps = {
  kind: string;
  snapshot?: SwitcherQuotaSnapshot | null;
  now: number;
  loading?: boolean;
  blocked?: boolean;
  authorized?: boolean;
  /** Shows a subtle "Gemini" prefix for agy when rendered outside the agy-only page (e.g. overview active card). */
  showProviderHint?: boolean;
  className?: string;
};

/** Compact per-account quota badges showing remaining % and time until refresh. */
export function AccountQuotaInline({
  kind,
  snapshot,
  now,
  loading = false,
  blocked = false,
  authorized = true,
  showProviderHint = false,
  className,
}: AccountQuotaInlineProps) {
  if (!isQuotaSupportedKind(kind) || !authorized || blocked) return null;

  const items = extractSwitcherQuotaItems(kind, snapshot);

  if (!items.length) {
    if (loading && !snapshot) {
      return (
        <span className={cn('mt-1.5 flex items-center text-[10.5px] leading-4 text-muted-foreground/75', className)}>
          读取额度中…
        </span>
      );
    }
    if (snapshot?.status === 'unavailable') {
      return (
        <span
          className={cn('mt-1.5 flex items-center text-[10.5px] leading-4 text-muted-foreground/75', className)}
          title={snapshot.reason}
        >
          暂无额度
        </span>
      );
    }
    return null;
  }

  return (
    <span
      data-testid="switcher-account-quota"
      className={cn('mt-1.5 flex flex-wrap items-center gap-1', className)}
    >
      {showProviderHint && kind === 'antigravity' && (
        <span className="text-[10px] font-medium text-muted-foreground/80">Gemini</span>
      )}
      {items.map((item) => {
        const tone = quotaTone(item.remainingPercent);
        const countdown = formatResetCountdown(item.resetsAt, now);
        const percentText = item.remainingPercent === null ? '—' : `${item.remainingPercent}%`;
        const tooltip = [
          item.fullLabel,
          item.remainingPercent === null ? '剩余未返回' : `剩余 ${item.remainingPercent}%`,
          countdown ? countdown.full : '重置时间暂未提供',
          snapshot?.stale ? '（上次保存快照）' : '',
        ].filter(Boolean).join(' · ');

        return (
          <span
            key={item.key}
            title={tooltip}
            className="inline-flex items-center gap-1 rounded-md border border-border/65 bg-background/80 px-1.5 py-0.5 text-[10.5px] leading-4 tabular-nums shadow-[0_1px_0_rgba(0,0,0,0.02)]"
          >
            <span aria-hidden="true" className={cn('h-1.5 w-1.5 shrink-0 rounded-full', tone.fill)} />
            <span className="font-medium text-muted-foreground">{item.label}</span>
            <span className={cn('font-semibold', tone.text)}>{percentText}</span>
            {countdown && (
              <>
                <span aria-hidden="true" className="text-muted-foreground/40">·</span>
                <span
                  className={cn(
                    countdown.expired ? 'font-medium text-amber-600 dark:text-amber-400' : 'text-muted-foreground',
                  )}
                >
                  {countdown.short}
                </span>
              </>
            )}
          </span>
        );
      })}
    </span>
  );
}
