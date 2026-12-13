import { useMemo, useState } from 'react';

import type { ChatMessage } from '@/shared/types';

type TimelineMinimapProps = {
  messages: ChatMessage[];
  onJumpToIndex: (index: number) => void;
};

type TimelineNode = {
  index: number;
  kind: 'user' | 'assistant' | 'error' | 'tool';
  label: string;
  preview: string;
};

/**
 * Slim desktop vertical minimap rail along the right side of long chat transcripts.
 * Displays color-coded nodes for user turns, assistant responses, tool calls, and errors
 * with hover previews and instant jump-to-turn navigation.
 */
export default function TimelineMinimap({ messages, onJumpToIndex }: TimelineMinimapProps) {
  const [hovered, setHovered] = useState<TimelineNode | null>(null);

  const nodes = useMemo<TimelineNode[]>(() => {
    const items: TimelineNode[] = [];
    messages.forEach((msg, index) => {
      if (msg.type === 'user') {
        const text = String(msg.displayText || msg.content || '').trim().replace(/\s+/g, ' ');
        items.push({
          index,
          kind: 'user',
          label: '你的提问',
          preview: text.slice(0, 90) || '(附件消息)',
        });
      } else if (msg.type === 'error' || msg.toolResult?.isError) {
        const text = String(msg.content || msg.toolResult?.content || '').trim().replace(/\s+/g, ' ');
        items.push({
          index,
          kind: 'error',
          label: '错误 / 异常',
          preview: text.slice(0, 90) || 'Error',
        });
      } else if (msg.isToolUse && msg.toolName) {
        items.push({
          index,
          kind: 'tool',
          label: `工具 · ${msg.toolName}`,
          preview: msg.toolName,
        });
      } else if (msg.type === 'assistant' && typeof msg.content === 'string' && msg.content.trim()) {
        items.push({
          index,
          kind: 'assistant',
          label: '助手回复',
          preview: msg.content.trim().replace(/\s+/g, ' ').slice(0, 90),
        });
      }
    });
    // Cap rendered ticks cleanly for ultra-long transcripts by sampling evenly while keeping all user & error turns.
    if (items.length <= 48) return items;
    const important = items.filter((n) => n.kind === 'user' || n.kind === 'error');
    if (important.length >= 16) return important.slice(-48);
    const step = Math.ceil(items.length / 44);
    return items.filter((n, idx) => n.kind === 'user' || n.kind === 'error' || idx % step === 0).slice(-48);
  }, [messages]);

  if (nodes.length < 4) return null;

  return (
    <div
      aria-label="对话时间线导航"
      className="pointer-events-auto fixed right-2 top-1/2 z-20 hidden -translate-y-1/2 flex-col items-end gap-1 rounded-full border border-border/50 bg-background/70 px-1 py-2 shadow-sm backdrop-blur-sm xl:flex"
      onMouseLeave={() => setHovered(null)}
    >
      {hovered && (
        <div className="pointer-events-none absolute right-7 top-1/2 w-56 -translate-y-1/2 rounded-lg border border-border bg-popover p-2 text-xs shadow-lg">
          <div className="mb-0.5 flex items-center justify-between text-[10px] font-semibold text-muted-foreground">
            <span>{hovered.label}</span>
            <span>#{hovered.index + 1}</span>
          </div>
          <p className="line-clamp-3 text-[11px] leading-snug text-popover-foreground">
            {hovered.preview}
          </p>
        </div>
      )}
      {nodes.map((node) => {
        const tone =
          node.kind === 'user'
            ? 'h-1.5 w-3.5 bg-primary/80 hover:bg-primary'
            : node.kind === 'error'
              ? 'h-1.5 w-3.5 bg-destructive/85 hover:bg-destructive'
              : node.kind === 'tool'
                ? 'h-1 w-2 bg-amber-500/65 hover:bg-amber-500'
                : 'h-1 w-2.5 bg-muted-foreground/40 hover:bg-foreground/75';
        return (
          <button
            key={`${node.index}-${node.kind}`}
            type="button"
            aria-label={`跳转到第 ${node.index + 1} 条：${node.label}`}
            onMouseEnter={() => setHovered(node)}
            onFocus={() => setHovered(node)}
            onClick={() => onJumpToIndex(node.index)}
            className={`rounded-full transition-all duration-100 hover:scale-x-125 ${tone}`}
          />
        );
      })}
    </div>
  );
}
