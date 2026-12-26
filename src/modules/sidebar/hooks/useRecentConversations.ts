import { useCallback, useMemo, useRef, useState } from 'react';

import { api } from '@/shared/api';
import type { Project, RecentConversationListItem } from '@/shared/types';

type RecentConversationsApiPayload = {
  success?: boolean;
  data?: {
    conversations?: RecentConversationListItem[];
    total?: number;
    hasMore?: boolean;
  };
};

/** Loads the Conversations list page by page and keeps its titles current. Used by useSidebarController. */
export function useRecentConversations(projects: Project[]) {
  // The rows loaded so far, over all pages.
  const [recentConversations, setRecentConversations] = useState<RecentConversationListItem[]>([]);
  // How many conversations exist, loaded or not.
  const [recentConversationsTotal, setRecentConversationsTotal] = useState(0);
  // Whether a further page exists.
  const [recentConversationsHasMore, setRecentConversationsHasMore] = useState(false);
  // The first page and a further page have their own loading marks.
  const [isRecentConversationsLoading, setIsRecentConversationsLoading] = useState(false);
  const [isLoadingMoreRecentConversations, setIsLoadingMoreRecentConversations] = useState(false);
  // Whether the last request failed, which offers a retry.
  const [recentConversationsError, setRecentConversationsError] = useState(false);
  // The newest request: an answer to an older one is dropped.
  const recentConversationsSeqRef = useRef(0);

  const fetchRecentConversationsPage = useCallback(async (offset: number, append: boolean) => {
    const requestSequence = ++recentConversationsSeqRef.current;
    if (append) {
      setIsLoadingMoreRecentConversations(true);
    } else {
      setIsRecentConversationsLoading(true);
    }
    setRecentConversationsError(false);

    try {
      const response = await api.recentConversations({ limit: 40, offset });
      if (!response.ok) {
        throw new Error(`Failed to load recent conversations: ${response.status}`);
      }

      const payload = (await response.json()) as RecentConversationsApiPayload;
      const conversations = Array.isArray(payload.data?.conversations)
        ? payload.data.conversations
        : [];

      if (requestSequence !== recentConversationsSeqRef.current) {
        return;
      }

      setRecentConversations((previous) => {
        if (!append) {
          return conversations;
        }

        const existingIds = new Set(previous.map((conversation) => conversation.sessionId));
        return [
          ...previous,
          ...conversations.filter((conversation) => !existingIds.has(conversation.sessionId)),
        ];
      });
      setRecentConversationsTotal(Number(payload.data?.total ?? conversations.length));
      setRecentConversationsHasMore(Boolean(payload.data?.hasMore));
    } catch (error) {
      if (requestSequence !== recentConversationsSeqRef.current) {
        return;
      }
      console.error('[Sidebar] Failed to load recent conversations:', error);
      setRecentConversationsError(true);
    } finally {
      if (requestSequence === recentConversationsSeqRef.current) {
        setIsRecentConversationsLoading(false);
        setIsLoadingMoreRecentConversations(false);
      }
    }
  }, []);

  const reloadRecentConversations = useCallback(() => {
    void fetchRecentConversationsPage(0, false);
  }, [fetchRecentConversationsPage]);

  const loadMoreRecentConversations = useCallback(() => {
    if (isLoadingMoreRecentConversations || !recentConversationsHasMore) {
      return;
    }
    void fetchRecentConversationsPage(recentConversations.length, true);
  }, [
    fetchRecentConversationsPage,
    isLoadingMoreRecentConversations,
    recentConversations.length,
    recentConversationsHasMore,
  ]);

  // The Conversations list is only fetched when its tab opens, while `projects`
  // is patched the moment a session is renamed from the workspace header. Fold
  // those title changes into the rows already loaded, or a header rename would
  // leave the highlighted conversation on its old name. The loaded rows are
  // returned as-is when no session carries a different custom name, so
  // unrelated `projects` updates do not re-render the list, and an empty
  // summary never overwrites the id the server shows for an unnamed session.
  const recentConversationsWithCurrentTitles = useMemo(() => {
    if (recentConversations.length === 0) {
      return recentConversations;
    }

    // Trimmed, because that is how the server derives a row's `sessionTitle`.
    const summaryBySessionId = new Map<string, string>();
    for (const project of projects) {
      for (const session of project.sessions ?? []) {
        const summary = typeof session.summary === 'string' ? session.summary.trim() : '';
        if (summary) {
          summaryBySessionId.set(session.id, summary);
        }
      }
    }

    let changed = false;
    const next = recentConversations.map((conversation) => {
      const summary = summaryBySessionId.get(conversation.sessionId);
      if (summary === undefined || summary === conversation.sessionTitle) {
        return conversation;
      }
      changed = true;
      return { ...conversation, sessionTitle: summary };
    });
    return changed ? next : recentConversations;
  }, [projects, recentConversations]);

  return {
    recentConversations,
    recentConversationsWithCurrentTitles,
    recentConversationsTotal,
    recentConversationsHasMore,
    isRecentConversationsLoading,
    isLoadingMoreRecentConversations,
    recentConversationsError,
    setRecentConversations,
    setRecentConversationsTotal,
    fetchRecentConversationsPage,
    reloadRecentConversations,
    loadMoreRecentConversations,
  };
}
