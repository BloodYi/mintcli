import { ChartNoAxesCombined, Gauge, RefreshCw, X } from 'lucide-react';
import { useEffect, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import type { AgentConnectionChoice, MonitorUsageLedger } from '@/shared/types';
import { Dialog, DialogContent, DialogTrigger } from '@/shared/ui/Dialog';
import { describeMonitorSupplement, formatMonitorLedgerUsd, quotaTone, sumMonitorLedger } from '@/shared/utils';

type QuotaWindow = {
  bucket: string;
  model?: string;
  type?: string;
  minutes?: number;
  remainingPercent: number | null;
  note?: string;
  description?: string;
  included?: boolean;
  payg?: boolean;
};
type Quota = {
  connectionId: string;
  status?: string;
  authExpired?: boolean;
  quotaMode?: string;
  planType?: string;
  checkedAt?: number;
  cached?: boolean;
  stale?: boolean;
  reason?: string;
  dashboardUrl?: string;
  windows: QuotaWindow[];
};
type QuotasSummaryPayload = {
  connections: AgentConnectionChoice[];
  quotas: Record<string, Quota>;
  warning?: string;
  refreshing?: boolean;
  progress?: { done: number; total: number };
  checkedAt?: number;
};
type Balance = { account: AgentConnectionChoice; quota?: Quota };
type Usage = MonitorUsageLedger & { missing: number; checkedAt: number };
const LABELS: Record<string, string> = {
  chatgpt: 'Codex', codex: 'Codex', gpt: 'GPT', claude: 'Claude', antigravity: 'Antigravity',
  opencode: 'OpenCode', cursor: 'Cursor', api: 'API',
};

const PROVIDER_ORDER: Record<string, number> = {
  codex: 0,
  claude: 1,
  gpt: 2,
  antigravity: 3,
  cursor: 4,
  opencode: 5,
  api: 6,
};

const CODEX_PLAN_LABELS = new Map<string, string>([
  ['free', 'Free'],
  ['go', 'Go'],
  ['plus', 'Plus'],
  ['pro', 'Pro 20x'],
  ['prolite', 'Pro 5x'],
  ['promax', 'Pro Max'],
  ['team', 'Team Standard'],
  ['business', 'Business Standard'],
  ['self_serve_business_prolite', 'Team Premium 5x'],
  ['self_serve_business_usage_based', 'Business Usage'],
  ['enterprise', 'Enterprise'],
  ['ent26', 'Enterprise'],
  ['enterprise_cbp_automation', 'Enterprise'],
  ['enterprise_cbp_trial', 'Enterprise'],
  ['enterprise_cbp_usage_based', 'Enterprise'],
  ['edu', 'Edu'],
  ['education', 'Edu'],
  ['edu_plus', 'Edu Plus'],
  ['edu_pro', 'Edu Pro'],
  ['sci', 'Sci'],
  ['sci_plus', 'Sci Plus'],
]);

const CLAUDE_PLAN_LABELS = new Map<string, string>([
  ['claude_max', 'Max'],
  ['max', 'Max'],
  ['claude_pro', 'Pro'],
  ['pro', 'Pro'],
  ['claude_team', 'Team'],
  ['team', 'Team'],
  ['claude_enterprise', 'Enterprise'],
  ['enterprise', 'Enterprise'],
  ['claude_free', 'Free'],
  ['free', 'Free'],
]);

function normalizeProviderKey(kind: string): string {
  const lower = (kind || '').trim().toLowerCase();
  if (lower === 'chatgpt' || lower === 'codex') return 'codex';
  return lower;
}

/** Antigravity FreePro and non-Pro / starter accounts belong in a standalone "无订阅" group rather than labeled tiers. */
function isAntigravityUnsubscribed(rawPlan?: string | null): boolean {
  const normalized = (rawPlan ?? '').trim().toLowerCase().replace(/[_-]+/g, ' ');
  if (!normalized) return true;
  if (normalized === 'freepro' || normalized === 'free pro') return true;
  if (
    normalized === 'free'
    || normalized === 'free tier'
    || normalized === 'standard'
    || normalized === 'standard tier'
    || normalized === 'legacy'
    || normalized === 'legacy tier'
    || normalized === 'edu'
    || normalized === 'none'
    || normalized === 'starter'
  ) return true;
  return /\b(starter|free|trial|unsubscribed)\b/.test(normalized);
}

function formatPlanLabel(providerKey: string, raw?: string | null): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return '';
  const lower = trimmed.toLowerCase();
  if (lower === 'unknown') return '';
  const snake = lower.replace(/[\s-]+/g, '_');
  if (providerKey === 'codex' || providerKey === 'gpt') {
    const mapped = CODEX_PLAN_LABELS.get(lower) ?? CODEX_PLAN_LABELS.get(snake);
    if (mapped) return mapped;
    return trimmed === lower
      ? lower.split(/[\s_-]+/).filter(Boolean).map(w => w[0].toUpperCase() + w.slice(1)).join(' ')
      : trimmed;
  }
  if (providerKey === 'claude') {
    const mapped = CLAUDE_PLAN_LABELS.get(lower) ?? CLAUDE_PLAN_LABELS.get(snake);
    if (mapped) return mapped;
    return trimmed === lower
      ? lower.split(/[\s_-]+/).filter(Boolean).map(w => w[0].toUpperCase() + w.slice(1)).join(' ')
      : trimmed;
  }
  return trimmed;
}

