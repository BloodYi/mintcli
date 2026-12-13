import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Search, X } from 'lucide-react';

import type { ChatMessage } from '@/shared/types';

type ThreadFindBarProps = {
  isOpen: boolean;
  messages: ChatMessage[];
  onClose: () => void;
  onJumpToMessageIndex: (index: number) => void;
  onLoadAllMessages?: () => void;
  hasMoreMessages?: boolean;
};

function messageSearchableText(msg: ChatMessage): string {
  const parts: string[] = [];
  if (typeof msg.content === 'string') parts.push(msg.content);
  if (typeof msg.displayText === 'string') parts.push(msg.displayText);
  if (typeof msg.reasoning === 'string') parts.push(msg.reasoning);
  if (typeof msg.toolName === 'string') parts.push(msg.toolName);
  if (msg.toolInput && typeof msg.toolInput === 'object') {
    try {
      parts.push(JSON.stringify(msg.toolInput).slice(0, 600));
    } catch {
      // ignore
    }
  }
  if (msg.toolResult && typeof msg.toolResult.content === 'string') {
    parts.push(msg.toolResult.content.slice(0, 1200));
  }
  return parts.join('\n').toLowerCase();
}

/**
 * In-thread `Cmd/Ctrl+F` search bar docked at the top of the chat transcript.
 * Navigates cleanly across matching messages and scrolls them into view.
 */
export default function ThreadFindBar({
  isOpen,
  messages,
  onClose,
  onJumpToMessageIndex,
  onLoadAllMessages,
  hasMoreMessages,
}: ThreadFindBarProps) {
  const [query, setQuery] = useState('');
  const [activePos, setActivePos] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (isOpen) {
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      });
    }
  }, [isOpen]);

  const matchIndices = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const hits: number[] = [];
    messages.forEach((msg, index) => {
      if (messageSearchableText(msg).includes(q)) {
        hits.push(index);
      }
    });
    return hits;
  }, [messages, query]);

  const clampedPos = matchIndices.length === 0 ? 0 : Math.min(activePos, matchIndices.length - 1);

  const navigateMatch = useCallback(
    (delta: number) => {
      if (matchIndices.length === 0) return;
      const next = (clampedPos + delta + matchIndices.length) % matchIndices.length;
      setActivePos(next);
      onJumpToMessageIndex(matchIndices[next]);
    },
    [clampedPos, matchIndices, onJumpToMessageIndex],
  );

  useEffect(() => {
    if (!isOpen || matchIndices.length === 0) return;
    onJumpToMessageIndex(matchIndices[clampedPos]);
  }, [clampedPos, isOpen, matchIndices, onJumpToMessageIndex]);

  if (!isOpen) return null;

  return (
    <div
      role="search"
      aria-label="在当前对话中搜索"
      className="sticky top-2 z-30 mx-auto mb-2 flex w-full max-w-md items-center gap-1.5 rounded-xl border border-border bg-popover/95 px-2.5 py-1.5 text-xs shadow-lg backdrop-blur-md"
    >
      <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      <input
        ref={inputRef}
        type="text"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setActivePos(0);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            onClose();
          } else if (e.key === 'Enter') {
            e.preventDefault();
            navigateMatch(e.shiftKey ? -1 : 1);
          }
        }}
        placeholder="在当前对话中搜索… (Enter 下一个)"
        className="min-w-0 flex-1 bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
      />
      {query.trim() && (
        <span className="shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
          {matchIndices.length > 0 ? `${clampedPos + 1}/${matchIndices.length}` : '0/0'}
        </span>
      )}
      {hasMoreMessages && onLoadAllMessages && (
        <button
          type="button"
          onClick={onLoadAllMessages}
          title="加载全部历史消息以搜索完整会话"
          className="shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium text-primary hover:bg-primary/10"
        >
          全量
        </button>
      )}
      <button
        type="button"
        onClick={() => navigateMatch(-1)}
        disabled={matchIndices.length === 0}
        aria-label="上一个匹配"
        className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40"
      >
        <ChevronUp className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        onClick={() => navigateMatch(1)}
        disabled={matchIndices.length === 0}
        aria-label="下一个匹配"
        className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40"
      >
        <ChevronDown className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        onClick={onClose}
        aria-label="关闭对话内搜索"
        className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}
