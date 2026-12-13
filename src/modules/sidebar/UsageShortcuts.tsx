import { ChartNoAxesCombined, Gauge, RefreshCw, X } from 'lucide-react';
import { useEffect, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import type { AgentConnectionChoice, AgentConnectionsCatalog } from '@/shared/types';
import { Dialog, DialogContent, DialogTrigger } from '@/shared/ui/Dialog';
import { formatMonitorUsd, quotaTone } from '@/shared/utils';

type Quota = {
  connectionId: string;
  planType?: string;
  windows: { bucket: string; model?: string; type?: string; minutes?: number; remainingPercent: number | null }[];
};
type Balance = { account: AgentConnectionChoice; quota?: Quota };
type Usage = {
  providers: { provider: string; tokens: number; usd: number; unpriced: number; sessions: number }[];
  missing: number;
  checkedAt: number;
};
const LABELS: Record<string, string> = {
  chatgpt: 'Codex', codex: 'Codex', claude: 'Claude', antigravity: 'Antigravity',
  opencode: 'OpenCode', cursor: 'Cursor', api: 'API',
};

function QuotaSummary({ balances }: { balances: Balance[] }) {
  const groups = new Map<string, { name: string; values: Map<string, number> }>();
  const unavailable: string[] = [];
  for (const { account, quota } of balances) {
    const plan = quota?.planType || account.subscriptionTier;
    const provider = LABELS[account.kind] || account.kind;
    let measured = false;
    for (const window of quota?.windows ?? []) {
      const percent = window.remainingPercent;
      if (typeof percent !== 'number' || !Number.isFinite(percent) || percent < 0 || percent > 100) continue;
      const minutes = window.minutes;
      const duration = !minutes ? '' : minutes % 1440 === 0 ? minutes / 1440 + ' 天'
        : minutes % 60 === 0 ? minutes / 60 + ' 小时' : minutes + ' 分钟';
      const parts = [provider, plan, window.model || account.model, window.bucket, duration];
      const name = [...new Set(parts.filter(Boolean))].join(' · ');
      const key = JSON.stringify([account.kind, plan, window.model || account.model, window.bucket, window.type, minutes]);
      const group = groups.get(key) ?? { name, values: new Map<string, number>() };
      group.values.set(account.id, percent);
      groups.set(key, group);
      measured = true;
    }
    if (!measured) unavailable.push(account.name);
  }

  return <>
    <p className="text-xs leading-5 text-muted-foreground">已读取 {balances.length - unavailable.length} / {balances.length} 个账号。按套餐和额度窗口分别统计，同组每个账号等权，100% 折算为 1 份。</p>
    {[...groups].map(([key, { name, values }]) => {
      const sum = [...values.values()].reduce((a, b) => a + b, 0);
      const average = sum / values.size;
      const tone = quotaTone(average);
      return <div key={key} className="space-y-2 rounded-xl border p-3">
        <h3 className="break-words text-sm font-medium">{name}</h3>
        <div className="flex items-baseline justify-between gap-2 tabular-nums">
          <strong className={tone.text}>剩余 {Number((sum / 100).toFixed(3))} / {values.size} 份</strong>
          <span className="text-xs text-muted-foreground">平均 {Number(average.toFixed(1))}%</span>
        </div>
        <div className="h-1.5 overflow-hidden rounded-full bg-muted"><div className={'h-full ' + tone.fill} style={{ width: average + '%' }} /></div>
      </div>;
    })}
    {unavailable.length > 0 && <p className="break-words text-xs text-muted-foreground">暂无额度数据，未计入合计的账号有 {unavailable.join('、')}</p>}
    {!balances.length && <p className="text-sm">暂无已连接账号</p>}
  </>;
}

function UsageSummary({ usage }: { usage: Usage }) {
  const total = usage.providers.reduce((sum, row) => ({
    tokens: sum.tokens + row.tokens, usd: sum.usd + row.usd, unpriced: sum.unpriced + row.unpriced,
  }), { tokens: 0, usd: 0, unpriced: 0 });
  const amount = (row: typeof total) => row.tokens && row.tokens === row.unpriced ? '未计价' : formatMonitorUsd(row.usd);
  return <>
    <div className="grid gap-3 rounded-xl border bg-muted/40 p-4 tabular-nums sm:grid-cols-2">
      <div><p className="text-xs text-muted-foreground">累计 Token</p><strong className="break-all text-xl">{total.tokens.toLocaleString('en-US')}</strong></div>
      <div><p className="text-xs text-muted-foreground">预估 API 费用（USD）</p><strong className="text-xl">{amount(total)}</strong></div>
    </div>
    <div className="divide-y text-sm">
      {usage.providers.map(row => <div key={row.provider} className="flex flex-wrap items-center justify-between gap-2 py-3">
        <div><span className="font-medium">{LABELS[row.provider] || row.provider}</span><p className="text-xs text-muted-foreground">{row.sessions} 个会话</p></div>
        <div className="text-right tabular-nums">{row.tokens.toLocaleString('en-US')} Token<p className="text-xs text-muted-foreground">{amount(row)}</p></div>
      </div>)}
    </div>
    <div className="space-y-1 text-xs leading-5 text-muted-foreground">
      {total.unpriced > 0 && <p className="text-amber-700 dark:text-amber-400">{total.unpriced.toLocaleString('en-US')} Token 暂无可靠价格，未计入费用。</p>}
      {usage.missing > 0 && <p>当前有 {usage.missing} 个会话未返回用量，已保存的统计仍保留。</p>}
      <p>统计本服务可读取的历史用量，已入账数据在归档或删除后保留。费用按模型公开 API 价格估算，包含订阅账号的等价用量，实际扣费以账单为准。</p>
      <p>更新于 {new Date(usage.checkedAt).toLocaleString()}</p>
    </div>
  </>;
}

function Dashboard({ quota, close }: { quota: boolean; close: () => void }) {
  // Retain the last successful result during refresh and distinguish failures from zero usage.
  const [result, setResult] = useState<Usage | Balance[] | null>(null);
  // A new revision requests fresh account windows without polling closed dialogs.
  const [revision, setRevision] = useState(0);
  // Track completion independently so the refresh button cannot start duplicate requests.
  const [completed, setCompleted] = useState(-1);
  // Show partial catalog warnings and failed reads alongside any previous data.
  const [warning, setWarning] = useState('');
  const busy = completed !== revision;
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      if (!quota) {
        const usage = await readApiJson<Usage>(await api.tokenMonitor.lifetime(signal));
        if (!signal.aborted) { setResult(usage); setWarning(''); }
        return;
      }
      const catalog = await readApiJson<AgentConnectionsCatalog>(await api.agentConnections.list());
      const balances: Balance[] = catalog.connections.map(account => ({ account }));
      // Limit simultaneous CLI calls even for installations with many connected accounts.
      let next = 0;
      async function worker() {
        while (!signal.aborted && next < balances.length) {
          const item = balances[next++];
          if (!item.account.authorized || item.account.verification?.blocked) continue;
          try {
            const snapshot = await readApiJson<Quota>(await api.agentConnections.quota(item.account.id, revision > 0));
            if (snapshot.connectionId === item.account.id) item.quota = snapshot;
          } catch { /* Missing accounts are displayed separately from empty quotas. */ }
        }
      }
      await Promise.all([worker(), worker(), worker()]);
      if (!signal.aborted) { setResult(balances); setWarning(catalog.warning || ''); }
    }
    void load().catch(() => {
      if (!signal.aborted) setWarning('读取失败，请稍后刷新。');
    }).finally(() => { if (!signal.aborted) setCompleted(revision); });
    return () => controller.abort();
  }, [quota, revision]);

  return <>
    <div className="flex items-center gap-2 border-b px-4 py-3">
      <h2 className="flex-1 font-semibold">{quota ? '总额度' : '累计用量与费用'}</h2>
      <button type="button" aria-label="刷新" disabled={busy} onClick={() => setRevision(value => value + 1)} className="rounded-lg p-2 hover:bg-muted"><RefreshCw className={'h-4 w-4 ' + (busy ? 'animate-spin' : '')} /></button>
      <button type="button" aria-label="关闭" onClick={close} className="rounded-lg p-2 hover:bg-muted"><X className="h-4 w-4" /></button>
    </div>
    <div className="space-y-3 overflow-y-auto overscroll-contain p-4" aria-busy={busy}>
      {warning && <p role="alert" className="text-sm text-amber-700 dark:text-amber-400">{warning}</p>}
      {busy && !result && <p role="status" className="py-6 text-center text-sm text-muted-foreground">{quota ? '正在汇总账号额度…' : '正在核对历史用量…'}</p>}
      {result && (Array.isArray(result) ? <QuotaSummary balances={result} /> : <UsageSummary usage={result} />)}
    </div>
  </>;
}

