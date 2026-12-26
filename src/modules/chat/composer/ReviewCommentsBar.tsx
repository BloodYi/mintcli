import { useState } from 'react';
import { FileCode2, GitCompare, MessageSquarePlus, Quote, X } from 'lucide-react';

import type { ReviewCommentItem } from '@/shared/reviewComments';

type ReviewCommentsBarProps = {
  comments: ReviewCommentItem[];
  onRemove: (id: string) => void;
  onUpdate: (id: string, comment: string) => void;
  onClearAll: () => void;
};

/**
 * Renders inline chips inside the composer header for line-level diff/file review comments.
 * Multiple files' comments accumulate here and are injected cleanly into the outgoing prompt.
 */
export default function ReviewCommentsBar({
  comments,
  onRemove,
  onUpdate,
  onClearAll,
}: ReviewCommentsBarProps) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState('');

  if (comments.length === 0) {
    return null;
  }

  return (
    <div className="flex w-full flex-col gap-1.5 pb-1">
      <div className="flex items-center justify-between text-[11px] text-muted-foreground">
        <span className="inline-flex items-center gap-1 font-medium text-foreground/80">
          <MessageSquarePlus className="h-3 w-3 text-primary" />
          已附加 {comments.length} 条批注 / 引用（发送时自动附带上下文）
        </span>
        {comments.length > 1 && (
          <button
            type="button"
            onClick={onClearAll}
            className="text-[11px] text-muted-foreground hover:text-destructive"
          >
            清空全部
          </button>
        )}
      </div>

      <div className="flex flex-wrap gap-1.5">
        {comments.map((item) => {
          const shortName = item.filePath.split('/').pop() || item.filePath;
          const isEditing = editingId === item.id;

          if (isEditing) {
            return (
              <div
                key={item.id}
                className="flex w-full flex-col gap-1.5 rounded-lg border border-primary/40 bg-background p-2 text-xs shadow-sm"
              >
                <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                  <span className="truncate font-mono">{item.filePath} ({item.rangeLabel})</span>
                  <button
                    type="button"
                    onClick={() => setEditingId(null)}
                    className="rounded p-0.5 hover:bg-muted"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
                <textarea
                  value={editingText}
                  onChange={(e) => setEditingText(e.target.value)}
                  rows={2}
                  autoFocus
                  data-escape-layer
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                      e.preventDefault();
                      onUpdate(item.id, editingText);
                      setEditingId(null);
                    } else if (e.key === 'Escape') {
                      setEditingId(null);
                    }
                  }}
                  className="w-full resize-none rounded-md border border-border bg-muted/30 px-2 py-1 text-xs focus:border-primary focus:outline-none"
                />
                <div className="flex justify-end gap-1.5">
                  <button
                    type="button"
                    onClick={() => setEditingId(null)}
                    className="rounded-md px-2 py-0.5 text-[11px] text-muted-foreground hover:bg-muted"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      onUpdate(item.id, editingText);
                      setEditingId(null);
                    }}
                    className="rounded-md bg-primary px-2 py-0.5 text-[11px] font-medium text-primary-foreground hover:bg-primary/90"
                  >
                    保存
                  </button>
                </div>
              </div>
            );
          }

          return (
            <div
              key={item.id}
              className="group inline-flex max-w-full items-center gap-1.5 rounded-lg border border-primary/25 bg-primary/5 px-2 py-1 text-xs"
            >
              {item.source === 'diff' ? (
                <GitCompare className="h-3.5 w-3.5 shrink-0 text-primary" />
              ) : item.source === 'assistant' ? (
                <Quote className="h-3.5 w-3.5 shrink-0 text-violet-500" />
              ) : (
                <FileCode2 className="h-3.5 w-3.5 shrink-0 text-primary" />
              )}
              <button
                type="button"
                onClick={() => {
                  setEditingId(item.id);
                  setEditingText(item.comment);
                }}
                title={
                  item.source === 'assistant'
                    ? `引用：${item.excerpt.slice(0, 140)}\n批注：${item.comment}\n\n点击编辑批注`
                    : `${item.filePath} (${item.rangeLabel})\n${item.comment}\n\n点击编辑批注`
                }
                className="flex min-w-0 items-center gap-1.5 text-left"
              >
                <span className="shrink-0 font-mono text-[11px] font-medium text-primary">
                  {item.source === 'assistant'
                    ? `引用「${item.excerpt.replace(/\s+/g, ' ').slice(0, 22)}${item.excerpt.length > 22 ? '…' : ''}」`
                    : `${shortName}:${item.rangeLabel}`}
                </span>
                <span className="max-w-[14rem] truncate text-foreground/85">{item.comment}</span>
              </button>
              <button
                type="button"
                aria-label={`移除批注 ${shortName}`}
                onClick={() => onRemove(item.id)}
                className="shrink-0 rounded p-0.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
