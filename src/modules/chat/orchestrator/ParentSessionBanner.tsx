import { ArrowLeft, GitBranch, Network } from 'lucide-react';

import type { DelegatedTaskRecord } from '@/modules/chat/orchestrator/types';

type ParentSessionBannerProps = {
  parentTask: DelegatedTaskRecord;
  onNavigateToParent: (parentSessionId: string) => void;
};

/**
 * Shown at the top of a delegated child session so the user immediately sees
 * its role/worktree context and can jump back to the parent session in one click.
 */
export default function ParentSessionBanner({
  parentTask,
  onNavigateToParent,
}: ParentSessionBannerProps) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-primary/20 bg-primary/5 px-3 py-1.5 text-xs">
      <div className="flex min-w-0 items-center gap-2">
        <Network className="h-3.5 w-3.5 shrink-0 text-primary" />
        <span className="truncate font-medium text-foreground">
          子代理会话 · {parentTask.title}
        </span>
        {parentTask.connectionName && (
          <span className="shrink-0 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
            API · {parentTask.connectionName}
          </span>
        )}
        <span className="shrink-0 rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium uppercase text-primary">
          {parentTask.role}
        </span>
        {parentTask.branchName && (
          <span className="hidden shrink-0 items-center gap-1 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground sm:inline-flex">
            <GitBranch className="h-2.5 w-2.5" />
            {parentTask.branchName}
          </span>
        )}
      </div>

      <button
        type="button"
        onClick={() => onNavigateToParent(parentTask.parentSessionId)}
        className="inline-flex shrink-0 items-center gap-1 rounded-md border border-primary/30 bg-background px-2 py-0.5 text-[11px] font-medium text-primary transition-colors hover:bg-primary/10"
      >
        <ArrowLeft className="h-3 w-3" />
        返回父会话
      </button>
    </div>
  );
}
