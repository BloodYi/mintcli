import { useEffect } from 'react';

import { ESCAPE_LAYER_SELECTOR } from '@/shared/constants';

/**
 * Escape stops the running turn, wherever the focus is in the chat.
 *
 * The listener captures on the document, so it comes before those of menus and
 * dialogs. An Escape that is meant to close one of these is left to it: it used
 * to stop the turn as well, and with it work the user only wanted to look away
 * from for a moment.
 */
export function useStopTurnOnEscape(isEnabled: boolean, onStop: () => void): void {
  useEffect(() => {
    if (!isEnabled) {
      return undefined;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.repeat || event.defaultPrevented) {
        return;
      }
      // Single-line fields (rename, find, search) end their own editing on Escape; the composer is a textarea.
      if (event.target instanceof HTMLInputElement || document.querySelector(ESCAPE_LAYER_SELECTOR)) {
        return;
      }

      event.preventDefault();
      onStop();
    };

    document.addEventListener('keydown', handleKeyDown, { capture: true });
    return () => {
      document.removeEventListener('keydown', handleKeyDown, { capture: true });
    };
  }, [isEnabled, onStop]);
}
