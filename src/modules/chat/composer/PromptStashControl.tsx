import { useEffect, useRef, useState } from 'react';
import { Bookmark, BookmarkPlus, CornerDownLeft, Trash2 } from 'lucide-react';

import {
  deletePromptStashEntry,
  popPromptStashEntry,
  stashPromptText,
  usePromptStashEntries,
} from '@/modules/chat/utils/promptStashStore';

type PromptStashControlProps = {
  currentInput: string;
  projectId?: string;
  projectName?: string;
  onReplaceInput: (nextText: string) => void;
};

/**
 * Composer draft stash stack:
 * - Click bookmark+ to stash the current prompt and clear the box.
 * - Click the stack counter to inspect, restore (swapping any active draft), or delete stashed prompts.
 */
export default function PromptStashControl({
  currentInput,
  projectId,
  projectName,
  onReplaceInput,
}: PromptStashControlProps) {
  const entries = usePromptStashEntries();
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const hasDraft = Boolean(currentInput.trim());
  if (!hasDraft && entries.length === 0) {
    return null;
  }

  const handleStashCurrent = () => {
    if (!hasDraft) return;
    const res = stashPromptText({
      prompt: currentInput,
      projectId,
      projectName,
    });
    if (res.ok) {
      onReplaceInput('');
    }
  };

  const handleRestore = (entryId: string) => {
    const popped = popPromptStashEntry(entryId);
    if (!popped) return;
    // Never lose what was being typed when restoring a stashed draft.
    if (currentInput.trim()) {
      stashPromptText({
        prompt: currentInput,
        projectId,
        projectName,
      });
    }
    onReplaceInput(popped.prompt);
    setOpen(false);
  };

  return (
    <div ref={containerRef} className="relative inline-flex items-center gap-0.5">
      {hasDraft && (
        <button
          type="button"
          onClick={handleStashCurrent}
          title="暂存当前草稿到草稿栈 (Alt+Shift+S)"
          aria-label="暂存草稿"
          className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          <BookmarkPlus className="h-4 w-4" />
        </button>
      )}

      {entries.length > 0 && (
        <button
          type="button"
          onClick={() => setOpen((prev) => !prev)}
          title={`查看已暂存的草稿 (${entries.length})`}
          aria-label={`草稿栈 (${entries.length})`}
          aria-expanded={open}
          className="inline-flex h-8 items-center gap-1 rounded-lg px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          <Bookmark className="h-3.5 w-3.5 text-primary" />
          <span className="tabular-nums">{entries.length}</span>
        </button>
      )}

      {open && entries.length > 0 && (
        <div
          data-escape-layer
          className="absolute bottom-full left-0 z-50 mb-2 w-80 max-w-[calc(100vw-2rem)] overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground shadow-xl"
        >
          <div className="flex items-center justify-between border-b border-border/60 px-3 py-2 text-xs font-medium">
            <span>草稿暂存栈 ({entries.length})</span>
            <span className="text-[11px] font-normal text-muted-foreground">点击恢复到输入框</span>
          </div>
          <div className="max-h-64 divide-y divide-border/50 overflow-y-auto">
            {entries.map((entry) => (
              <div key={entry.id} className="group flex items-start gap-2 px-3 py-2 hover:bg-muted/50">
                <button
                  type="button"
                  onClick={() => handleRestore(entry.id)}
                  className="min-w-0 flex-1 text-left"
                >
                  <p className="line-clamp-2 whitespace-pre-wrap break-words text-xs text-foreground">
                    {entry.prompt}
                  </p>
                  <p className="mt-1 flex items-center gap-1.5 text-[10px] text-muted-foreground">
                    <span>{new Date(entry.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                    {entry.projectName && <span className="truncate">· {entry.projectName}</span>}
                  </p>
                </button>
                <div className="flex shrink-0 items-center gap-0.5 pt-0.5">
                  <button
                    type="button"
                    onClick={() => handleRestore(entry.id)}
                    title="恢复到输入框"
                    className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-primary"
                  >
                    <CornerDownLeft className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => deletePromptStashEntry(entry.id)}
                    title="删除草稿"
                    className="rounded p-1 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
