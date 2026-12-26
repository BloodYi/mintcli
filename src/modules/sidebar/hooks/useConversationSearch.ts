import { useCallback, useEffect, useRef, useState } from 'react';

import { api } from '@/shared/api';
import type { ConversationProjectResult, ConversationSearchResults, SearchProgress, SessionTitleSearchResult, SidebarSearchMode } from '@/shared/types';

type UseConversationSearchArgs = {
  /** The text to search for, once typing has paused. */
  debouncedSearchQuery: string;
  /** The text in the search box right now; a search only runs for text that is still there. */
  searchFilter: string;
  searchMode: SidebarSearchMode;
};

/** Searches titles and messages of every session while the user types. Used by useSidebarController. */
export function useConversationSearch({ debouncedSearchQuery, searchFilter, searchMode }: UseConversationSearchArgs) {
  // What has been found so far; null while there is no search.
  const [conversationResults, setConversationResults] = useState<ConversationSearchResults | null>(null);
  // Whether results may still arrive.
  const [isSearching, setIsSearching] = useState(false);
  // How many projects have been read, for the progress line.
  const [searchProgress, setSearchProgress] = useState<SearchProgress | null>(null);
  // The newest search: events of an older one are dropped.
  const searchSeqRef = useRef(0);
  const eventSourceRef = useRef<EventSource | null>(null);

  // Debounced conversation search with SSE streaming
  useEffect(() => {
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }

    const query = debouncedSearchQuery;
    if ((searchMode !== 'conversations' && searchMode !== 'projects')
      || !query || query !== searchFilter.trim()) {
      searchSeqRef.current += 1;
      setConversationResults(null);
      setSearchProgress(null);
      setIsSearching(false);
      return;
    }

    setIsSearching(true);
    setConversationResults(null);
    setSearchProgress(null);
    const seq = ++searchSeqRef.current;

    if (seq !== searchSeqRef.current) {
      return;
    }

    const url = api.searchConversationsUrl(query);
    const es = new EventSource(url);
    eventSourceRef.current = es;

    const accumulated: ConversationProjectResult[] = [];
    let titleResults: SessionTitleSearchResult[] = [];
    let totalMatches = 0;

    es.addEventListener('title-results', (evt) => {
      if (seq !== searchSeqRef.current) { es.close(); return; }
      try {
        const data = JSON.parse(evt.data) as { titleResults: SessionTitleSearchResult[] };
        titleResults = Array.isArray(data.titleResults) ? data.titleResults : [];
        setConversationResults({
          results: [...accumulated],
          titleResults: [...titleResults],
          totalMatches,
          query,
        });
      } catch {
        // Ignore malformed SSE data
      }
    });

    es.addEventListener('result', (evt) => {
      if (seq !== searchSeqRef.current) { es.close(); return; }
      try {
        const data = JSON.parse(evt.data) as {
          projectResult: ConversationProjectResult;
          totalMatches: number;
          scannedProjects: number;
          totalProjects: number;
        };
        accumulated.push(data.projectResult);
        totalMatches = data.totalMatches;
        setConversationResults({
          results: [...accumulated],
          titleResults: [...titleResults],
          totalMatches,
          query,
        });
        setSearchProgress({ scannedProjects: data.scannedProjects, totalProjects: data.totalProjects });
      } catch {
        // Ignore malformed SSE data
      }
    });

    es.addEventListener('progress', (evt) => {
      if (seq !== searchSeqRef.current) { es.close(); return; }
      try {
        const data = JSON.parse(evt.data) as { totalMatches: number; scannedProjects: number; totalProjects: number };
        totalMatches = data.totalMatches;
        setSearchProgress({ scannedProjects: data.scannedProjects, totalProjects: data.totalProjects });
      } catch {
        // Ignore malformed SSE data
      }
    });

    es.addEventListener('done', () => {
      if (seq !== searchSeqRef.current) { es.close(); return; }
      es.close();
      eventSourceRef.current = null;
      setIsSearching(false);
      setSearchProgress(null);
      setConversationResults({
        results: [...accumulated],
        titleResults: [...titleResults],
        totalMatches,
        query,
      });
    });

    es.addEventListener('error', () => {
      if (seq !== searchSeqRef.current) { es.close(); return; }
      es.close();
      eventSourceRef.current = null;
      setIsSearching(false);
      setSearchProgress(null);
      setConversationResults({
        results: [...accumulated],
        titleResults: [...titleResults],
        totalMatches,
        query,
      });
    });

    return () => {
      if (eventSourceRef.current) {
        eventSourceRef.current.close();
        eventSourceRef.current = null;
      }
    };
  }, [debouncedSearchQuery, searchFilter, searchMode]);

  /** Stops the running search and forgets its results. */
  const clearConversationResults = useCallback(() => {
    searchSeqRef.current += 1;
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }
    setIsSearching(false);
    setSearchProgress(null);
    setConversationResults(null);
  }, []);

  return { conversationResults, isSearching, searchProgress, clearConversationResults };
}
