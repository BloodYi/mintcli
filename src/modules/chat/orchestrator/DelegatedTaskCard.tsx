import { memo, useMemo, useState } from 'react';
import {
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  ExternalLink,
  GitBranch,
  Network,
  Square,
} from 'lucide-react';

import type { ToolResult } from '@/shared/types';
import { cn } from '@/shared/utils';
import { useDelegatedTasksContext } from '@/modules/chat/context/DelegatedTasksContext';
import { MarkdownContent } from '@/modules/chat/tools/ContentRenderers/MarkdownContent';
import type { DelegatedTaskRecord, DelegatedTaskStatus } from '@/modules/chat/orchestrator/types';

type DelegatedTaskCardProps = {
  toolInput: unknown;
  toolResult?: ToolResult | null;
};

export function isDelegatedTaskToolName(toolName?: string | null): boolean {
  if (!toolName) return false;
  return (
    toolName === 'delegate_task'
    || toolName.endsWith('__delegate_task')
    || toolName.endsWith(':delegate_task')
  );
}

function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

function extractResultPayload(toolResult?: ToolResult | null): { task?: Partial<DelegatedTaskRecord>; note?: string; rawText: string } {
  if (!toolResult) return { rawText: '' };
  let text = '';
  const content = toolResult.content;
  if (Array.isArray(content)) {
    text = content
      .filter((part) => typeof part === 'object' && part !== null && (part as { type?: string }).type === 'text')
      .map((part) => String((part as { text?: string }).text ?? ''))
      .join('\n');
  } else if (typeof content === 'string') {
    text = content;
  } else if (content != null) {
    text = JSON.stringify(content);
  }

  const parsed = parseJsonObject(text.trim());
  const taskObj = parsed.task && typeof parsed.task === 'object'
    ? (parsed.task as Partial<DelegatedTaskRecord>)
    : undefined;
  return {
    task: taskObj,
    note: typeof parsed.note === 'string' ? parsed.note : undefined,
    rawText: text,
  };
}

const PROVIDER_LABELS: Record<string, string> = {
  claude: 'Claude',
  codex: 'Codex',
  antigravity: 'Antigravity',
  cursor: 'Cursor',
  opencode: 'OpenCode',
};

const STATUS_BADGE: Record<DelegatedTaskStatus, { label: string; className: string }> = {
  queued: { label: 'queued', className: 'text-sky-600 dark:text-sky-400' },
  running: { label: 'running', className: 'text-indigo-600 dark:text-indigo-400' },
  completed: { label: 'done', className: 'text-emerald-600 dark:text-emerald-400' },
  failed: { label: 'failed', className: 'text-red-600 dark:text-red-400' },
  cancelled: { label: 'cancelled', className: 'text-muted-foreground' },
};

/**
 * Inline transcript card for cross-provider `delegate_task` MCP tool calls.
 * Synchronizes live status from `DelegatedTasksContext` so the user can monitor
 * progress, jump directly into the child session, or stop a running sub-agent.
 */
