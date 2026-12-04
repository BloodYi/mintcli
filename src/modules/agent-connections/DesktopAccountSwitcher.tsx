import { Circle, CircleCheck, Plus, Settings2 } from 'lucide-react';

import { ActionMenu, LLMProviderLogo } from '@/shared/ui';
import type { ActionMenuItem } from '@/shared/ui/ActionMenu';
import type { AgentConnectionChoice } from '@/shared/types';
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
  onSelect: (id: string) => void;
  onManage: (item?: AgentConnectionChoice) => void;
};

/**
 * Desktop chat header chip: the active account (logo, name, tier) that opens a menu to switch or manage accounts.
 * Replaces the full-width account row so the transcript gets that height back.
 */
export function DesktopAccountSwitcher({ connections, active, kindLabels, agentLabel, locked, status, onSelect, onManage }: DesktopAccountSwitcherProps) {
  const items: ActionMenuItem[] = connections.map((item, index) => ({
    key: item.id,
    label: `${kindLabels[item.kind] || item.kind} · ${item.name}${agentLabel(item)}`,
    description: [item.email && item.email !== item.name ? item.email : '', item.subscriptionTier || '', item.authorized ? '' : '待登录', item.id === active?.id ? '当前使用' : '']
      .filter(Boolean).join(' · ') || undefined,
    icon: item.id === active?.id ? CircleCheck : Circle,
    // The active account is already in use; others wait until the running reply finishes.
    disabled: locked || item.id === active?.id,
    showDividerBefore: index > 0 && connections[index - 1].kind !== item.kind,
    onSelect: () => onSelect(item.id),
  }));
  items.push(
    { key: 'manage', label: '管理账号…', icon: Settings2, showDividerBefore: items.length > 0, onSelect: () => onManage(active) },
    { key: 'add', label: '添加账号 / API', icon: Plus, onSelect: () => onManage() },
  );

  const title = active ? [kindLabels[active.kind] || active.kind, active.name, active.email && active.email !== active.name ? active.email : '', active.subscriptionTier].filter(Boolean).join(' · ') : '请添加或选择账号';
  return <ActionMenu
    label={title}
    ariaLabel="切换账号"
    items={items}
    portal
    align="left"
    variant="ghost"
    triggerClassName="h-8 min-w-0 max-w-[20rem] gap-1.5 rounded-full border border-border/60 bg-muted/40 px-2.5 text-xs font-medium hover:bg-muted"
    menuClassName="max-h-[min(70vh,34rem)] w-[300px] overflow-y-auto"
    header={<div className="mb-1 border-b border-border px-3 py-2 text-xs">
      <p className="truncate font-medium text-foreground" title={title}>{title}</p>
      {locked && <p className="mt-0.5 text-muted-foreground">回复生成中，结束后才能切换账号</p>}
      {status && <p role="status" className="mt-0.5 text-amber-600 dark:text-amber-400">{status}</p>}
    </div>}
    triggerContent={<>
      {active && <LLMProviderLogo provider={active.provider} className="h-3.5 w-3.5 shrink-0" />}
      <span className="min-w-0 truncate" title={title}>{active ? formatCompactAccountLabel(active) : '选择账号'}</span>
      {active?.subscriptionTier && <span className="shrink-0 rounded-full bg-primary/10 px-1.5 py-px text-[10px] font-semibold leading-4 text-primary">{active.subscriptionTier}</span>}
      {active && !active.authorized && <span className="shrink-0 text-[10px] text-amber-600 dark:text-amber-400">待登录</span>}
      {status && <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500" />}
    </>}
  />;
}
