import { useEffect, useId, useRef, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import { Dialog, DialogContent, DialogTitle } from '@/shared/ui';

export type ClaudeResetGrant = {
  id: string;
  label: string;
  resetsLeft: number;
  resetsTotal: number;
  endsAt: string | null;
  clears: string[];
  paused: boolean;
  usableNow: boolean;
  useRequiresLimit: boolean;
  type: string | null;
  unavailableReason: string | null;
};
export type ClaudeResetStatus = {
  accountId: string;
  eligible: boolean;
  ineligibleReason: string | null;
  atLimit: boolean;
  grants: ClaudeResetGrant[];
  nextGrantId: string | null;
  availableCount: number;
  cooldownUntil: string | null;
  weeklyResetsAt: string | null;
};
type ResetResult = { accountId: string; result: string; reason: string | null; resetsLeft: number | null; cleared: string[] };

const LIMIT_NAMES: Record<string, string> = {
  five_hour: '5 小时',
  seven_day: '7 天',
  seven_day_overage_included: '7 天（含超额）',
  seven_day_opus: '7 天 Opus',
  seven_day_sonnet: '7 天 Sonnet',
};
const REASONS: Record<string, string> = {
  cooldown: '刚使用过重置卡，处于冷却期',
  not_limited: '当前额度未达到上限，这张卡需在触顶后使用',
  needs_limit: '当前额度未达到上限，这张卡需在触顶后使用',
  paused: '这张卡已暂停',
  expired: '这张卡已过期',
  already_used: '这张卡已用完',
  not_next_grant: '需先使用更早到期的卡',
  surface: '当前客户端不支持使用重置卡',
  tier: '当前套餐不支持重置卡',
  seat: '当前席位不支持重置卡',
  no_grant: '没有已领取的重置卡',
  config_off: '官方暂未开放重置卡',
  unavailable: '官方暂不可用',
};
const RESULTS: Record<string, string> = {
  reset: '重置成功，正在刷新额度。',
  already_used: '这次重置已处理，请刷新额度查看。',
  not_limited: '当前额度无需重置，卡未消耗。',
  cooldown: '处于冷却期，卡未消耗，请稍后再试。',
  ineligible: '官方判定当前不可使用，卡未消耗。',
  unavailable: '官方暂不可用，请刷新额度核对后再试。',
};
const limits = (values: string[]) => values.map(value => LIMIT_NAMES[value] || value).join('、');
const date = (value: string | null) => value ? new Date(value).toLocaleString() : '';

/** Used by AccountQuota for Claude accounts: reads and consumes official limit resets without leaving the workspace. */
export function ClaudeResetButton({
  accountId,
  revision,
  onReset,
  embedded = false,
}: {
  accountId: string;
  revision: number;
  onReset: () => void;
  embedded?: boolean;
}) {
  const helpId = 'claude-reset-' + useId();
  // Status is always tied to the account it was read for.
  const [status, setStatus] = useState<ClaudeResetStatus | null>(null);
  const [loadError, setLoadError] = useState('');
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ accountId: string; text: string } | null>(null);
  // Reuse the request id if the network loses the claim response, so a retry never consumes twice.
  const attempt = useRef<{ accountId: string; grantId: string; requestId: string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoadError('');
    void (async () => {
      try {
        const result = await readApiJson<ClaudeResetStatus>(await api.agentConnections.claudeResetStatus(accountId));
        if (!cancelled && result.accountId === accountId) setStatus(result);
      } catch (error) {
        if (!cancelled) { setStatus(null); setLoadError(error instanceof Error ? error.message : '暂时无法读取重置卡'); }
      }
    })();
    return () => { cancelled = true; };
  }, [accountId, revision]);

  const current = status?.accountId === accountId ? status : null;
  const next = current?.grants.find(grant => grant.id === current.nextGrantId) || null;
  const cooling = Boolean(current?.cooldownUntil && Date.parse(current.cooldownUntil) > Date.now());
  const blocker = !current ? loadError || '正在读取重置卡…'
    : !current.eligible ? REASONS[current.ineligibleReason || ''] || '官方暂不允许使用重置卡'
    : !next ? '没有可用的重置卡'
    : cooling ? `冷却中，${date(current.cooldownUntil)} 后可用`
    : next.paused ? REASONS.paused
    : !next.usableNow ? REASONS[next.unavailableReason || ''] || '这张卡暂时不能使用'
    : '';

  const consumeReset = async () => {
    if (!next || busy || blocker) return;
    if (!attempt.current || attempt.current.accountId !== accountId || attempt.current.grantId !== next.id) {
      attempt.current = { accountId, grantId: next.id, requestId: crypto.randomUUID() };
    }
    const request = attempt.current;
    setBusy(true);
    setMessage(null);
    try {
      const result = await readApiJson<ResetResult>(await api.agentConnections.useClaudeReset(accountId, request.grantId, request.requestId));
      if (result.accountId !== accountId) throw new Error('account changed');
      attempt.current = null;
      const detail = result.result === 'reset' && result.cleared.length ? `已恢复：${limits(result.cleared)}。` : '';
      const reason = result.result !== 'reset' && result.reason && REASONS[result.reason] ? `（${REASONS[result.reason]}）` : '';
      setMessage({ accountId, text: (RESULTS[result.result] || '请刷新额度查看结果。') + reason + detail });
      setOpen(false);
      onReset();
    } catch (error) {
      setMessage({ accountId, text: `暂未确认结果${error instanceof Error && error.message ? '：' + error.message : ''}。请先刷新额度核对；再次确认会沿用本次请求，不会重复消耗。` });
    } finally {
      setBusy(false);
    }
  };

  return <>
    <button
      type="button"
      disabled={busy || !current}
      title={current ? undefined : loadError || undefined}
      className={
        embedded
          ? 'inline-flex h-7 shrink-0 items-center rounded-full border border-border/70 bg-background px-2.5 text-[11px] font-medium text-foreground/85 transition-colors active:scale-95 hover:bg-muted/60 disabled:opacity-50'
          : 'inline-flex h-7 shrink-0 items-center rounded-md border border-border bg-background px-2 text-[11px] font-medium hover:bg-muted/60 disabled:opacity-50 sm:text-xs'
      }
      onClick={() => { setMessage(null); setOpen(true); }}
    >
      使用重置卡{current ? `（${current.availableCount}）` : loadError ? '（暂不可读）' : ''}
    </button>
    {message?.accountId === accountId && !open && <p role="status" className="w-full text-[11px] text-muted-foreground">{message.text}</p>}
    <Dialog open={open} onOpenChange={value => { if (!busy) setOpen(value); }}>
      <DialogContent className="w-[calc(100%-1.5rem)] space-y-3 p-4 sm:max-w-lg sm:p-6" aria-describedby={helpId}>
        <DialogTitle>使用 Claude 重置卡</DialogTitle>
        <p id={helpId} className="text-sm">仅对当前账号生效，会消耗一张官方重置卡，立即恢复对应额度；使用后无法撤销。官方规定按到期顺序使用。</p>
        {current && current.grants.length > 0 && <ul className="space-y-1.5 text-sm" aria-label="重置卡列表">
          {current.grants.map(grant => <li key={grant.id} className={`rounded border p-2 ${grant.id === next?.id ? 'border-primary' : 'border-border'}`}>
            <div className="flex flex-wrap items-center justify-between gap-1">
              <span className="font-medium">{grant.label || 'Claude 额度重置'}{grant.id === next?.id && <span className="ml-1.5 text-xs text-primary">将使用</span>}</span>
              <span className="text-xs text-muted-foreground">剩余 {grant.resetsLeft}/{grant.resetsTotal}</span>
            </div>
            <p className="text-xs text-muted-foreground">
              {grant.clears.length > 0 && <>恢复 {limits(grant.clears)}</>}
              {grant.endsAt && <> · 到期 {date(grant.endsAt)}</>}
              {grant.useRequiresLimit && <> · 需额度触顶后使用</>}
            </p>
          </li>)}
        </ul>}
        {blocker && <p role="alert" className="text-sm text-amber-600 dark:text-amber-400">{blocker}</p>}
        {message?.accountId === accountId && open && <p role="status" className="text-sm text-muted-foreground">{message.text}</p>}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <a href="https://claude.ai/settings/usage" target="_blank" rel="noopener noreferrer" className="text-xs text-primary underline underline-offset-2">官方用量页 ↗</a>
          <div className="flex gap-2">
            <button type="button" disabled={busy} className="rounded border px-3 py-2" onClick={() => setOpen(false)}>取消</button>
            <button type="button" disabled={busy || Boolean(blocker)} className="rounded bg-primary px-3 py-2 text-primary-foreground disabled:opacity-50" onClick={() => void consumeReset()}>{busy ? '正在重置…' : '确认使用一张'}</button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  </>;
}
