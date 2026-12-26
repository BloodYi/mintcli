import { useEffect, useRef } from 'react';
import type { Dispatch, MutableRefObject, RefObject, SetStateAction } from 'react';

import type { SessionStore } from '@/modules/chat/hooks/useSessionStore';
import { normalizedToChatMessages } from '@/modules/chat/hooks/useChatMessages';
import {
  findExactSearchTargetIndex,
  findRenderedMessageElement,
  findSearchTargetIndex,
  resolveSearchWindowSize,
} from '@/modules/chat/utils/searchTargetLocator';
import type { SearchTarget } from '@/modules/chat/utils/searchTargetLocator';
import type { ChatMessage, ProjectSession } from '@/shared/types';

/** Messages kept below a search hit so it lands mid-viewport rather than at the edge. */
const SEARCH_TARGET_CONTEXT_MESSAGES = 20;

/**
 * Widening the window can commit thousands of rows on an old hit, each running
 * the markdown pipeline, so the scroll waits about three seconds for that render
 * — the same budget the previous DOM scan used.
 */
const SEARCH_SCROLL_RETRIES = 20;
const SEARCH_SCROLL_RETRY_DELAY_MS = 150;

type UseSearchTargetJumpArgs = {
  isActive: boolean;
  selectedSession: ProjectSession | null;
  selectedSessionId: string | undefined;
  projectId: string | undefined;
  sessionStore: SessionStore;
  chatMessages: ChatMessage[];
  isLoadingSessionMessages: boolean;
  hasMoreMessages: boolean;
  searchTarget: SearchTarget | null;
  setSearchTarget: Dispatch<SetStateAction<SearchTarget | null>>;
  setHasMoreMessages: Dispatch<SetStateAction<boolean>>;
  setTotalMessages: Dispatch<SetStateAction<number>>;
  setAllMessagesLoaded: Dispatch<SetStateAction<boolean>>;
  setVisibleMessageCount: Dispatch<SetStateAction<number>>;
  isActiveRef: MutableRefObject<boolean>;
  activeSessionIdRef: MutableRefObject<string | null>;
  allMessagesLoadedRef: MutableRefObject<boolean>;
  messagesOffsetRef: MutableRefObject<number>;
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  /** Whether a jump is under way; the other scroll effects stand back while it is. */
  searchScrollActiveRef: MutableRefObject<boolean>;
  /** The next try of the jump, so a session change can cancel it. */
  searchScrollTimerRef: MutableRefObject<ReturnType<typeof setTimeout> | null>;
};

/**
 * Takes the user from a search result to its message: loads the history the
 * message is in, renders it, scrolls to it and marks it. Used by useChatSessionState.
 */
