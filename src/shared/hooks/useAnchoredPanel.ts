import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, RefObject } from 'react';

type AnchoredPanelOptions = {
  isOpen: boolean;
  onClose: () => void;
  /** The button the panel belongs to. Hidden or missing, the panel hangs from the window's top right corner. */
  anchorRef: RefObject<HTMLElement | null>;
  width: number;
  /** The edge of the anchor the panel lines up with. */
  align?: 'left' | 'right';
};

const VIEWPORT_MARGIN = 8;
const ANCHOR_GAP = 6;
const MODAL_SELECTOR = '[aria-modal="true"]';

/**
 * Places a panel portaled to the document body under its button, and closes it
 * on Escape or a press outside of both. A dialog opened from the panel lies
 * above it and keeps both to itself.
 *
 * Used by agent-connections for the quota card and by project-workspace for
 * the host resources and the ports panel, which open from the header.
 */
export function useAnchoredPanel({ isOpen, onClose, anchorRef, width, align = 'right' }: AnchoredPanelOptions) {
  const panelRef = useRef<HTMLDivElement>(null);
  // Fixed coordinates measured from the anchor, again whenever the window changes its size.
  const [style, setStyle] = useState<CSSProperties>({});
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useLayoutEffect(() => {
    if (!isOpen) {
      return undefined;
    }

    const place = () => {
      const rect = anchorRef.current?.getBoundingClientRect();
      const hasAnchor = Boolean(rect && rect.width > 0);
      const panelWidth = Math.min(width, window.innerWidth - VIEWPORT_MARGIN * 2);
      const maxLeft = window.innerWidth - panelWidth - VIEWPORT_MARGIN;
      const left = rect && hasAnchor ? (align === 'left' ? rect.left : rect.right - panelWidth) : maxLeft;
      const top = rect && hasAnchor ? rect.bottom + ANCHOR_GAP : 56;
      setStyle({
        top,
        left: Math.max(VIEWPORT_MARGIN, Math.min(left, maxLeft)),
        width: panelWidth,
        maxHeight: Math.max(180, window.innerHeight - top - VIEWPORT_MARGIN),
      });
    };

    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [align, anchorRef, isOpen, width]);

  useEffect(() => {
    if (!isOpen) {
      return undefined;
    }

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Element;
      if (
        !panelRef.current?.contains(target)
        && !anchorRef.current?.contains(target)
        && !target.closest?.(MODAL_SELECTOR)
      ) {
        onCloseRef.current();
      }
    };

    // Capture on window: the chat stops the running turn on an Escape that nothing took before it.
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || document.querySelector(MODAL_SELECTOR)) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      onCloseRef.current();
      anchorRef.current?.focus();
    };

    document.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown, { capture: true });
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown, { capture: true });
    };
  }, [anchorRef, isOpen]);

  return { panelRef, style };
}
