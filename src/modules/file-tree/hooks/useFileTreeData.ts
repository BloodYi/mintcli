import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { api, readApiErrorMessage } from '@/shared/api';
import type { FileTreeNode, Project } from '@/shared/types';

type DirectoryPage = { items: FileTreeNode[]; error: string | null };
const DEFAULT_LOAD_ERROR = 'Unable to load the file tree for this project.';

/** Used by FileTree to keep one page per opened folder until refresh or a project change. */
export function useFileTreeData(selectedProject: Project | null, expanded: Set<string>) {
  const projectId = selectedProject?.projectId;
  // Loaded pages survive collapse. Undefined children mean "not loaded", unlike an empty array.
  const [pages, setPages] = useState<Map<string, DirectoryPage>>(() => new Map());
  // A refresh invalidates all folder requests and any outstanding name search.
  const [refreshKey, setRefreshKey] = useState(0);
  // A folder may be closed and reopened while its previous request is still in flight.
  const requests = useRef(new Map<string, AbortController>());

  const refreshFiles = useCallback(() => {
    setPages(new Map());
    setRefreshKey(previous => previous + 1);
  }, []);

  useEffect(() => {
    const active = requests.current;
    return () => {
      active.forEach(controller => controller.abort());
      active.clear();
    };
  }, [projectId, refreshKey]);

  const { files, needed, folderError } = useMemo(() => {
    const needed = new Set<string>();
    const errors: string[] = [];
    if (!pages.has('.')) needed.add('.');
    function attach(items: FileTreeNode[]): FileTreeNode[] {
      return items.map(item => {
        if (item.type !== 'directory' || item.children || !expanded.has(item.path)) return item;
        const page = pages.get(item.path);
        if (!page) {
          needed.add(item.path);
          return item;
        }
        if (page.error) errors.push(page.error);
        return { ...item, children: attach(page.items) };
      });
    }
    const files = attach(pages.get('.')?.items ?? []);
    return { files, needed, folderError: errors[0] ?? null };
  }, [pages, expanded]);

  useEffect(() => {
    if (!projectId) return;
    const active = requests.current;
    for (const [path, controller] of active) {
      if (!needed.has(path)) {
        controller.abort();
        active.delete(path);
      }
    }

    async function load(id: string, directory: string, controller: AbortController) {
      const { signal } = controller;
      let page: DirectoryPage;
      try {
        const response = await api.getFiles(id, { signal }, { directory });
        const body: unknown = await response.json();
        page = response.ok && Array.isArray(body)
          ? { items: body as FileTreeNode[], error: null }
          : { items: [], error: readApiErrorMessage(body) ?? DEFAULT_LOAD_ERROR };
      } catch {
        page = { items: [], error: DEFAULT_LOAD_ERROR };
      }
      if (signal.aborted || active.get(directory) !== controller) return;
      active.delete(directory);
      setPages(previous => new Map(previous).set(directory, page));
    }

    for (const directory of needed) {
      if (active.has(directory)) continue;
      const controller = new AbortController();
      active.set(directory, controller);
      void load(projectId, directory, controller);
    }
  }, [projectId, needed, refreshKey]);

  return {
    files, loading: Boolean(projectId) && !pages.has('.'), error: pages.get('.')?.error ?? null,
    folderError, refreshFiles, refreshKey,
  };
}
