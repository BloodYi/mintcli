import { useEffect } from 'react';
import type { MutableRefObject, RefObject } from 'react';

type UseInitialScrollSettleArgs = {
  isActive: boolean;
  activeSessionId: string | null;
  messageCount: number;
  isLoadingSessionMessages: boolean;
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  /** Set when a session is opened; cleared once its newest message stays in view. */
  pendingInitialScrollRef: MutableRefObject<boolean>;
  /** Whether a search hit, not the end of the transcript, is where the user wants to be. */
  searchScrollActiveRef: MutableRefObject<boolean>;
  /** Both are set while older messages are being added above the reader. */
  pendingScrollRestoreRef: MutableRefObject<unknown>;
  paginationRef: MutableRefObject<symbol | null>;
};

/** Opens a session at its newest message and keeps it there until the layout is stable. Used by useChatSessionState. */
export function useInitialScrollSettle({
  isActive,
  activeSessionId,
  messageCount,
  isLoadingSessionMessages,
  scrollContainerRef,
  pendingInitialScrollRef,
  searchScrollActiveRef,
  pendingScrollRestoreRef,
  paginationRef,
}: UseInitialScrollSettleArgs): void {
  // Initial scroll to bottom — robust to lazy content reflow.
  // The previous implementation fired one scrollToBottom() at +200ms and
  // cleared the pending flag. When markdown blocks, code highlighting, or
  // images finished rendering after that window, scrollHeight grew but
  // nothing re-anchored the viewport, leaving the chat tab visually
  // "scrolled way up" with the latest assistant message off-screen.
  //
  // This version re-scrolls every animation frame while scrollHeight is
  // still changing. It used to stop after 3 stable frames, but the transcript
  // re-renders in bursts (markdown, tool cards, failed images) that can be
  // ~100ms apart; on phones the second burst landed after the loop had
  // stopped and left the newest message ~700px below the fold. The anchor is
  // now held until the height has been stable for INITIAL_SCROLL_SETTLE_MS
  // (capped at INITIAL_SCROLL_MAX_MS), and any user scroll gesture releases
  // it at once so it never fights the reader. Cancels cleanly on session
  // change via the pending flag.
  useEffect(() => {
    if (!isActive) return;
    if (!pendingInitialScrollRef.current || !scrollContainerRef.current || isLoadingSessionMessages) return;
    // An empty transcript is usually the frame between selecting a session and
    // its fetch starting (isLoadingSessionMessages is still false here), so
    // keep the anchor armed for when the rows arrive. Clearing it at this point
    // meant a freshly opened session never ran the anchor at all.
    if (messageCount === 0) return;
    if (searchScrollActiveRef.current) { pendingInitialScrollRef.current = false; return; }

    const INITIAL_SCROLL_SETTLE_MS = 600;
    const INITIAL_SCROLL_MAX_MS = 4000;
    const container = scrollContainerRef.current;
    // Both clocks start at the first frame's timestamp.
    let startedAt = -1;
    let lastHeight = -1;
    let stableSince = 0;
    let rafId = 0;

    const release = () => {
      pendingInitialScrollRef.current = false;
      if (rafId) cancelAnimationFrame(rafId);
      rafId = 0;
    };
    const userGestureEvents = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;
    userGestureEvents.forEach((type) => container.addEventListener(type, release, { passive: true }));

    const tick = (now: number) => {
      rafId = 0;
      if (!pendingInitialScrollRef.current || scrollContainerRef.current !== container) return;
      if (searchScrollActiveRef.current || pendingScrollRestoreRef.current || paginationRef.current) {
        release();
        return;
      }
      if (startedAt < 0) startedAt = now;
      container.scrollTop = container.scrollHeight;
      if (container.scrollHeight !== lastHeight) {
        lastHeight = container.scrollHeight;
        stableSince = now;
      }
      if (now - stableSince < INITIAL_SCROLL_SETTLE_MS && now - startedAt < INITIAL_SCROLL_MAX_MS) {
        rafId = requestAnimationFrame(tick);
      } else {
        pendingInitialScrollRef.current = false;
      }
    };
    rafId = requestAnimationFrame(tick);
    return () => {
      userGestureEvents.forEach((type) => container.removeEventListener(type, release));
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [
    activeSessionId, messageCount, isActive, isLoadingSessionMessages,
    // Refs never change; they are listed because this hook receives them.
    paginationRef, pendingInitialScrollRef, pendingScrollRestoreRef, scrollContainerRef, searchScrollActiveRef,
  ]);
}
