import { useTranslation } from 'react-i18next';
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Bookmark, BookmarkPlus, CornerDownLeft, Trash2 } from 'lucide-react';

import { ComposerMoreContext } from '@/modules/chat/context/ComposerMoreContext';
import {
  deletePromptStashEntry,
  popPromptStashEntry,
  stashPromptText,
  usePromptStashEntries,
} from '@/modules/chat/utils/promptStashStore';

const POPOVER_WIDTH = 320;
const VIEWPORT_MARGIN = 8;
const POPOVER_GAP = 8;

type PopoverAnchor = {
  left: number;
  bottom: number;
  width: number;
  maxHeight: number;
};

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
  const { t } = useTranslation('chat');
  const more = useContext(ComposerMoreContext);
  const ownRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [anchor, setAnchor] = useState<PopoverAnchor | null>(null);

  const triggerRef = more ?? ownRef;
  const updateAnchor = useCallback(() => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    const width = Math.min(POPOVER_WIDTH, Math.max(200, viewportWidth - VIEWPORT_MARGIN * 2));
    const left = Math.max(VIEWPORT_MARGIN, Math.min(rect.left, viewportWidth - VIEWPORT_MARGIN - width));
    const bottom = Math.max(VIEWPORT_MARGIN, viewportHeight - rect.top + POPOVER_GAP);
    const maxHeight = Math.max(160, rect.top - POPOVER_GAP - VIEWPORT_MARGIN);
    setAnchor({ left, bottom, width, maxHeight });
  }, [triggerRef]);

  useLayoutEffect(() => {
    if (!open) return;
    updateAnchor();
    window.addEventListener('resize', updateAnchor);
    window.addEventListener('scroll', updateAnchor, true);
    return () => {
      window.removeEventListener('resize', updateAnchor);
      window.removeEventListener('scroll', updateAnchor, true);
    };
  }, [open, updateAnchor]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!triggerRef.current?.contains(target) && !popoverRef.current?.contains(target)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown, { capture: true });
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown, { capture: true });
    };
  }, [open, triggerRef]);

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
    <div className="relative inline-flex items-center gap-0.5">
      {hasDraft && (
        <button
          type="button"
          onClick={handleStashCurrent}
          title="暂存当前草稿到草稿栈 (Alt+Shift+S)"
          aria-label={t('composer.stash', { defaultValue: '暂存草稿' })}
          className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          <BookmarkPlus className="h-4 w-4" />{more && t('composer.stash', { defaultValue: '暂存草稿' })}
        </button>
      )}

      {entries.length > 0 && (
        <button
          ref={ownRef}
          type="button"
          onClick={() => {
            updateAnchor();
            setOpen((prev) => !prev);
          }}
          title={`查看已暂存的草稿 (${entries.length})`}
          aria-label={`${t('composer.stack', { defaultValue: '草稿栈' })} (${entries.length})`}
          aria-expanded={open}
          className="inline-flex h-8 items-center gap-1 rounded-lg px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          <Bookmark className="h-3.5 w-3.5 text-primary" />{more && t('composer.stack', { defaultValue: '草稿栈' })}
          <span className="tabular-nums">{entries.length}</span>
        </button>
      )}

      {open && entries.length > 0 && anchor && typeof document !== 'undefined' && createPortal(
        <div
          ref={popoverRef}
          data-escape-layer
          style={{
            left: anchor.left,
            bottom: anchor.bottom,
            width: anchor.width,
            maxHeight: anchor.maxHeight,
          }}
          className="fixed z-[100] flex flex-col overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground shadow-xl"
        >
          <div className="flex shrink-0 items-center justify-between border-b border-border/60 px-3 py-2 text-xs font-medium">
            <span>草稿暂存栈 ({entries.length})</span>
            <span className="text-[11px] font-normal text-muted-foreground">点击恢复到输入框</span>
          </div>
          <div className="min-h-0 max-h-64 flex-1 divide-y divide-border/50 overflow-y-auto overscroll-contain">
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
        </div>,
        document.body,
      )}
    </div>
  );
}
