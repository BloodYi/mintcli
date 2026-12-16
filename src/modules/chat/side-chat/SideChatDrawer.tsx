import { useEffect, useRef, useState } from 'react';
import { ArrowDownToLine, Loader2, MessageSquareDashed, Send, Trash2, X } from 'lucide-react';

import { Markdown } from '@/modules/chat/transcript/Markdown';
import type { SideChatEntry } from '@/modules/chat/side-chat/useSideChat';
import { shouldSubmitOnEnterKey, useIsTouchMobileOrTablet } from '@/shared/hooks/useDeviceSettings';

type SideChatDrawerProps = {
  isOpen: boolean;
  isMobile: boolean;
  quotedText: string;
  messages: SideChatEntry[];
  isSending: boolean;
  error: string | null;
  onClearQuote: () => void;
  onSend: (text: string) => void;
  onAddToMainChat: (text: string) => void;
  onClose: () => void;
  onClearAndClose: () => void;
};

/**
 * Lightweight ephemeral side-chat pane rendered alongside the main transcript.
 * Questions asked here read parent context without polluting the main session history.
 */
export default function SideChatDrawer({
  isOpen,
  isMobile,
  quotedText,
  messages,
  isSending,
  error,
  onClearQuote,
  onSend,
  onAddToMainChat,
  onClose,
  onClearAndClose,
}: SideChatDrawerProps) {
  const [draft, setDraft] = useState('');
  const isTouchMobileOrTablet = useIsTouchMobileOrTablet();
  const listRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (isOpen) {
      inputRef.current?.focus();
    }
  }, [isOpen, quotedText]);

  useEffect(() => {
    if (listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight;
    }
  }, [messages.length, isSending]);

  if (!isOpen) return null;

  const submit = () => {
    if (!draft.trim() || isSending) return;
    const text = draft.trim();
    setDraft('');
    onSend(text);
  };

  return (
    <aside
      aria-label="侧聊窗口"
      className={
        isMobile
          ? 'fixed inset-x-2 bottom-2 top-16 z-40 flex flex-col overflow-hidden rounded-2xl border border-border bg-background shadow-2xl'
          : 'relative z-20 flex h-full w-[var(--mint-right-drawer-width,22rem)] max-w-[46%] min-w-[17rem] shrink-0 flex-col border-l border-border bg-background/95'
      }
    >
      <header className="flex items-center justify-between gap-2 border-b border-border px-3 py-2.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <MessageSquareDashed className="h-4 w-4 shrink-0 text-primary" />
          <div className="min-w-0">
            <h3 className="truncate text-xs font-semibold text-foreground">侧聊（不污染主会话）</h3>
            <p className="truncate text-[10px] text-muted-foreground">带主会话上下文快速追问 · /side</p>
          </div>
        </div>
        <div className="flex items-center gap-0.5">
          {messages.length > 0 && (
            <button
              type="button"
              onClick={onClearAndClose}
              title="清空并关闭侧聊"
              className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-destructive"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            title="收起侧聊"
            aria-label="关闭侧聊"
            className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </header>

      {quotedText && (
        <div className="border-b border-border/60 bg-primary/5 px-3 py-2 text-xs">
          <div className="mb-1 flex items-center justify-between text-[11px] font-medium text-primary">
            <span>引用片段</span>
            <button
              type="button"
              onClick={onClearQuote}
              className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
          <p className="line-clamp-3 whitespace-pre-wrap break-words font-mono text-[11px] text-foreground/80">
            {quotedText}
          </p>
        </div>
      )}

      <div ref={listRef} className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 py-3 text-xs">
        {messages.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center text-center text-muted-foreground">
            <MessageSquareDashed className="mb-2 h-7 w-7 opacity-40" />
            <p className="text-xs font-medium text-foreground/80">在这里随时插话追问</p>
            <p className="mt-1 max-w-[16rem] text-[11px]">
              支持在主对话划词点「侧聊追问」，或在输入框键入 <code className="rounded bg-muted px-1">/side 问题</code>。
            </p>
          </div>
        ) : (
          messages.map((entry) => (
            <div
              key={entry.id}
              className={
                entry.role === 'user'
                  ? 'ml-6 rounded-xl bg-primary px-3 py-2 text-primary-foreground'
                  : 'rounded-xl border border-border/70 bg-muted/30 px-3 py-2 text-foreground'
              }
            >
              {entry.role === 'user' ? (
                <p className="whitespace-pre-wrap break-words">{entry.content}</p>
              ) : (
                <>
                  <Markdown className="prose prose-xs max-w-none dark:prose-invert">
                    {entry.content}
                  </Markdown>
                  <div className="mt-2 flex items-center justify-between gap-2 border-t border-border/50 pt-1.5 text-[10px] text-muted-foreground">
                    <span className="truncate">{entry.model || 'Side Chat'}</span>
                    <button
                      type="button"
                      onClick={() => onAddToMainChat(entry.content)}
                      className="inline-flex shrink-0 items-center gap-1 rounded-md bg-primary/10 px-2 py-0.5 font-medium text-primary hover:bg-primary/20"
                    >
                      <ArrowDownToLine className="h-3 w-3" />
                      加入主对话
                    </button>
                  </div>
                </>
              )}
            </div>
          ))
        )}

        {isSending && (
          <div className="inline-flex items-center gap-1.5 rounded-lg bg-muted/50 px-2.5 py-1.5 text-[11px] text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            正在思考…
          </div>
        )}

        {error && (
          <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive">
            {error}
          </p>
        )}
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
        className="border-t border-border p-2.5"
      >
        <div className="flex items-end gap-1.5 rounded-xl border border-border bg-muted/25 px-2.5 py-1.5 focus-within:border-primary/50">
          <textarea
            ref={inputRef}
            rows={2}
            enterKeyHint={isTouchMobileOrTablet ? 'enter' : 'send'}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (shouldSubmitOnEnterKey(e, isTouchMobileOrTablet)) {
                e.preventDefault();
                submit();
              }
            }}
            placeholder={isTouchMobileOrTablet ? '输入侧聊问题… (Enter 换行)' : '输入侧聊问题… (Enter 发送)'}
            className="max-h-28 min-h-[2.25rem] flex-1 resize-none bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
          />
          <button
            type="submit"
            disabled={!draft.trim() || isSending}
            aria-label="发送侧聊"
            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-40"
          >
            <Send className="h-3.5 w-3.5" />
          </button>
        </div>
      </form>
    </aside>
  );
}
