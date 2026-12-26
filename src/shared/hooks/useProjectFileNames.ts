import { useCallback, useEffect, useRef, useState } from 'react';

import { api } from '@/shared/api';
import { FILE_TREE_TRUNCATION_HEADER } from '@/shared/constants';
import type { ProjectFilePath } from '@/shared/types';
import { flattenProjectFiles } from '@/shared/utils';

const EMPTY: ProjectFilePath[] = [];

type FilePage = {
  projectId: string;
  query: string;
  truncated: boolean;
  files: ProjectFilePath[];
};

/** Used by chat mentions and the command palette to refresh names on open and refine incomplete pages. */
export function useProjectFileNames(
  projectId: string | undefined, open: boolean, query: string, prefetch = false,
) {
  // Keep the previous page visible while refreshing, but never offer another project's paths.
  const [page, setPage] = useState<FilePage | null>(null);
  const current = page?.projectId === projectId ? page : null;
  // Only the most recent request may replace the list or restore a dismissed picker.
  const active = useRef<AbortController | null>(null);
  // A writing session may prefetch once before the first mention.
  const prefetched = useRef(false);
  const cancel = useCallback(() => active.current?.abort(), []);

  const load = useCallback((id: string, match = '') => {
    cancel();
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    void api.getFiles(id, { signal }, { namesOnly: true, match }).then(async response => {
      if (!response.ok) return;
      const body: unknown = await response.json();
      if (signal.aborted || !Array.isArray(body)) return;
      const files = flattenProjectFiles(body);
      const truncated = response.headers?.get(FILE_TREE_TRUNCATION_HEADER) === 'true';
      setPage(previous => {
        // Preserve the highlighted row when a background refresh finds exactly the same files.
        const same = previous?.projectId === id && previous.files.length === files.length
          && files.every((file, i) => file.path === previous.files[i].path && file.relativePath === previous.files[i].relativePath);
        return { projectId: id, query: match, truncated, files: same ? previous.files : files };
      });
    }).catch(() => {
      // A closed picker or a transient error leaves the previous list in place.
    });
    return () => controller.abort();
  }, [cancel]);

  useEffect(() => () => {
    cancel();
    prefetched.current = false;
  }, [projectId, cancel]);

  useEffect(() => {
    if (!projectId || !prefetch || open || prefetched.current) return;
    prefetched.current = true;
    void load(projectId);
  }, [projectId, prefetch, open, load]);

  useEffect(() => {
    if (!open || !projectId) return;
    return load(projectId);
  }, [open, projectId, load]);

  const needle = query.trim().toLowerCase();
  useEffect(() => {
    if (!open || !projectId || !current || current.query === needle) return;
    // A complete response also contains all refinements of its query. Only an incomplete
    // response or a broader/different query requires another trip to the server.
    if (!current.truncated && needle.includes(current.query)) return;
    let stop: (() => void) | undefined;
    const timer = window.setTimeout(() => { stop = load(projectId, needle); }, 250);
    return () => {
      window.clearTimeout(timer);
      stop?.();
    };
  }, [open, projectId, needle, current, load]);

  return { files: current?.files ?? EMPTY, cancel };
}