function Shortcut({ quota, compact }: { quota: boolean; compact: boolean }) {
  // The dialog owns focus and unmounts the dashboard on close to stop pending work.
  const [open, setOpen] = useState(false);
  const title = quota ? '总额度' : '累计用量';
  const Icon = quota ? Gauge : ChartNoAxesCombined;
  return <Dialog open={open} onOpenChange={setOpen}>
    <DialogTrigger aria-label={title} title={quota ? title : '累计 Token 与 API 费用'}
      className={'flex items-center justify-center gap-1.5 rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground ' + (compact ? 'h-8 w-8' : 'min-h-10 border text-xs')}>
      <Icon className="h-4 w-4" />{!compact && title}
    </DialogTrigger>
    <DialogContent aria-label={title} wrapperClassName="z-[200]" className="flex max-h-[85dvh] w-[calc(100%-2rem)] flex-col overflow-hidden">
      <Dashboard quota={quota} close={() => setOpen(false)} />
    </DialogContent>
  </Dialog>;
}

/** SidebarFooter and SidebarCollapsed expose the same dashboards without requiring a selected chat. */
export function UsageShortcuts({ compact = false }: { compact?: boolean }) {
  return <div className={compact ? 'grid gap-1' : 'mb-1 grid grid-cols-2 gap-2'}>
    <Shortcut quota compact={compact} /><Shortcut quota={false} compact={compact} />
  </div>;
}
