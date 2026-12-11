import { Circle, CircleCheck, Plus, RefreshCw, Settings2 } from 'lucide-react';

import { ActionMenu, LLMProviderLogo } from '@/shared/ui';
import type { ActionMenuItem } from '@/shared/ui/ActionMenu';
import type { AgentConnectionChoice, AgentConnectionsCatalog } from '@/shared/types';
import { formatCompactAccountLabel } from '@/shared/utils';

type DesktopAccountSwitcherProps = {
  connections: AgentConnectionChoice[];
  active: AgentConnectionChoice | undefined;
  /** Kind → short provider label (Codex, Claude, agy…), shared with the account manager. */
  kindLabels: Record<string, string>;
  /** Item label suffix for API accounts (which agent they drive). */
  agentLabel: (item: AgentConnectionChoice) => string;
  /** True while a reply runs or a switch is pending; switching is refused then. */
  locked: boolean;
  /** Latest switch/manager feedback or catalog warning, shown in the menu header. */
  status: string;
  /** When plan tiers were last re-checked (first open of the day, or the refresh item). */
  entitlementCheck?: AgentConnectionsCatalog['entitlementCheck'];
  /** True while a manual entitlement refresh is running. */
  refreshing: boolean;
  onSelect: (id: string) => void;
  onManage: (item?: AgentConnectionChoice) => void;
  onRefreshEntitlements: () => void;
};

/** "今天 03:58" / "12-10 21:04" for the entitlement check line. */
function formatCheckTime(at: number): string {
  const date = new Date(at);
  const time = date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  return date.toDateString() === new Date().toDateString() ? `今天 ${time}` : `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${time}`;
}

/**
 * Used by the agent-connections module's AgentConnections in the desktop chat header: a chip with the active
 * account that opens a provider-grouped menu to switch, refresh entitlements or manage accounts.
 * Accounts that still need sign-in stay in the manager only, so every row here can be used right away.
 */
export function DesktopAccountSwitcher({ connections, active, kindLabels, agentLabel, locked, status, entitlementCheck, refreshing, onSelect, onManage, onRefreshEntitlements }: DesktopAccountSwitcherProps) {
  const usable = connections.filter(item => item.authorized || item.id === active?.id);
  const pendingCount = connections.length - usable.length;
  const verifyCount = usable.filter(item => item.verification?.required).length;
  const items: ActionMenuItem[] = usable.map((item, index) => {
    const isActive = item.id === active?.id;
    const blocked = Boolean(item.verification?.blocked);
    const startsGroup = index === 0 || usable[index - 1].kind !== item.kind;
    const groupSize = startsGroup ? usable.filter(other => other.kind === item.kind).length : 0;
    return {
      key: item.id,
      label: `${item.name}${agentLabel(item)}`,
      badge: blocked ? '需验证' : item.subscriptionTier || undefined,
      description: [item.email && item.email !== item.name ? item.email : '', item.authorized ? '' : '待登录',
        item.verification?.required ? (blocked ? 'Google 要求验证，点击去验证' : '需要 Google 验证') : '', isActive ? '当前使用' : '']
        .filter(Boolean).join(' · ') || undefined,
      icon: isActive ? CircleCheck : Circle,
      selected: isActive,
      // Other accounts wait until the running reply finishes.
      disabled: locked && !isActive,
      showDividerBefore: startsGroup && index > 0,
      section: startsGroup ? <>
        <LLMProviderLogo provider={item.provider} className="h-3 w-3" />
        <span>{kindLabels[item.kind] || item.kind}</span>
        {groupSize > 1 && <span className="font-normal">· {groupSize}</span>}
      </> : undefined,
      // An account Google has blocked until verification cannot answer; open its verification panel instead.
      onSelect: () => blocked && !isActive ? onManage(item) : onSelect(item.id),
    };
  });
  items.push(
    {
      key: 'refresh-entitlements',
      label: refreshing ? '正在检查账号权益…' : '重新检查账号权益',
      description: entitlementCheck ? `上次检查：${formatCheckTime(entitlementCheck.checkedAt)}${entitlementCheck.trigger === 'daily' ? '（每日首次打开）' : ''}` : '每天首次打开时自动检查',
      icon: RefreshCw,
      loading: refreshing,
      closeOnSelect: false,
      showDividerBefore: items.length > 0,
      onSelect: onRefreshEntitlements,
    },
    { key: 'manage', label: '管理账号…' + ([pendingCount > 0 ? `${pendingCount} 个待登录` : '', verifyCount > 0 ? `${verifyCount} 个需验证` : ''].filter(Boolean).join('，').replace(/^(.+)$/, '（$1）')), icon: Settings2, onSelect: () => onManage(active) },
    { key: 'add', label: '添加账号 / API', icon: Plus, onSelect: () => onManage() },
  );

  const activeEmail = active?.email && active.email !== active.name ? active.email : '';
  const title = active ? [kindLabels[active.kind] || active.kind, active.name, activeEmail, active.subscriptionTier].filter(Boolean).join(' · ') : '请添加或选择账号';
  return <ActionMenu
    label={title}
    ariaLabel="切换账号"
    items={items}
    portal
    align="left"
    variant="ghost"
    triggerClassName="h-8 min-w-0 max-w-[20rem] gap-1.5 rounded-full border border-border/60 bg-muted/40 px-2.5 text-xs font-medium hover:bg-muted"
    menuClassName="max-h-[min(70vh,36rem)] w-[320px] overflow-y-auto"
    header={<div className="mb-1 border-b border-border px-3 pb-2 pt-1.5 text-xs">
      <p className="text-[11px] text-muted-foreground">当前账号</p>
      {active ? <div className="mt-1 flex min-w-0 items-center gap-1.5" title={title}>
        <LLMProviderLogo provider={active.provider} className="h-3.5 w-3.5 shrink-0" />
        <span className="min-w-0 truncate text-sm font-medium text-foreground">{kindLabels[active.kind] || active.kind} · {active.name}</span>
        {active.subscriptionTier && <span className="shrink-0 rounded-full bg-primary/10 px-1.5 py-px text-[10px] font-semibold leading-4 text-primary">{active.subscriptionTier}</span>}
      </div> : <p className="mt-1 text-sm font-medium text-foreground">请添加或选择账号</p>}
      {activeEmail && <p className="mt-0.5 truncate pl-5 text-muted-foreground">{activeEmail}</p>}
      {locked && <p className="mt-1 text-muted-foreground">回复生成中，结束后才能切换账号</p>}
      {status && <p role="status" className="mt-1 text-amber-600 dark:text-amber-400">{status}</p>}
    </div>}
    triggerContent={<>
      {active && <LLMProviderLogo provider={active.provider} className="h-3.5 w-3.5 shrink-0" />}
      <span className="min-w-0 truncate" title={title}>{active ? formatCompactAccountLabel(active) : '选择账号'}</span>
      {active?.subscriptionTier && !active.verification?.blocked && <span className="shrink-0 rounded-full bg-primary/10 px-1.5 py-px text-[10px] font-semibold leading-4 text-primary">{active.subscriptionTier}</span>}
      {active?.verification?.required && <span className="shrink-0 rounded-full bg-amber-500/15 px-1.5 py-px text-[10px] font-semibold leading-4 text-amber-700 dark:text-amber-400">需验证</span>}
      {active && !active.authorized && <span className="shrink-0 text-[10px] text-amber-600 dark:text-amber-400">待登录</span>}
      {status && <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500" />}
    </>}
  />;
}