export const DelegatedTaskCard = memo(({ toolInput, toolResult }: DelegatedTaskCardProps) => {
  const [isOpen, setIsOpen] = useState(false);
  const { tasks, onOpenSession, onCancelTask } = useDelegatedTasksContext();

  const parsedInput = useMemo(() => parseJsonObject(toolInput), [toolInput]);
  const parsedResult = useMemo(() => extractResultPayload(toolResult), [toolResult]);

  const resultTaskId = parsedResult.task?.id;
  const resultChildSessionId = parsedResult.task?.childSessionId;

  const liveTask = useMemo(() => {
    if (resultTaskId) {
      const byId = tasks.find((item) => item.id === resultTaskId);
      if (byId) return byId;
    }
    if (resultChildSessionId) {
      const byChild = tasks.find((item) => item.childSessionId === resultChildSessionId);
      if (byChild) return byChild;
    }
    return null;
  }, [resultChildSessionId, resultTaskId, tasks]);

  const provider = liveTask?.provider ?? parsedResult.task?.provider ?? String(parsedInput.provider ?? 'agent');
  const providerLabel = PROVIDER_LABELS[provider] ?? provider;
  const connectionName = liveTask?.connectionName
    ?? parsedResult.task?.connectionName
    ?? (typeof parsedInput.connectionId === 'string' && parsedInput.connectionId.startsWith('api:') ? '第三方 API' : null);
  const model = liveTask?.model ?? parsedResult.task?.model ?? (typeof parsedInput.model === 'string' ? parsedInput.model : null);
  const role = liveTask?.role ?? parsedResult.task?.role ?? (typeof parsedInput.role === 'string' ? parsedInput.role : 'general');
  const title = liveTask?.title ?? parsedResult.task?.title ?? (typeof parsedInput.title === 'string' && parsedInput.title.trim() ? parsedInput.title.trim() : String(parsedInput.task ?? '').split('\n')[0]?.slice(0, 72) || 'Delegated Sub-agent');
  const branchName = liveTask?.branchName ?? parsedResult.task?.branchName ?? null;
  const childSessionId = liveTask?.childSessionId ?? resultChildSessionId ?? null;
  const taskId = liveTask?.id ?? resultTaskId ?? null;
  const promptText = liveTask?.taskPrompt ?? (typeof parsedInput.task === 'string' ? parsedInput.task : '');
  const summaryText = liveTask?.resultSummary ?? parsedResult.task?.resultSummary ?? '';
  const errorText = liveTask?.error ?? parsedResult.task?.error ?? (toolResult?.isError ? parsedResult.rawText : '');

  const status: DelegatedTaskStatus = liveTask?.status
    ?? (parsedResult.task?.status as DelegatedTaskStatus | undefined)
    ?? (toolResult?.isError ? 'failed' : toolResult ? 'running' : 'running');
  const statusMeta = STATUS_BADGE[status] ?? STATUS_BADGE.running;
  const isRunning = status === 'running' || status === 'queued';

  return (
    <div className="my-1.5 rounded-lg border border-indigo-500/25 bg-indigo-500/[0.04] px-3 py-2 dark:border-indigo-400/25 dark:bg-indigo-400/[0.05]">
      <div className="flex flex-wrap items-center gap-1.5 text-xs">
        <button
          type="button"
          aria-expanded={isOpen}
          onClick={() => setIsOpen((previous) => !previous)}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-muted-foreground transition-colors hover:text-foreground"
        >
          <ChevronRight className={cn('h-3.5 w-3.5 shrink-0 transition-transform duration-150', isOpen && 'rotate-90')} />
          <Network className="h-3.5 w-3.5 shrink-0 text-indigo-500 dark:text-indigo-400" />
          <span className="shrink-0 rounded bg-indigo-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-700 dark:text-indigo-300">
            {providerLabel}
          </span>
          {connectionName && (
            <span className="shrink-0 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
              API · {connectionName}
            </span>
          )}
          {model && (
            <span className="hidden shrink-0 font-mono text-[10px] text-muted-foreground sm:inline">
              {model}
            </span>
          )}
          <span className="min-w-0 flex-1 truncate font-medium text-foreground">{title}</span>
          {role && role !== 'general' && (
            <span className="hidden shrink-0 rounded bg-muted px-1 py-0.5 text-[10px] uppercase text-muted-foreground sm:inline">
              {role}
            </span>
          )}
          {branchName && (
            <span className="hidden shrink-0 items-center gap-0.5 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground md:inline-flex">
              <GitBranch className="h-2.5 w-2.5" />
              {branchName}
            </span>
          )}
        </button>

        <span className={cn('inline-flex shrink-0 items-center gap-1 text-[11px] font-medium', statusMeta.className)}>
          {isRunning ? (
            <>
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-indigo-500 dark:bg-indigo-400" />
              {statusMeta.label}
            </>
          ) : status === 'completed' ? (
            <>
              <CircleCheck className="h-3.5 w-3.5" />
              {statusMeta.label}
            </>
          ) : status === 'failed' ? (
            <>
              <CircleAlert className="h-3.5 w-3.5" />
              {statusMeta.label}
            </>
          ) : (
            <>
              <CircleDashed className="h-3.5 w-3.5" />
              {statusMeta.label}
            </>
          )}
        </span>

        {childSessionId && onOpenSession && (
          <button
            type="button"
            onClick={() => onOpenSession(childSessionId)}
            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-background px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:bg-accent"
            title="打开子代理完整会话（可实时围观或人工接管）"
          >
            <ExternalLink className="h-3 w-3" />
            打开子会话
          </button>
        )}

        {isRunning && taskId && onCancelTask && (
          <button
            type="button"
            onClick={() => void onCancelTask(taskId)}
            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-destructive/30 bg-background px-2 py-0.5 text-[11px] font-medium text-destructive transition-colors hover:bg-destructive/10"
            title="停止该子代理"
          >
            <Square className="h-2.5 w-2.5 fill-current" />
            停止
          </button>
        )}
      </div>

      {isOpen && (
        <div className="mt-2 space-y-2 border-t border-border/40 pt-2 text-xs">
          {promptText && (
            <div className="rounded border border-border/40 bg-background/60 p-2 text-muted-foreground">
              <div className="mb-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground/70">委派任务</div>
              <div className="line-clamp-6 whitespace-pre-wrap break-words">{promptText}</div>
            </div>
          )}
          {errorText && (
            <div className="rounded border border-destructive/30 bg-destructive/10 p-2 text-destructive">
              {errorText}
            </div>
          )}
          {summaryText && (
            <div className="rounded border border-border/40 bg-background/60 p-2">
              <div className="mb-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground/70">子代理结果</div>
              <MarkdownContent content={summaryText} className="prose prose-sm max-w-none dark:prose-invert" />
            </div>
          )}
          {!summaryText && !errorText && parsedResult.note && (
            <div className="text-[11px] text-muted-foreground">{parsedResult.note}</div>
          )}
        </div>
      )}
    </div>
  );
});
DelegatedTaskCard.displayName = 'DelegatedTaskCard';
