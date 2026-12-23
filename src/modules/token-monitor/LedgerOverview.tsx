import type { MonitorUsageLedger } from '@/shared/types';
import { describeMonitorSupplement, formatMonitorLedgerUsd, sumMonitorLedger } from '@/shared/utils';

/**
 * Used by the TokenMonitor dialog to state the installation-wide total: booked sessions, including
 * deleted ones, plus the sources that no session in the list below reports.
 */
export function LedgerOverview({ ledger }: { ledger?: MonitorUsageLedger }) {
  if (!ledger) return null;
  const sessions = sumMonitorLedger(ledger.providers);
  const extra = sumMonitorLedger(ledger.supplement);
  const total = sumMonitorLedger([sessions, extra]);
  if (total.tokens === 0 && !ledger.scanning) return null;
  const rows = [
    { key: 'sessions', label: '已入账会话（含已删除）', items: `${ledger.providers.reduce((sum, row) => sum + row.sessions, 0).toLocaleString('en-US')} 个会话`, amount: sessions },
    ...ledger.supplement.map(row => ({ key: row.source, ...describeMonitorSupplement(row), amount: row })),
  ];
  return (
    <details className="my-3 rounded-lg border border-amber-500/30 bg-amber-500/5 p-3" aria-label="全部来源合计">
      <summary className="cursor-pointer select-none text-sm font-medium">
        全部来源合计 <span className="font-mono text-amber-700 dark:text-amber-400">≈ {formatMonitorLedgerUsd(total)}</span>
        <span className="font-mono text-xs text-muted-foreground"> · {total.tokens.toLocaleString('en-US')} Token</span>
        {extra.tokens > 0 && <span className="text-xs text-muted-foreground"> · 会话之外 {formatMonitorLedgerUsd(extra)}</span>}
      </summary>
      <div className="mt-2 divide-y divide-border/60 text-xs">
        {rows.map(row => (
          <div key={row.key} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 py-1.5">
            <span>{row.label}<span className="ml-1.5 text-[11px] text-muted-foreground">{row.items}</span></span>
            <span className="font-mono">
              <span className="text-muted-foreground">{row.amount.tokens.toLocaleString('en-US')} Token</span>
              <span className="ml-2 font-semibold">{formatMonitorLedgerUsd(row.amount)}</span>
            </span>
          </div>
        ))}
      </div>
      <p className="mt-2 text-[11px] leading-relaxed text-muted-foreground">
        {ledger.scanning ? '正在扫描子代理、旧线程和 AGY 原生记录，数字还会增加。' : ''}
        下方各模型用量只含当前列出的会话。AGY 补充部分只计超出已入账会话的用量，是下限。
        {total.unpriced > 0 ? `${total.unpriced.toLocaleString('en-US')} Token 暂无可靠价格，未计入费用。` : ''}
      </p>
    </details>
  );
}