function resolveAccountPlan(account: AgentConnectionChoice, quota?: Quota): {
  providerKey: string;
  providerLabel: string;
  plan: string;
  unsubscribed: boolean;
} {
  const providerKey = normalizeProviderKey(account.kind);
  const providerLabel = LABELS[providerKey] || LABELS[account.kind] || account.kind;
  if (providerKey === 'antigravity') {
    const raw = (quota?.planType || account.subscriptionTier || '').trim();
    if (isAntigravityUnsubscribed(raw)) {
      return { providerKey, providerLabel, plan: '', unsubscribed: true };
    }
    return { providerKey, providerLabel, plan: raw, unsubscribed: false };
  }
  const fromQuota = formatPlanLabel(providerKey, quota?.planType);
  const fromAccount = formatPlanLabel(providerKey, account.subscriptionTier);
  let plan = fromQuota || fromAccount;
  if (fromQuota && fromAccount && fromAccount.toLowerCase().startsWith(fromQuota.toLowerCase() + ' ')) {
    plan = fromAccount;
  }
  return { providerKey, providerLabel, plan, unsubscribed: false };
}

function formatDuration(minutes?: number): string {
  if (!minutes || !Number.isFinite(minutes) || minutes <= 0) return '';
  if (minutes % 1440 === 0) return `${minutes / 1440} 天`;
  if (minutes % 60 === 0) return `${minutes / 60} 小时`;
  return `${minutes} 分钟`;
}

function normalizeWindow(providerKey: string, window: QuotaWindow): {
  key: string;
  label: string;
  sortOrder: number;
} {
  if (providerKey === 'antigravity') {
    const rawModel = (window.model || '').trim();
    const normModel = rawModel.toLowerCase();
    const modelLabel = /^gemini models$/i.test(rawModel)
      ? 'Gemini 模型'
      : /^claude and gpt models$/i.test(rawModel)
        ? 'Claude 与 GPT 模型'
        : rawModel;

    const rawType = (window.type || '').trim().toLowerCase();
    const rawBucket = (window.bucket || '').trim();
    const lowerBucket = rawBucket.toLowerCase();
    const normType = (rawType === 'weekly' || rawType === 'five_hour' || rawType === 'daily')
      ? rawType
      : (/^weekly\b|每周/.test(lowerBucket) ? 'weekly'
        : /^five[\s_-]*hour\b|^5\s*小时/.test(lowerBucket) ? 'five_hour'
        : /^daily\b|每日/.test(lowerBucket) ? 'daily'
        : lowerBucket);

    const bucketLabel = normType === 'weekly'
      ? '每周配额'
      : normType === 'five_hour'
        ? '5 小时配额'
        : normType === 'daily'
          ? '每日配额'
          : rawBucket;

    const label = [modelLabel, bucketLabel].filter(Boolean).join(' · ') || '配额';
    const modelRank = normModel === 'gemini models' ? 0 : normModel === 'claude and gpt models' ? 1 : 2;
    const typeRank = normType === 'weekly' ? 0 : normType === 'five_hour' ? 1 : normType === 'daily' ? 2 : 3;
    return {
      key: JSON.stringify([normModel, normType]),
      label,
      sortOrder: modelRank * 10 + typeRank,
    };
  }

  const duration = formatDuration(window.minutes);
  const rawModel = (window.model || '').trim();
  const rawBucket = (window.bucket || '').trim();
  const redundantCodexBucket = (providerKey === 'codex' || providerKey === 'gpt')
    && /^(codex|chatgpt|gpt)$/i.test(rawBucket)
    && Boolean(duration);
  const effectiveBucket = redundantCodexBucket ? '' : rawBucket;
  const effectiveDuration = duration && effectiveBucket.toLowerCase().includes(duration.toLowerCase()) ? '' : duration;

  const parts: string[] = [];
  const seen = new Set<string>();
  for (const part of [rawModel, effectiveBucket, effectiveDuration]) {
    if (!part) continue;
    const lower = part.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    parts.push(part);
  }
  const label = parts.join(' · ') || '配额';
  const key = JSON.stringify([
    rawModel.toLowerCase(),
    effectiveBucket.toLowerCase(),
    (window.type || '').trim().toLowerCase(),
    window.minutes ?? null,
  ]);
  const sortOrder = typeof window.minutes === 'number' && window.minutes > 0
    ? window.minutes
    : (/^5\s*小时/.test(label) ? 300 : /^7\s*天/.test(label) ? 10080 : 100000);
  return { key, label, sortOrder };
}

