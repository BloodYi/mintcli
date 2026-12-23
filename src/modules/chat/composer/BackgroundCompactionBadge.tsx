import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Loader2, Sparkles, X } from 'lucide-react';

import { api } from '@/shared/api';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import { useComposerMenuAnchor } from '@/modules/chat/hooks/useComposerMenuAnchor';

type CompactionState = {
  sessionId: string;
  tokenUsed: number;
  tokenTotal: number;
  tokenPercent: number;
  messageCount: number;
  summary: string;
  status: 'preparing' | 'ready' | 'applied' | 'failed';
  error: string | null;
  updatedAt: string;
};

type BackgroundCompactionBadgeProps = {
  sessionId?: string | null;
};

/**
 * Surfaces the 65%-threshold background pre-compaction state next to the composer controls
 * and allows previewing or instantaneously applying the pre-built compaction summary.
 */
export default function BackgroundCompactionBadge({ sessionId }: BackgroundCompactionBadgeProps) {
  const { subscribe } = useWebSocket();
  const [record, setRecord] = useState<CompactionState | null>(null);
  const [open, setOpen] = useState(false);
  const [applying, setApplying] = useState(false);
  const [dismissedAt, setDismissedAt] = useState<string | null>(null);
  const close = useCallback(() => setOpen(false), []);
  const { triggerRef, menuRef, anchor, updateAnchor } = useComposerMenuAnchor(open, close, 320);

  useEffect(() => {
    if (!sessionId) {
      setRecord(null);
      return undefined;
    }
    // Counts what the server announced, so that an answer asked for before it is not used.
    let revision = 0;
    const load = async () => {
      const asked = ++revision;
      try {
        const res = await api.scheduledMessages.getBackgroundCompaction(sessionId);
        if (!res.ok) return;
        const json = (await res.json()) as { data?: { compaction?: CompactionState | null } };
        if (asked === revision) {
          setRecord(json.data?.compaction ?? null);
        }
      } catch {
        // ignore
      }
    };
    void load();
    const unsubscribe = subscribe((event) => {
      const update = event as { kind?: string; sessionId?: string; compaction?: CompactionState | null };
      if (update.kind === 'websocket_reconnected') {
        void load();
      } else if (update.kind === 'background_compaction_updated' && update.sessionId === sessionId) {
        revision += 1;
        setRecord(update.compaction ?? null);
      }
    });
    return () => {
      revision += 1;
      unsubscribe();
    };
  }, [sessionId, subscribe]);

  if (!record || (record.status !== 'preparing' && record.status !== 'ready')) {
    return null;
  }
  if (dismissedAt && dismissedAt === record.updatedAt) {
    return null;
  }

  const handleApply = async () => {
    if (!sessionId || applying) return;
    setApplying(true);
    try {
      const res = await api.scheduledMessages.applyBackgroundCompaction(sessionId);
      if (res.ok) {
        const json = (await res.json()) as { data?: { compaction?: CompactionState | null } };
        setRecord(json.data?.compaction ?? null);
        setOpen(false);
      }
    } finally {
      setApplying(false);
    }
  };

  return (
    <div className="relative inline-flex items-center">
      <button
        ref={triggerRef}
        type="button"
        onClick={() => {
          updateAnchor();
          setOpen((prev) => !prev);
        }}
        aria-expanded={open}
        title="后台已在 65% 上下文水位预生成压缩摘要，点击预览并一键应用"
        className="inline-flex h-7 items-center gap-1 rounded-full border border-emerald-500/35 bg-emerald-500/10 px-2 text-[11px] font-medium text-emerald-700 transition-colors hover:bg-emerald-500/20 dark:text-emerald-300"
      >
        {record.status === 'preparing' ? (
          <Loader2 className="h-3 w-3 animate-spin" />
        ) : (
          <Sparkles className="h-3 w-3" />
        )}
        <span>
          {record.status === 'preparing'
            ? `预压缩中 ${Math.round(record.tokenPercent)}%`
            : `预压缩就绪 ${Math.round(record.tokenPercent)}%`}
        </span>
      </button>

      {open && anchor && typeof document !== 'undefined' && createPortal(
        <div
          ref={menuRef}
          data-escape-layer
          style={{
            right: anchor.right,
            bottom: anchor.bottom,
            width: anchor.maxWidth,
            maxHeight: anchor.maxHeight,
          }}
          className="fixed z-[100] overflow-y-auto overscroll-contain rounded-xl border border-border bg-popover p-3 text-xs text-popover-foreground shadow-xl"
        >
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="font-semibold text-foreground">
              后台无感预压缩 ({Math.round(record.tokenPercent)}%)
            </span>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="rounded p-0.5 text-muted-foreground hover:bg-muted"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          <p className="mb-2 text-[11px] text-muted-foreground">
            已提前在后台整理 {record.messageCount} 条上下文摘要，无需卡顿等待即可瞬切压缩。
          </p>
          {record.summary && (
            <pre className="mb-2.5 max-h-40 overflow-y-auto whitespace-pre-wrap rounded-lg border border-border bg-muted/40 p-2 font-sans text-[11px] leading-relaxed text-foreground">
              {record.summary}
            </pre>
          )}
          <div className="flex items-center justify-end gap-1.5">
            <button
              type="button"
              onClick={() => {
                setDismissedAt(record.updatedAt);
                setOpen(false);
              }}
              className="rounded-md px-2 py-1 text-[11px] text-muted-foreground hover:bg-muted"
            >
              稍后
            </button>
            <button
              type="button"
              disabled={applying || record.status !== 'ready'}
              onClick={() => void handleApply()}
              className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
            >
              {applying && <Loader2 className="h-3 w-3 animate-spin" />}
              一键应用压缩
            </button>
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
