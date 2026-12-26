import { useCallback, useLayoutEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Ellipsis } from 'lucide-react';

import { ComposerMoreContext } from '@/modules/chat/context/ComposerMoreContext';
import { useComposerMenuAnchor } from '@/modules/chat/hooks/useComposerMenuAnchor';

/** ChatComposer groups secondary actions here and keeps their portalled dialogs mounted. */
export function ComposerMoreMenu({ children, status }: { children: ReactNode; status: string }) {
  const { t } = useTranslation('chat');
  // Keep the action list open until a choice, outside click or Escape.
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const { triggerRef, menuRef, anchor } = useComposerMenuAnchor(open, close, 292, { align: 'left' });
  const label = t('composer.more');
  const visible = open && Boolean(anchor);
  useLayoutEffect(() => {
    if (visible && !menuRef.current?.contains(document.activeElement)) {
      menuRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
    }
  }, [visible, menuRef]);

  return (
    <>
      <button type="button" ref={triggerRef} aria-expanded={open} aria-haspopup="dialog"
        aria-label={label} title={label} onClick={() => setOpen(value => !value)}
        className="grid h-8 w-8 place-items-center rounded-lg text-muted-foreground hover:bg-muted">
        <Ellipsis size={18} />
      </button>
      {status && <span role="status" title={status} className="max-w-24 truncate text-[11px] text-primary">{status}</span>}
      {anchor && createPortal(
        <div ref={menuRef} role="dialog" aria-label={label} hidden={!open}
          className="composer-more fixed z-[200] overflow-y-auto overscroll-contain rounded-xl border bg-popover p-1.5 text-popover-foreground shadow-xl"
          style={{ bottom: anchor.bottom, right: anchor.right, width: anchor.maxWidth, maxHeight: anchor.maxHeight }}
          onClick={event => {
            if (event.currentTarget.contains(event.target as Node) && (event.target as Element).closest('button')) close();
          }}>
          <ComposerMoreContext.Provider value={triggerRef}>{children}</ComposerMoreContext.Provider>
        </div>, document.body)}
    </>
  );
}