type WindowAggregate = {
  key: string;
  label: string;
  sortOrder: number;
  values: Map<string, number>;
};

type CardGroup = {
  key: string;
  providerKey: string;
  title: string;
  plan: string;
  unsubscribed: boolean;
  accountIds: Set<string>;
  windows: Map<string, WindowAggregate>;
};

function WindowMeter({ win }: { win: WindowAggregate }) {
  const sum = [...win.values.values()].reduce((a, b) => a + b, 0);
  const average = sum / win.values.size;
  const tone = quotaTone(average);
  return <div className="space-y-1">
    <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 tabular-nums">
      <span className="break-words text-xs font-medium text-foreground/90">{win.label}</span>
      <div className="ml-auto flex items-baseline gap-2">
        <strong className={'text-xs ' + tone.text}>剩余 {Number((sum / 100).toFixed(3))} / {win.values.size} 份</strong>
        <span className="text-[11px] text-muted-foreground">平均 {Number(average.toFixed(1))}%</span>
      </div>
    </div>
    <div className="h-1.5 overflow-hidden rounded-full bg-muted">
      <div className={'h-full ' + tone.fill} style={{ width: average + '%' }} />
    </div>
  </div>;
}

type ManagedGroup = {
  key: string;
  providerKey: string;
  title: string;
  plan: string;
  accountNames: string[];
  notes: { model: string; bucket: string; note: string; included?: boolean }[];
  dashboardUrl?: string;
  reason?: string;
};

function isManagedSnapshot(quota?: Quota): boolean {
  if (!quota) return false;
  if (quota.status === 'managed' || quota.quotaMode === 'managed') return true;
  return Boolean(quota.windows?.length) && quota.windows.every(w => w.type === 'managed');
}

function isAuthExpiredBalance(account: AgentConnectionChoice, quota?: Quota): boolean {
  return Boolean(account.authExpired || quota?.status === 'auth_expired' || quota?.authExpired);
}

function localizedModelGroupName(name?: string): string {
  const raw = (name || '').trim();
  if (/^gemini models$/i.test(raw)) return 'Gemini 模型';
  if (/^claude and gpt models$/i.test(raw)) return 'Claude 与 GPT 模型';
  if (/^third-party models$/i.test(raw)) return '第三方模型';
  return raw;
}

