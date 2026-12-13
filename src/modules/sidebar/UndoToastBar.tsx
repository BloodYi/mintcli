import { useEffect } from 'react';
import { Undo2, X } from 'lucide-react';

import { useSessionLifecycle } from '@/modules/sidebar/hooks/useSessionLifecycle';

/**
 * 5-second Undo Toast with global Cmd/Ctrl+Z shortcut for reversing accidental
 * settle, snooze, or archive actions.
 */
export default function UndoToastBar() {
  const { undoToast, triggerUndo, dismissUndo } = useSessionLifecycle();

  useEffect(() => {
    if (!undoToast) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        target
        && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      ) {
        return;
      }
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && event.key.toLowerCase() === 'z') {
        event.preventDefault();
        void triggerUndo();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [undoToast, triggerUndo]);

  if (!undoToast) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed bottom-4 left-1/2 z-[70] flex -translate-x-1/2 items-center gap-3 rounded-xl border border-border bg-popover/95 px-3.5 py-2 text-xs text-foreground shadow-2xl backdrop-blur-md"
    >
      <span>{undoToast.label}</span>
      <button
        type="button"
        onClick={() => void triggerUndo()}
        className="inline-flex items-center gap-1 rounded-md bg-primary px-2.5 py-1 text-[11px] font-medium text-primary-foreground hover:bg-primary/90"
      >
        <Undo2 className="h-3 w-3" />
        撤销 (⌘/Ctrl+Z)
      </button>
      <button
        type="button"
        onClick={dismissUndo}
        aria-label="关闭撤销提示"
        className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}
