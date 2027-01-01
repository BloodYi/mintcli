import { useEffect } from 'react';
import type { RefObject } from 'react';

/** ChatComposer can reflow after a keyboard opens or the phone rotates without
 * another input event. Keep a trailing caret visible without moving a selection. */
export function useComposerCaretVisibility(ref: RefObject<HTMLTextAreaElement | null>, active: boolean) {
  useEffect(() => {
    const field = ref.current;
    if (!active || !field || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (field !== document.activeElement || field.selectionStart !== field.value.length) return;
      field.scrollTop = field.scrollHeight;
    });
    observer.observe(field);
    return () => observer.disconnect();
  }, [ref, active]);
}
