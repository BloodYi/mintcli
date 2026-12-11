import type { AgentConnectionChoice, LLMProvider } from '@/shared/types';

export type AccountProviderGroup = {
  kind: string;
  provider: LLMProvider;
  label: string;
  accounts: AgentConnectionChoice[];
  activeAccount?: AgentConnectionChoice;
  hasActive: boolean;
  verifyCount: number;
  blockedCount: number;
  preview: string;
};

/** Canonical order so agy, Codex, and Claude always stay in predictable positions. */
const KIND_ORDER = ['antigravity', 'chatgpt', 'claude', 'cursor', 'opencode', 'api'];

function kindRank(kind: string): number {
  const index = KIND_ORDER.indexOf(kind);
  return index === -1 ? KIND_ORDER.length : index;
}

function summarizeAccount(account: AgentConnectionChoice): string {
  const tier = !account.verification?.blocked ? account.subscriptionTier : undefined;
  return [account.name, tier].filter(Boolean).join(' · ');
}

/**
 * Groups accounts by provider kind (`antigravity`, `chatgpt`, `claude`, …) in canonical order
 * so desktop, mobile, and manager views each present dedicated provider pages consistently.
 */
export function groupConnectionsByKind(
  connections: AgentConnectionChoice[],
  active: AgentConnectionChoice | undefined,
  kindLabels: Record<string, string>,
): AccountProviderGroup[] {
  const buckets = new Map<string, AgentConnectionChoice[]>();
  for (const item of connections) {
    const existing = buckets.get(item.kind);
    if (existing) existing.push(item);
    else buckets.set(item.kind, [item]);
  }

  return Array.from(buckets.entries())
    .sort(([kindA], [kindB]) => kindRank(kindA) - kindRank(kindB))
    .map(([kind, accounts]) => {
      const activeAccount = active && active.kind === kind
        ? accounts.find(item => item.id === active.id)
        : undefined;
      const lead = activeAccount || accounts.find(item => item.current) || accounts[0];
      const preview = activeAccount || accounts.length === 1
        ? summarizeAccount(lead)
        : `${lead.name} 等 ${accounts.length} 个账号`;
      return {
        kind,
        provider: accounts[0].provider,
        label: kindLabels[kind] || kind,
        accounts,
        activeAccount,
        hasActive: Boolean(activeAccount),
        verifyCount: accounts.filter(item => item.verification?.required).length,
        blockedCount: accounts.filter(item => item.verification?.blocked).length,
        preview,
      };
    });
}

/** Soft, theme-compatible squircle container styling for each provider icon. */
export function providerIconBadgeClass(kind: string, isActive = false): string {
  if (kind === 'claude') {
    return isActive
      ? 'border-primary/35 bg-[#D77655]/14 ring-1 ring-primary/15'
      : 'border-[#D77655]/25 bg-[#D77655]/10';
  }
  if (isActive) {
    return 'border-primary/30 bg-primary/12 text-primary';
  }
  if (kind === 'antigravity') {
    return 'border-primary/20 bg-primary/[0.08] text-primary';
  }
  if (kind === 'chatgpt') {
    return 'border-border/80 bg-foreground/[0.045] text-foreground';
  }
  return 'border-border/80 bg-muted/75 text-foreground/85';
}

/**
 * Keeps short badges inline beside the account name while dropping longer tier names
 * (e.g. "Antigravity Starter Quota") onto the metadata row so email addresses never break mid-word.
 */
export function shouldInlineAccountBadge(label: string, badge?: string): boolean {
  if (!badge) return false;
  if (badge.length <= 10) return true;
  return badge.length <= 16 && label.length <= 14;
}
