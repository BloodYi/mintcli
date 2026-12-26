import { useCallback, useEffect, useRef } from 'react';

import { api } from '@/shared/api';
import { FILE_TREE_TRUNCATION_HEADER } from '@/shared/constants';
import type { Project, ProjectFilePath } from '@/shared/types';
import { flattenProjectFiles } from '@/shared/utils';

// `diffInfo` is intentionally `any` so this resolver can wrap editor handlers
// that expect a concrete diff payload type as well as generic callers.
type OnFileOpen = (filePath: string, diffInfo?: any, line?: number | null) => void;

const normalize = (value: string): string => value.replace(/\\/g, '/');

// Backslashes are already normalized above, so a Windows path arrives as
// `C:/…`; counting it as absolute lets a Windows server resolve it as-is and a
// POSIX one answer an honest 404 instead of opening some other file.
const isAbsoluteRef = (value: string): boolean => /^(\/|[A-Za-z]:\/)/.test(value);

type FileMatches = { files: ProjectFilePath[]; truncated: boolean };

// Exact project-relative paths always win, regardless of directory sort order. A bare
// name or partial suffix is useful only when the server could rule out a second match.
function findBestMatch(result: FileMatches | null, ref: string): string | null {
  const target = ref.replace(/^(?:\.\/)+/, '');
  if (!target || !result) return null;
  let suffix: string | null = null;
  let ambiguous = false;
  for (const file of result.files) {
    if (file.relativePath === target) return file.path;
    if (!result.truncated && file.relativePath.endsWith(`/${target}`)) {
      if (suffix !== null) ambiguous = true;
      suffix = file.path;
    }
  }
  // With incomplete or ambiguous results the editor resolves the original reference
  // under the project root instead of silently opening a different file.
  return ambiguous ? null : suffix;
}

/**
 * Wraps an `onFileOpen` handler so a possibly bare/partial file reference is
 * resolved by the workspace against matching names before the file
 * is opened in the in-app editor.
 */
export function useFileOpenResolver(
  selectedProject: Project | null | undefined,
  onFileOpen: OnFileOpen,
): OnFileOpen {
  const projectId = selectedProject?.projectId;
  // Keep concurrent clicks independent. A project change cancels all its unresolved links.
  const pending = useRef(new Map<string, { controller: AbortController; matches: Promise<FileMatches | null> }>());
  useEffect(() => {
    const requests = pending.current;
    return () => {
      requests.forEach(request => request.controller.abort());
      requests.clear();
    };
  }, [projectId]);

  return useCallback(
    (filePath: string, diffInfo?: any, line?: number | null) => {
      // Normalized once and used for every outcome: a reference picked up from
      // link text can carry surrounding whitespace, which the API would take as
      // part of the filename and answer with a 404.
      const ref = normalize(filePath).trim();
      // An absolute path already names one exact file: matching it against the
      // tree can only send it somewhere else — `/home/user/.config/NOTES.md`
      // used to fall through to the filename match and silently open the
      // project's own `NOTES.md`. A path that exists is unaffected; one that no
      // longer does now reports that instead of opening a same-named file.
      if (isAbsoluteRef(ref) || !projectId) {
        onFileOpen(ref, diffInfo, line);
        return;
      }
      const match = ref.split('/').pop() || ref;
      const requests = pending.current;
      let request = requests.get(match);
      if (!request) {
        const controller = new AbortController();
        const matches = api.getFiles(projectId, { signal: controller.signal }, { namesOnly: true, match })
          .then(async response => {
            const data: unknown = response.ok ? await response.json() : null;
            if (controller.signal.aborted || !Array.isArray(data)) return null;
            return {
              files: flattenProjectFiles(data),
              truncated: response.headers?.get(FILE_TREE_TRUNCATION_HEADER) === 'true',
            };
          }).catch(() => null);
        request = { controller, matches };
        requests.set(match, request);
      }
      const { signal } = request.controller;
      void request.matches.then(result => {
        if (signal.aborted) return;
        if (requests.get(match) === request) requests.delete(match);
        onFileOpen(findBestMatch(result, ref) ?? ref, diffInfo, line);
      });
    },
    [projectId, onFileOpen],
  );
}