function QuotaSummary({ balances }: { balances: Balance[] }) {
  const subscribedGroups = new Map<string, CardGroup>();
  const managedGroups = new Map<string, ManagedGroup>();
  let unsubscribedGroup: CardGroup | null = null;
  const unavailable: { name: string; reason?: string }[] = [];
  const expiredAccounts: { name: string; reason?: string }[] = [];
  let latestCheckedAt = 0;
  let staleCount = 0;

  for (const { account, quota } of balances) {
    if (isAuthExpiredBalance(account, quota)) {
      const entry = { name: account.name, reason: quota?.reason || '授权已失效，请重新登录' };
      expiredAccounts.push(entry);
      unavailable.push(entry);
      continue;
    }
    const resolved = resolveAccountPlan(account, quota);
    let measured = false;
    for (const window of quota?.windows ?? []) {
      const percent = window.remainingPercent;
      if (typeof percent !== 'number' || !Number.isFinite(percent) || percent < 0 || percent > 100) continue;
      const win = normalizeWindow(resolved.providerKey, window);
      let group: CardGroup;
      if (resolved.unsubscribed) {
        if (!unsubscribedGroup) {
          unsubscribedGroup = {
            key: '__unsubscribed__',
            providerKey: resolved.providerKey,
            title: '无订阅',
            plan: '',
            unsubscribed: true,
            accountIds: new Set<string>(),
            windows: new Map<string, WindowAggregate>(),
          };
        }
        group = unsubscribedGroup;
      } else {
        const key = JSON.stringify([resolved.providerKey, resolved.plan.toLowerCase()]);
        const title = [resolved.providerLabel, resolved.plan].filter(Boolean).join(' · ');
        const existing = subscribedGroups.get(key);
        if (existing) {
          group = existing;
        } else {
          group = {
            key,
            providerKey: resolved.providerKey,
            title,
            plan: resolved.plan,
            unsubscribed: false,
            accountIds: new Set<string>(),
            windows: new Map<string, WindowAggregate>(),
          };
          subscribedGroups.set(key, group);
        }
      }
      group.accountIds.add(account.id);
      const aggregate = group.windows.get(win.key) ?? {
        key: win.key,
        label: win.label,
        sortOrder: win.sortOrder,
        values: new Map<string, number>(),
      };
      aggregate.values.set(account.id, percent);
      group.windows.set(win.key, aggregate);
      measured = true;
    }
    if (measured) {
      if (quota?.checkedAt && quota.checkedAt > latestCheckedAt) latestCheckedAt = quota.checkedAt;
      if (quota?.stale) staleCount += 1;
    } else if (isManagedSnapshot(quota)) {
      const plan = resolved.plan || '组织配额';
      const key = JSON.stringify([resolved.providerKey, plan.toLowerCase()]);
      const title = [resolved.providerLabel, plan].filter(Boolean).join(' · ');
      const existing = managedGroups.get(key);
      if (existing) {
        existing.accountNames.push(account.name);
      } else {
        managedGroups.set(key, {
          key,
          providerKey: resolved.providerKey,
          title,
          plan,
          accountNames: [account.name],
          notes: (quota?.windows ?? [])
            .filter(w => w.type === 'managed')
            .map(w => ({
              model: localizedModelGroupName(w.model || w.bucket),
              bucket: w.bucket,
              note: w.note || w.description || '',
              included: w.included,
            })),
          dashboardUrl: quota?.dashboardUrl,
          reason: quota?.reason,
        });
      }
      if (quota?.checkedAt && quota.checkedAt > latestCheckedAt) latestCheckedAt = quota.checkedAt;
      if (quota?.stale) staleCount += 1;
    } else {
      unavailable.push({ name: account.name, reason: quota?.reason });
    }
  }

  const orderedGroups = [...subscribedGroups.values()].sort((a, b) => {
    const rankDiff = (PROVIDER_ORDER[a.providerKey] ?? 99) - (PROVIDER_ORDER[b.providerKey] ?? 99);
    if (rankDiff !== 0) return rankDiff;
    return a.plan.localeCompare(b.plan);
  });
  const orderedManagedGroups = [...managedGroups.values()].sort((a, b) => a.title.localeCompare(b.title));

  return <>
    <p className="text-xs leading-5 text-muted-foreground">
      已读取 {balances.length - unavailable.length} / {balances.length} 个账号。同平台相同订阅的账号合并统计（不同订阅分开），Antigravity 非付费订阅账号单独归入「无订阅」；同组每个账号等权，100% 折算为 1 份。
      {latestCheckedAt > 0 && <>（已持久保存，最近更新 {new Date(latestCheckedAt).toLocaleTimeString()}）</>}
      {staleCount > 0 && <> 其中 {staleCount} 个账号暂显示上次保存的快照。</>}
    </p>
    {orderedGroups.map(group => {
      const windows = [...group.windows.values()].sort((a, b) => a.sortOrder - b.sortOrder || a.label.localeCompare(b.label));
      return <section key={group.key} aria-label={group.title} className="space-y-3 rounded-xl border p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="break-words text-sm font-semibold text-foreground">{group.title}</h3>
          <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium tabular-nums text-muted-foreground">
            {group.accountIds.size} 个账号
          </span>
        </div>
        <div className="space-y-2.5">
          {windows.map(win => <WindowMeter key={win.key} win={win} />)}
        </div>
      </section>;
    })}
    {orderedManagedGroups.map(group => (
      <section key={group.key} aria-label={group.title} className="space-y-2.5 rounded-xl border border-emerald-500/25 bg-emerald-500/[0.03] p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="break-words text-sm font-semibold text-foreground">{group.title}</h3>
          <span className="rounded-full bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
            组织托管 · {group.accountNames.length} 个账号
          </span>
        </div>
        {group.notes.length > 0 ? (
          <div className="space-y-1.5 text-xs">
            {group.notes.map((item, idx) => (
              <div key={idx} className="rounded-lg border border-border/60 bg-background/80 px-2.5 py-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-foreground/90">{item.model}</span>
                  <span className="text-[10.5px] text-muted-foreground">{item.bucket}</span>
                </div>
                {item.note && <p className="mt-0.5 text-[11px] text-muted-foreground">{item.note}</p>}
              </div>
            ))}
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">{group.reason || '企业/团队共享配额由管理员统一管理，无个人百分比窗口。'}</p>
        )}
        {group.dashboardUrl === 'https://gemini.admin.google.com' && (
          <a href={group.dashboardUrl} target="_blank" rel="noopener noreferrer" className="inline-block text-[11px] font-medium text-primary underline underline-offset-2">
            前往 Gemini 管理后台查看 ↗
          </a>
        )}
      </section>
    ))}
    {unsubscribedGroup && (
      <div className={orderedGroups.length > 0 ? 'border-t border-border/70 pt-3' : undefined}>
        <section aria-label="无订阅" className="space-y-3 rounded-xl border border-dashed border-border bg-muted/15 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="break-words text-sm font-semibold text-foreground">无订阅</h3>
            <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium tabular-nums text-muted-foreground">
              Antigravity · {unsubscribedGroup.accountIds.size} 个账号
            </span>
          </div>
          <div className="space-y-2.5">
            {[...unsubscribedGroup.windows.values()]
              .sort((a, b) => a.sortOrder - b.sortOrder || a.label.localeCompare(b.label))
              .map(win => <WindowMeter key={win.key} win={win} />)}
          </div>
        </section>
      </div>
    )}
    {balances.length > 0 && <details className="rounded-xl border border-border/80 bg-muted/20 p-3 text-xs">
      <summary className="cursor-pointer select-none font-medium text-muted-foreground hover:text-foreground">
        各账号明细（{balances.length}）
      </summary>
      <div className="mt-2 divide-y divide-border/60">
        {balances.map(({ account, quota }) => {
          const resolved = resolveAccountPlan(account, quota);
          const expired = isAuthExpiredBalance(account, quota);
          const metaLabel = resolved.unsubscribed
            ? `${resolved.providerLabel} · 无订阅`
            : [resolved.providerLabel, resolved.plan].filter(Boolean).join(' · ');
          const validWindows = expired
            ? []
            : (quota?.windows ?? []).filter(
                w => typeof w.remainingPercent === 'number' && Number.isFinite(w.remainingPercent),
              );
          return <div key={account.id} className="space-y-1 py-2">
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <span className="break-all font-medium text-foreground">
                {account.name}
                <span className="ml-1.5 font-normal text-muted-foreground">
                  {metaLabel}
                </span>
              </span>
              {quota?.checkedAt ? (
                <span className="text-[11px] text-muted-foreground">
                  {expired ? '已失效 ' : quota.stale ? '已保存（待刷新） ' : ''}{new Date(quota.checkedAt).toLocaleTimeString()}
                </span>
              ) : null}
            </div>
            {expired ? (
              <p className="text-[11px] font-medium text-amber-700 dark:text-amber-400">
                {quota?.reason || '授权已失效，请重新登录'}
              </p>
            ) : validWindows.length > 0 ? (
              <div className="flex flex-wrap gap-1.5 tabular-nums">
                {validWindows.map((w, idx) => {
                  const tone = quotaTone(w.remainingPercent ?? 0);
                  const label = normalizeWindow(resolved.providerKey, w).label;
                  return <span key={idx} className="rounded-md border border-border/70 bg-background px-2 py-0.5 text-[11px]">
                    <span className="text-muted-foreground">{label}: </span>
                    <strong className={tone.text}>{Number((w.remainingPercent ?? 0).toFixed(1))}%</strong>
                  </span>;
                })}
              </div>
            ) : isManagedSnapshot(quota) ? (
              <div className="flex flex-wrap gap-1.5">
                {(quota?.windows ?? []).filter(w => w.type === 'managed').map((w, idx) => (
                  <span key={idx} title={w.description || w.note} className="rounded-md border border-emerald-500/25 bg-emerald-500/5 px-2 py-0.5 text-[11px] text-emerald-700 dark:text-emerald-400">
                    {localizedModelGroupName(w.model)}：{w.note || w.bucket}
                  </span>
                ))}
                {!(quota?.windows ?? []).some(w => w.type === 'managed') && (
                  <p className="text-[11px] text-muted-foreground">{quota?.reason || '企业/团队共享配额（管理员托管）'}</p>
                )}
              </div>
            ) : (
              <p className="text-[11px] text-muted-foreground">{quota?.reason || '暂无额度数据'}</p>
            )}
          </div>;
        })}
      </div>
    </details>}
    {expiredAccounts.length > 0 && (
      <p role="alert" className="break-words rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs font-medium text-amber-700 dark:text-amber-400">
        授权已失效，请重新登录：{expiredAccounts.map(item => item.name).join('、')}
      </p>
    )}
    {unavailable.length > expiredAccounts.length && (
      <p className="break-words text-xs text-muted-foreground">
        暂无额度数据，未计入合计的账号有 {unavailable.filter(item => !expiredAccounts.includes(item)).map(item => item.name).join('、')}
      </p>
    )}
    {!balances.length && <p className="text-sm">暂无已连接账号</p>}
  </>;
}

