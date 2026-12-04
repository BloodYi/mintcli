import { Clock3 } from 'lucide-react';
import { useEffect, useState } from 'react';

import { quotaTone } from '@/shared/utils';

type QuotaWindowProps = {
  label: string;
  remainingPercent: number | null;
  resetsAt: number | null;
  /** One dense row for the floating desktop quota card. */
  compact?: boolean;
};

function countdown(remaining: number): string {
  if (remaining <= 0) return '已到重置时间，等待刷新';
  if (remaining < 60000) return '不到 1 分钟后重置';
  const minutes = Math.ceil(remaining / 60000);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor(minutes % 1440 / 60);
  const parts = [days ? `${days} 天` : '', hours ? `${hours} 小时` : '', minutes % 60 ? `${minutes % 60} 分钟` : ''].filter(Boolean);
  return `${parts.join(' ')}后重置`;
}

/** Two units at most, so a weekly countdown fits beside its reset time in a narrow card. */
function shortCountdown(remaining: number): string {
  if (remaining <= 0) return '等待刷新';
  if (remaining < 60000) return '不到 1 分钟';
  const minutes = Math.ceil(remaining / 60000);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor(minutes % 1440 / 60);
  if (days) return `${days} 天${hours ? ` ${hours} 小时` : ''}后`;
  if (hours) return `${hours} 小时${minutes % 60 ? ` ${minutes % 60} 分` : ''}后`;
  return `${minutes} 分钟后`;
}

const pad = (value: number) => String(value).padStart(2, '0');

/** Used by agent-connections, codex-connections and antigravity to show real quota windows and visible reset times; agent-connections' floating desktop card uses the compact row. */
export function QuotaWindow({ label, remainingPercent, resetsAt, compact = false }: QuotaWindowProps) {
  // Advance the countdown locally between provider snapshots without making extra quota requests.
  const [now, setNow] = useState(Date.now);
  const resetMilliseconds = typeof resetsAt === 'number' && Number.isFinite(resetsAt) && resetsAt > 0
    ? new Date(resetsAt * 1000).getTime()
    : NaN;
  const validReset = Number.isFinite(resetMilliseconds);
  const percent = typeof remainingPercent === 'number' && Number.isFinite(remainingPercent) && remainingPercent >= 0 && remainingPercent <= 100
    ? remainingPercent
    : null;

  useEffect(() => {
    if (!validReset) return;
    setNow(Date.now());
    if (resetMilliseconds <= Date.now()) return;
    const timer = window.setInterval(() => {
      const currentTime = Date.now();
      setNow(currentTime);
      if (currentTime >= resetMilliseconds) window.clearInterval(timer);
    }, 30000);
    return () => window.clearInterval(timer);
  }, [resetMilliseconds, validReset]);

  const resetDate = validReset ? new Date(resetMilliseconds) : null;
  const resetLabel = resetDate
    ? `${String(resetDate.getMonth() + 1).padStart(2, '0')}月${String(resetDate.getDate()).padStart(2, '0')}日 ${String(resetDate.getHours()).padStart(2, '0')}:${String(resetDate.getMinutes()).padStart(2, '0')}`
    : '';
  const { text: color, fill } = quotaTone(percent);
  const progress = <div
    role="progressbar"
    aria-label={`${label}剩余额度`}
    aria-valuemin={0}
    aria-valuemax={100}
    aria-valuenow={percent ?? undefined}
    aria-valuetext={percent === null ? '额度未返回' : `剩余 ${percent}%`}
    className={compact ? 'mt-1.5 h-1.5 overflow-hidden rounded-full bg-muted' : 'my-1.5 h-1.5 overflow-hidden rounded-full bg-muted'}
  >
    <div aria-hidden="true" className={`h-full rounded-full transition-[width] duration-500 ${fill}`} style={{ width: percent === null ? '100%' : `${percent}%` }} />
  </div>;

  if (compact) {
    // Today's reset needs only the clock; later resets keep the date beside it.
    const sameDay = resetDate !== null && resetDate.toDateString() === new Date(now).toDateString();
    const shortReset = resetDate ? `${sameDay ? '' : `${pad(resetDate.getMonth() + 1)}/${pad(resetDate.getDate())} `}${pad(resetDate.getHours())}:${pad(resetDate.getMinutes())}` : '';
    return <section aria-label={`${label}额度`} className="min-w-0 py-2 text-xs">
      <div className="flex items-baseline justify-between gap-2">
        <span className="min-w-0 truncate font-medium leading-4 text-foreground/90" title={label}>{label}</span>
        <span className={`shrink-0 text-[15px] font-semibold tabular-nums leading-4 ${color}`}>{percent === null ? '未返回' : `${percent}%`}</span>
      </div>
      {progress}
      <div className="mt-1 flex items-center justify-between gap-2 text-[10.5px] tabular-nums leading-4 text-muted-foreground">
        {resetDate ? <>
          <span className="shrink-0">
            <time dateTime={resetDate.toISOString()} title={`${resetLabel} · ${resetDate.toLocaleString('zh-CN', { timeZoneName: 'short' })}`}>{shortReset}</time> 重置
          </span>
          <span className={'min-w-0 truncate ' + (resetMilliseconds <= now ? 'text-amber-600 dark:text-amber-400' : '')} title={countdown(resetMilliseconds - now)}>{shortCountdown(resetMilliseconds - now)}</span>
        </> : <span>重置时间暂未提供</span>}
      </div>
    </section>;
  }

  return <section aria-label={`${label}额度`} className="min-w-0 rounded-lg border border-border bg-background px-2.5 py-2 text-xs shadow-sm sm:rounded-xl sm:p-2.5">
    <div className="flex items-center justify-between gap-2">
      <span className="min-w-0 truncate text-[11px] font-medium leading-4 sm:text-xs">{label}</span>
      <span className={`shrink-0 text-[11px] font-semibold tabular-nums leading-4 sm:text-xs ${color}`}>{percent === null ? '未返回' : `${percent}%`}</span>
    </div>
    {progress}
    <div className="flex items-start gap-1 text-[10px] leading-3.5 text-muted-foreground sm:text-[11px] sm:leading-4">
      <Clock3 aria-hidden="true" className="mt-0.5 h-2.5 w-2.5 shrink-0 opacity-75 sm:h-3 sm:w-3" />
      {resetDate ? <div className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
        <span className="shrink-0">重置 <time dateTime={resetDate.toISOString()} title={resetDate.toLocaleString('zh-CN', { timeZoneName: 'short' })} className="tabular-nums">{resetLabel}</time></span>
        <p className={'min-w-0 truncate ' + (resetMilliseconds <= now ? 'text-amber-600 dark:text-amber-400' : '')}>{countdown(resetMilliseconds - now)}</p>
      </div> : <span>重置时间暂未提供</span>}
    </div>
  </section>;
}