export function useSearchTargetJump({
  isActive,
  selectedSession,
  selectedSessionId,
  projectId,
  sessionStore,
  chatMessages,
  isLoadingSessionMessages,
  hasMoreMessages,
  searchTarget,
  setSearchTarget,
  setHasMoreMessages,
  setTotalMessages,
  setAllMessagesLoaded,
  setVisibleMessageCount,
  isActiveRef,
  activeSessionIdRef,
  allMessagesLoadedRef,
  messagesOffsetRef,
  scrollContainerRef,
  searchScrollActiveRef,
  searchScrollTimerRef,
}: UseSearchTargetJumpArgs): void {
  // A new hit or navigation cancels a previous full-history lookup.
  const searchReadRef = useRef<AbortController | null>(null);

  useEffect(() => () => {
    searchReadRef.current?.abort();
    if (searchScrollTimerRef.current) clearTimeout(searchScrollTimerRef.current);
  }, [selectedSessionId, projectId, searchScrollTimerRef]);

  // Search navigation target
  useEffect(() => {
    const session = selectedSession as Record<string, unknown> | null;
    const targetSnippet = session?.__searchTargetSnippet;
    const targetTimestamp = session?.__searchTargetTimestamp;
    if (typeof targetSnippet === 'string' && targetSnippet) {
      searchReadRef.current?.abort();
      if (searchScrollTimerRef.current) clearTimeout(searchScrollTimerRef.current);
      searchScrollActiveRef.current = true;
      setSearchTarget({
        snippet: targetSnippet,
        timestamp: typeof targetTimestamp === 'string' ? targetTimestamp : undefined,
      });
    }
  }, [selectedSession, searchScrollActiveRef, searchScrollTimerRef, setSearchTarget]);

  // Scroll to search target
  useEffect(() => {
    if (!isActive || !searchTarget || chatMessages.length === 0 || isLoadingSessionMessages) return;

    const target = searchTarget;
    setSearchTarget(null);

    const scrollToTarget = async () => {
      let messagesForSearch = chatMessages;
      let targetIndex = findExactSearchTargetIndex(chatMessages, target);
      if (targetIndex < 0 && hasMoreMessages && !allMessagesLoadedRef.current && selectedSessionId) {
        const controller = new AbortController();
        searchReadRef.current = controller;
        try {
          const slot = await sessionStore.fetchFromServer(selectedSessionId, {
            limit: null,
            offset: 0,
            signal: controller.signal,
            canRequest: () => isActiveRef.current && activeSessionIdRef.current === selectedSessionId,
          });
          if (controller.signal.aborted || activeSessionIdRef.current !== selectedSessionId) return;
          if (!isActiveRef.current) {
            setSearchTarget(target);
            return;
          }
          if (!slot || slot.status === 'error') {
            searchScrollActiveRef.current = false;
            return;
          }
          setHasMoreMessages(slot.hasMore);
          setTotalMessages(slot.total);
          messagesOffsetRef.current = slot.offset;
          setAllMessagesLoaded(!slot.hasMore);
          allMessagesLoadedRef.current = !slot.hasMore;
          messagesForSearch = normalizedToChatMessages(sessionStore.getMessages(selectedSessionId));
          targetIndex = findExactSearchTargetIndex(messagesForSearch, target);
        } catch {
          if (!controller.signal.aborted) searchScrollActiveRef.current = false;
          return;
        } finally {
          if (searchReadRef.current === controller) searchReadRef.current = null;
        }
      }
      if (targetIndex < 0) targetIndex = findSearchTargetIndex(messagesForSearch, target);
      if (targetIndex < 0) {
        // The target is not in the transcript at all. Scrolling somewhere
        // plausible would claim a hit that does not exist.
        searchScrollActiveRef.current = false;
        return;
      }

      // Widen the window so the target is rendered. `visibleMessages` is a tail
      // slice, so covering index N means rendering everything after it.
      const requiredVisibleCount = resolveSearchWindowSize(
        messagesForSearch.length,
        targetIndex,
        SEARCH_TARGET_CONTEXT_MESSAGES,
      );
      setVisibleMessageCount((previous) => Math.max(previous, requiredVisibleCount));

      const targetTimestamp = messagesForSearch[targetIndex].timestamp;

      const scrollToRenderedTarget = (retriesLeft: number) => {
        const container = scrollContainerRef.current;
        if (!container) return;

        // The target is inside the window by construction, so this only waits
        // for React to commit the widened list. A target collapsed inside a
        // tool group resolves to that group, which carries the same timestamp.
        const targetElement = findRenderedMessageElement(
          container,
          targetTimestamp,
          retriesLeft === 0,
        );

        if (targetElement) {
          targetElement.scrollIntoView({ block: 'center', behavior: 'smooth' });
          targetElement.classList.add('search-highlight-flash');
          setTimeout(() => targetElement.classList.remove('search-highlight-flash'), 4000);
          searchScrollTimerRef.current = null;
          searchScrollActiveRef.current = false;
          return;
        }

        if (retriesLeft > 0) {
          searchScrollTimerRef.current = setTimeout(
            () => scrollToRenderedTarget(retriesLeft - 1),
            SEARCH_SCROLL_RETRY_DELAY_MS,
          );
          return;
        }

        searchScrollTimerRef.current = null;
        searchScrollActiveRef.current = false;
      };

      searchScrollTimerRef.current = setTimeout(
        () => scrollToRenderedTarget(SEARCH_SCROLL_RETRIES),
        0,
      );
    };

    scrollToTarget();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatMessages.length, isActive, isLoadingSessionMessages, searchTarget]);
}
