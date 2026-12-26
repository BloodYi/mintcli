import { useCallback, useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';

import type { ComposerMenuAnchor } from '@/shared/types';

const VIEWPORT_MARGIN = 8;
const MENU_GAP = 8;

type ComposerMenuAnchorOptions = {
  /** The button to hang from, for a popover opened from another one's menu instead of a trigger of its own. */
  anchorRef?: RefObject<HTMLButtonElement>;
  /**
   * The edge of the button the popover lines up with. Lined up on the left it
   * has to be `maxWidth` wide (`isFullWidth` of ComposerMenuSurface), because
   * the box is placed by its right edge.
   */
  align?: 'left' | 'right';
};

/**
 * Positions a composer popover above its trigger, clamping horizontally inside
 * the viewport on narrow phones so that it never clips off an edge.
 */
export function useComposerMenuAnchor(
  isOpen: boolean,
  onClose: () => void,
  preferredWidth = 320,
  { anchorRef, align = 'right' }: ComposerMenuAnchorOptions = {},
) {
  const ownTriggerRef = useRef<HTMLButtonElement | null>(null);
  const triggerRef = anchorRef ?? ownTriggerRef;
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [anchor, setAnchor] = useState<ComposerMenuAnchor | null>(null);

  const updateAnchor = useCallback(() => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) {
      return;
    }

    const viewportWidth = window.innerWidth;
    const availableWidth = Math.max(160, viewportWidth - VIEWPORT_MARGIN * 2);
    const maxWidth = Math.min(preferredWidth, availableWidth);
    const preferredRight = Math.max(
      VIEWPORT_MARGIN,
      viewportWidth - (align === 'left' ? rect.left + maxWidth : rect.right),
    );
    const maxRight = Math.max(VIEWPORT_MARGIN, viewportWidth - VIEWPORT_MARGIN - maxWidth);
    const right = Math.min(preferredRight, maxRight);

    setAnchor({
      right,
      bottom: window.innerHeight - rect.top + MENU_GAP,
      maxHeight: Math.max(160, rect.top - MENU_GAP - VIEWPORT_MARGIN),
      maxWidth,
    });
  }, [align, preferredWidth, triggerRef]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!triggerRef.current?.contains(target) && !menuRef.current?.contains(target)) {
        onClose();
      }
    };

    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      onClose();
      triggerRef.current?.focus();
    };

    document.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('resize', updateAnchor);
    window.addEventListener('scroll', updateAnchor, true);
    window.addEventListener('keydown', handleKeyDown, { capture: true });
    updateAnchor();

    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('resize', updateAnchor);
      window.removeEventListener('scroll', updateAnchor, true);
      window.removeEventListener('keydown', handleKeyDown, { capture: true });
    };
  }, [isOpen, onClose, triggerRef, updateAnchor]);

  return { triggerRef, menuRef, anchor, updateAnchor };
}