function UsageSummary({ usage }: { usage: Usage }) {
  const total = sumMonitorLedger([...usage.providers, ...usage.supplement]);
  const extra = sumMonitorLedger(usage.supplement);
  return <>
    <div className="grid gap-3 rounded-xl border bg-muted/40 p-4 tabular-nums sm:grid-cols-2">
      <div><p className="text-xs text-muted-foreground">累计 Token</p><strong className="break-all text-xl">{total.tokens.toLocaleString('en-US')}</strong></div>
      <div><p className="text-xs text-muted-foreground">预估 API 费用（USD）</p><strong className="text-xl">{formatMonitorLedgerUsd(total)}</strong></div>
    </div>
    {usage.scanning && <p role="status" className="text-xs text-muted-foreground">正在扫描子代理、旧线程和 AGY 原生记录，数字还会增加…</p>}
    <div className="divide-y text-sm">
      {usage.providers.map(row => <div key={row.provider} className="flex flex-wrap items-center justify-between gap-2 py-3">
        <div><span className="font-medium">{LABELS[row.provider] || row.provider}</span><p className="text-xs text-muted-foreground">{row.sessions} 个会话</p></div>
        <div className="text-right tabular-nums">{row.tokens.toLocaleString('en-US')} Token<p className="text-xs text-muted-foreground">{formatMonitorLedgerUsd(row)}</p></div>
      </div>)}
    </div>
    {usage.supplement.length > 0 && <section aria-label="会话之外的用量" className="rounded-xl border px-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b py-2.5"><h3 className="font-medium">会话之外的用量</h3><span className="text-xs tabular-nums text-muted-foreground">+{formatMonitorLedgerUsd(extra)}</span></div>
      <div className="divide-y">{usage.supplement.map(row => {
        const { label, items } = describeMonitorSupplement(row);
        return <div key={row.source} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
          <div><span>{label}</span><p className="text-xs text-muted-foreground">{items}</p></div>
          <div className="text-right tabular-nums">{row.tokens.toLocaleString('en-US')} Token<p className="text-xs text-muted-foreground">{formatMonitorLedgerUsd(row)}</p></div>
        </div>;
      })}</div>
    </section>}
    <div className="space-y-1 text-xs leading-5 text-muted-foreground">
      {total.unpriced > 0 && <p className="text-amber-700 dark:text-amber-400">{total.unpriced.toLocaleString('en-US')} Token 暂无可靠价格，未计入费用。</p>}
      {usage.missing > 0 && <p>当前有 {usage.missing} 个会话未返回用量，已保存的统计仍保留。</p>}
      {usage.supplement.some(row => row.source.startsWith('agy-')) && <p>AGY 补充部分只计超出已入账会话的用量，不重复计算，因此是下限。</p>}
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
  // Live server-side background refresh progress for the quota summary.
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const busy = completed !== revision;
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let pollTimer: ReturnType<typeof setTimeout> | undefined;

    const applySummary = (summary: QuotasSummaryPayload) => {
      const balances: Balance[] = (summary.connections || []).map(account => {
        const snapshot = summary.quotas?.[account.id];
        return snapshot && snapshot.connectionId === account.id ? { account, quota: snapshot } : { account };
      });
      setResult(balances);
      setWarning(summary.warning || '');
      setProgress(summary.refreshing && summary.progress ? summary.progress : null);
    };

    async function load() {
      if (!quota) {
        // The first scan after a server start can outlast one request; show what is known and ask again.
        for (let attempt = 0; attempt < 20 && !signal.aborted; attempt += 1) {
          const usage = await readApiJson<Usage>(await api.tokenMonitor.lifetime(signal));
          if (signal.aborted) return;
          setResult(usage); setWarning(''); setProgress(null);
          if (!usage.scanning) return;
          await new Promise<void>(resolve => {
            pollTimer = setTimeout(resolve, 3000);
            signal.addEventListener('abort', () => resolve(), { once: true });
          });
        }
        return;
      }

      let summary = await readApiJson<QuotasSummaryPayload>(await api.agentConnections.quotas(revision > 0, signal));
      if (signal.aborted) return;
      applySummary(summary);

      // Poll lightly while the server finishes refreshing stale accounts in the background.
      let attempts = 0;
      while (!signal.aborted && summary.refreshing && attempts < 60) {
        attempts += 1;
        await new Promise<void>(resolve => {
          pollTimer = setTimeout(resolve, 1000);
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        if (signal.aborted) return;
        summary = await readApiJson<QuotasSummaryPayload>(await api.agentConnections.quotas(false, signal));
        if (!signal.aborted) applySummary(summary);
      }
      if (!signal.aborted) setProgress(null);
    }
    void load().catch(() => {
      if (!signal.aborted) setWarning('读取失败，请稍后刷新。');
    }).finally(() => {
      if (!signal.aborted) {
        setProgress(null);
        setCompleted(revision);
      }
    });
    return () => {
      if (pollTimer) clearTimeout(pollTimer);
      controller.abort();
    };
  }, [quota, revision]);

  return <>
    <div className="flex items-center gap-2 border-b px-4 py-3">
      <h2 className="flex-1 font-semibold">{quota ? '总额度' : '累计用量与费用'}</h2>
      <button type="button" aria-label="刷新" disabled={busy} onClick={() => setRevision(value => value + 1)} className="rounded-lg p-2 hover:bg-muted"><RefreshCw className={'h-4 w-4 ' + (busy ? 'animate-spin' : '')} /></button>
      <button type="button" aria-label="关闭" onClick={close} className="rounded-lg p-2 hover:bg-muted"><X className="h-4 w-4" /></button>
    </div>
    <div className="space-y-3 overflow-y-auto overscroll-contain p-4" aria-busy={busy}>
      {warning && <p role="alert" className="text-sm text-amber-700 dark:text-amber-400">{warning}</p>}
      {quota && busy && progress && progress.total > 0 && (
        <p role="status" className="rounded-lg border border-border/70 bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          正在后台刷新最新额度（{Math.min(progress.done, progress.total)} / {progress.total}），已保存的数据已优先展示…
        </p>
      )}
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
      <Icon className="h-4 w-4" />{!compact && <span>{title}</span>}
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
