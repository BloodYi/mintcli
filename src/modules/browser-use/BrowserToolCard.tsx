import { memo, useMemo, useState } from 'react';
import {
  Camera,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  Clock,
  Globe,
  Keyboard,
  Layers,
  Loader2,
  MonitorPlay,
  MousePointerClick,
  Power,
} from 'lucide-react';

import type { ToolResult } from '@/shared/types';
import { cn } from '@/shared/utils';
import { parseBrowserToolCall } from '@/modules/browser-use/browserToolUtils';

type BrowserToolCardProps = {
  toolName: string;
  toolInput: unknown;
  toolResult?: ToolResult | null;
  toolStatus?: string;
  onOpenBrowserBox?: (browserSessionId?: string | null, expanded?: boolean) => void;
};

function renderActionIcon(bareName: string, className: string) {
  if (bareName.includes('click')) return <MousePointerClick className={className} />;
  if (bareName.includes('type') || bareName.includes('key') || bareName.includes('form')) return <Keyboard className={className} />;
  if (bareName.includes('screenshot') || bareName.includes('snapshot')) return <Camera className={className} />;
  if (bareName.includes('tab')) return <Layers className={className} />;
  if (bareName.includes('wait')) return <Clock className={className} />;
  if (bareName.includes('close')) return <Power className={className} />;
  if (bareName.includes('create')) return <MonitorPlay className={className} />;
  return <Globe className={className} />;
}

/**
 * Compact inline transcript card for browser MCP tool calls (`browser_navigate`,
 * `browser_click`, `browser_snapshot`, etc.). Replaces raw base64 JSON dumps
 * with a clean action step row, mini screenshot thumbnail, and one-click jump
 * to the live in-conversation browser control box.
 */
export const BrowserToolCard = memo(({
  toolName,
  toolInput,
  toolResult,
  toolStatus,
  onOpenBrowserBox,
}: BrowserToolCardProps) => {
  const [isOpen, setIsOpen] = useState(false);

  const parsed = useMemo(
    () => parseBrowserToolCall(toolName, toolInput, toolResult, toolStatus),
    [toolName, toolInput, toolResult, toolStatus],
  );

  return (
    <div
      data-testid="browser-tool-card"
      className={cn(
        'my-1 rounded-lg border px-2.5 py-1.5 text-xs transition-colors',
        parsed.isError
          ? 'border-destructive/30 bg-destructive/[0.04]'
          : parsed.isRunning
            ? 'border-emerald-500/35 bg-emerald-500/[0.04]'
            : 'border-border/60 bg-muted/25',
      )}
    >
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => setIsOpen((prev) => !prev)}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
        >
          <ChevronRight
            className={cn(
              'h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform',
              isOpen && 'rotate-90',
            )}
          />
          {renderActionIcon(parsed.bareName, 'h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400')}
          <span className="shrink-0 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
            {parsed.actionLabel}
          </span>
          {parsed.summary && (
            <span className="min-w-0 flex-1 truncate text-foreground/90" title={parsed.summary}>
              {parsed.summary}
            </span>
          )}
        </button>

        {parsed.screenshotDataUrl && (
          <button
            type="button"
            onClick={() => onOpenBrowserBox?.(parsed.browserSessionId, false)}
            className="shrink-0 overflow-hidden rounded border border-border/70 transition-transform hover:scale-105"
            title="在对话内小窗查看或控制浏览器"
          >
            <img
              src={parsed.screenshotDataUrl}
              alt={parsed.title || parsed.actionLabel}
              className="block h-6 w-10 object-cover"
            />
          </button>
        )}

        <span
          className={cn(
            'inline-flex shrink-0 items-center gap-1 text-[11px] font-medium',
            parsed.isError
              ? 'text-destructive'
              : parsed.isRunning
                ? 'text-emerald-600 dark:text-emerald-400'
                : 'text-muted-foreground',
          )}
        >
          {parsed.isRunning ? (
            <Loader2 className="h-3 w-3 animate-spin" />
          ) : parsed.isError ? (
            <CircleAlert className="h-3.5 w-3.5" />
          ) : (
            <CircleCheck className="h-3.5 w-3.5 text-emerald-500" />
          )}
        </span>

        {onOpenBrowserBox && (
          <button
            type="button"
            onClick={() => onOpenBrowserBox(parsed.browserSessionId, false)}
            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-background px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:bg-accent"
            title="打开对话内浏览器实时小窗（查看动向 / 人工接管）"
          >
            <MonitorPlay className="h-3 w-3 text-emerald-500" />
            查看控制
          </button>
        )}
      </div>

      {isOpen && (
        <div className="mt-2 space-y-2 border-t border-border/40 pt-2 text-xs">
          {parsed.screenshotDataUrl && (
            <div className="overflow-hidden rounded-md border border-border/60 bg-neutral-950">
              <img
                src={parsed.screenshotDataUrl}
                alt={parsed.title || parsed.url || 'Browser snapshot'}
                onClick={() => onOpenBrowserBox?.(parsed.browserSessionId, true)}
                className="mx-auto block max-h-56 w-auto max-w-full cursor-pointer object-contain"
              />
            </div>
          )}
          {parsed.textPreview && (
            <div className="rounded border border-border/50 bg-background/70 p-2">
              <div className="mb-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                页面文本节选
              </div>
              <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] text-foreground/85">
                {parsed.textPreview}
              </pre>
            </div>
          )}
          {parsed.sanitizedInputText && (
            <div className="rounded border border-border/50 bg-background/70 p-2">
              <div className="mb-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                参数
              </div>
              <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] text-muted-foreground">
                {parsed.sanitizedInputText}
              </pre>
            </div>
          )}
          {parsed.sanitizedResultText && (
            <div className="rounded border border-border/50 bg-background/70 p-2">
              <div className="mb-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                返回结果
              </div>
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] text-muted-foreground">
                {parsed.sanitizedResultText}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
});

BrowserToolCard.displayName = 'BrowserToolCard';
