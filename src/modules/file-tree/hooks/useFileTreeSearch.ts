import { useEffect, useMemo, useState } from 'react';

import { collectExpandedDirectoryPaths, filterFileTree } from '@/modules/file-tree/utils/fileTreeUtils';
import { api, readApiErrorMessage } from '@/shared/api';
import { FILE_TREE_TRUNCATION_HEADER } from '@/shared/constants';
import type { FileTreeNode } from '@/shared/types';

type UseFileTreeSearchArgs = {
  files: FileTreeNode[];
  expandDirectories: (paths: string[]) => void;
  projectId?: string;
  refreshKey: number;
};

type SearchResult = {
  query: string;
  refreshKey: number;
  items: FileTreeNode[];
  partial: boolean;
  error: string | null;
};

/** Used by FileTree to filter locally first and look in unopened directories after typing stops. */
export function useFileTreeSearch({ files, expandDirectories, projectId, refreshKey }: UseFileTreeSearchArgs) {
  // The text in the search box is independent of the current browsing location.
  const [searchQuery, setSearchQuery] = useState('');
  // A complete query also contains every more specific match, until the tree is refreshed.
  const [answer, setAnswer] = useState<SearchResult | null>(null);
  const query = searchQuery.trim().toLowerCase();
  const result = answer?.refreshKey === refreshKey && (answer.query === query
    || (!answer.partial && !answer.error && query.includes(answer.query))) ? answer : null;
  const remote = Boolean(projectId && query && files.length && !result);
  const filteredFiles = useMemo(() => {
    if (!query) return files;
    // Servers predating bounded search return a full tree even when passed a match parameter.
    return filterFileTree(result && !result.error ? result.items : files, query);
  }, [files, query, result]);

  useEffect(() => {
    if (!remote || !projectId) return;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = window.setTimeout(async () => {
      try {
        const response = await api.getFiles(projectId, { signal }, { match: query });
        const body: unknown = await response.json();
        if (signal.aborted) return;
        if (!response.ok || !Array.isArray(body)) throw new Error(readApiErrorMessage(body) ?? 'File search failed');
        const partial = response.headers?.get(FILE_TREE_TRUNCATION_HEADER) === 'true';
        setAnswer({ query, refreshKey, items: body as FileTreeNode[], partial, error: null });
      } catch (error) {
        if (signal.aborted) return;
        setAnswer({
          query, refreshKey, items: [], partial: false,
          error: error instanceof Error ? error.message : 'File search failed',
        });
      }
    }, 250);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [projectId, query, refreshKey, remote]);

  useEffect(() => {
    if (query) expandDirectories(collectExpandedDirectoryPaths(filteredFiles));
  }, [expandDirectories, filteredFiles, query]);

  return {
    searchQuery, setSearchQuery, filteredFiles, pending: remote,
    partial: Boolean(query && result?.partial), searchError: query ? result?.error : null,
  };
}
