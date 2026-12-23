import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Dispatch, KeyboardEvent, RefObject, SetStateAction } from 'react';

import { api } from '@/shared/api';
import { escapeRegExp } from '@/modules/chat/utils/chatFormatting';
import type { Project } from '@/shared/types';

type ProjectFileNode = {
  name: string;
  type: 'file' | 'directory';
  path?: string;
  children?: ProjectFileNode[];
};

export type MentionableFile = {
  name: string;
  path: string;
  relativePath?: string;
  /** Categorizes enhanced `@` references while keeping plain file mentions unchanged. */
  kind?: 'file' | 'thread' | 'project';
  /** Optional text inserted instead of `path` when selected (e.g. session reference token). */
  insertText?: string;
};

type UseFileMentionsOptions = {
  selectedProject: Project | null;
  input: string;
  setInput: Dispatch<SetStateAction<string>>;
  textareaRef: RefObject<HTMLTextAreaElement>;
};

const flattenFileTree = (files: ProjectFileNode[], basePath = ''): MentionableFile[] => {
  let flattened: MentionableFile[] = [];

  files.forEach((file) => {
    const fullPath = basePath ? `${basePath}/${file.name}` : file.name;
    if (file.type === 'directory' && file.children) {
      flattened = flattened.concat(flattenFileTree(file.children, fullPath));
      return;
    }

    if (file.type === 'file') {
      flattened.push({
        name: file.name,
        path: fullPath,
        relativePath: file.path,
      });
    }
  });

  return flattened;
};

// True when both flattened lists hold the same files in the same order.
const haveSameFiles = (left: MentionableFile[], right: MentionableFile[]) =>
  left.length === right.length &&
  left.every(
    (file, index) => file.path === right[index].path && file.relativePath === right[index].relativePath,
  );

/** Offered until the project was listed; one object, so that waiting does not re-run the filter. */
const NO_FILES: MentionableFile[] = [];

export function useFileMentions({ selectedProject, input, setInput, textareaRef }: UseFileMentionsOptions) {
  const projectId = selectedProject?.projectId;
  // The files last listed and the project they belong to: the list of a project
  // the user has left must not be offered in the next one.
  const [listedFiles, setListedFiles] = useState<{ projectId?: string; files: MentionableFile[] }>({ files: NO_FILES });
  const fileList = listedFiles.projectId === projectId ? listedFiles.files : NO_FILES;
  const [threadList, setThreadList] = useState<MentionableFile[]>([]);
  const [projectList, setProjectList] = useState<MentionableFile[]>([]);
  const [fileMentions, setFileMentions] = useState<string[]>([]);
  const [filteredFiles, setFilteredFiles] = useState<MentionableFile[]>([]);
  const [showFileDropdown, setShowFileDropdown] = useState(false);
  const [selectedFileIndex, setSelectedFileIndex] = useState(-1);
  const [cursorPosition, setCursorPosition] = useState(0);
  const [atSymbolPosition, setAtSymbolPosition] = useState(-1);
  // The file-list request still in flight. Starting a new one aborts it, so an
  // older response can never overwrite a newer list.
  const fileListRequestRef = useRef<AbortController | null>(null);
  // The project whose list was already asked for ahead of an `@`.
  const prefetchedProjectIdRef = useRef<string | null>(null);

  const loadProjectFiles = useCallback(async (targetProjectId: string) => {
    fileListRequestRef.current?.abort();
    const abortController = new AbortController();
    fileListRequestRef.current = abortController;

    try {
      // File list is keyed by DB projectId now; the backend resolves it to
      // the project's path before reading.
      const response = await api.getFiles(targetProjectId, {
        signal: abortController.signal,
      });
      if (!response.ok) {
        return;
      }

      const files = (await response.json()) as ProjectFileNode[];
      if (abortController.signal.aborted) {
        return;
      }
      const nextFileList = flattenFileTree(files);
      // Keeping the same array when nothing changed stops the filter effect
      // below from re-running and resetting the highlighted row.
      setListedFiles((previous) => (
        previous.projectId === targetProjectId && haveSameFiles(previous.files, nextFileList)
          ? previous
          : { projectId: targetProjectId, files: nextFileList }
      ));
    } catch (error) {
      // Ignore aborts from newer requests and rapid project switches; we only care about the latest request.
      if ((error as { name?: string })?.name === 'AbortError') {
        return;
      }
      console.error('Error fetching files:', error);
    }
  }, []);

  useEffect(() => () => {
    fileListRequestRef.current?.abort();
    prefetchedProjectIdRef.current = null;
  }, [projectId]);

  // Listing a project walks its whole tree, so it waits until the user starts to
  // write: opening a conversation to read it costs nothing, and the list is
  // there by the time an `@` is typed. A text with an `@` is left to the effect
  // below, which fetches the list itself.
  const isWriting = input.length > 0 && !input.includes('@');
  useEffect(() => {
    if (!isWriting || !projectId || prefetchedProjectIdRef.current === projectId) {
      return;
    }

    prefetchedProjectIdRef.current = projectId;
    void loadProjectFiles(projectId);
  }, [isWriting, projectId, loadProjectFiles]);

  // Files keep appearing after that list was loaded (uploads, agent edits,
  // the terminal, git checkouts) and nothing tells the composer about them, so
  // the list is refetched each time the `@` dropdown opens. The dropdown stays
  // open while the query is typed, so this is one request per `@`, not one per
  // keystroke, and the previous list stays visible until the response lands.
  useEffect(() => {
    const refreshProjectFiles = async () => {
      if (!showFileDropdown || !projectId) {
        return;
      }

      await loadProjectFiles(projectId);
    };

    refreshProjectFiles();
  }, [showFileDropdown, projectId, loadProjectFiles]);

  useEffect(() => {
    const textBeforeCursor = input.slice(0, cursorPosition);
    const lastAtIndex = textBeforeCursor.lastIndexOf('@');

    if (lastAtIndex === -1) {
      setShowFileDropdown(false);
      setAtSymbolPosition(-1);
      return;
    }

    const textAfterAt = textBeforeCursor.slice(lastAtIndex + 1);
    if (textAfterAt.includes(' ')) {
      setShowFileDropdown(false);
      setAtSymbolPosition(-1);
      return;
    }

    setAtSymbolPosition(lastAtIndex);
    setShowFileDropdown(true);
    setSelectedFileIndex(-1);

    const lowerQuery = textAfterAt.toLowerCase();

    // Enhanced `@thread:` / `@session:` context reference (reference-only, never dumps transcript)
    if (lowerQuery.startsWith('thread:') || lowerQuery.startsWith('session:')) {
      const subQuery = lowerQuery.slice(lowerQuery.indexOf(':') + 1);
      if (threadList.length === 0 && projectId && typeof api.projectSessions === 'function') {
        void api.projectSessions(projectId, { limit: 20, offset: 0 })
          .then(async (res) => {
            if (!res.ok) return;
            const json = (await res.json()) as { sessions?: Array<{ id: string; summary?: string; title?: string; name?: string }> };
            const rows = Array.isArray(json.sessions) ? json.sessions : [];
            setThreadList(
              rows.map((row) => {
                const label = (row.summary || row.title || row.name || row.id).trim();
                return {
                  name: label,
                  path: `thread:${row.id}`,
                  kind: 'thread' as const,
                  insertText: `[Session: "${label.replace(/"/g, "'")}" (id: ${row.id})]`,
                };
              }),
            );
          })
          .catch(() => undefined);
      }
      const matches = threadList
        .filter((item) => !subQuery || item.name.toLowerCase().includes(subQuery) || item.path.toLowerCase().includes(subQuery))
        .slice(0, 10);
      setFilteredFiles(matches);
      return;
    }

    // Enhanced `@project:` context reference (inserts another workspace project's absolute path)
    if (lowerQuery.startsWith('project:')) {
      const subQuery = lowerQuery.slice(lowerQuery.indexOf(':') + 1);
      if (projectList.length === 0 && typeof api.projects === 'function') {
        void api.projects()
          .then(async (res) => {
            if (!res.ok) return;
            const rows = (await res.json()) as Array<{ projectId?: string; displayName?: string; fullPath?: string; path?: string }>;
            if (!Array.isArray(rows)) return;
            setProjectList(
              rows
                .filter((row) => Boolean(row.fullPath || row.path))
                .map((row) => {
                  const absPath = row.fullPath || row.path || '';
                  return {
                    name: row.displayName || absPath.split('/').pop() || absPath,
                    path: absPath,
                    kind: 'project' as const,
                    insertText: absPath,
                  };
                }),
            );
          })
          .catch(() => undefined);
      }
      const matches = projectList
        .filter((item) => !subQuery || item.name.toLowerCase().includes(subQuery) || item.path.toLowerCase().includes(subQuery))
        .slice(0, 10);
      setFilteredFiles(matches);
      return;
    }

    const matchingFiles = fileList
      .filter(
        (file) =>
          file.name.toLowerCase().includes(lowerQuery) ||
          file.path.toLowerCase().includes(lowerQuery),
      )
      .slice(0, 10);

    setFilteredFiles(matchingFiles);
  }, [input, cursorPosition, fileList, projectId, projectList, threadList]);

  const activeFileMentions = useMemo(() => {
    if (!input || fileMentions.length === 0) {
      return [];
    }
    return fileMentions.filter((path) => input.includes(path));
  }, [fileMentions, input]);

  const sortedFileMentions = useMemo(() => {
    if (activeFileMentions.length === 0) {
      return [];
    }
    const uniqueMentions = Array.from(new Set(activeFileMentions));
    return uniqueMentions.sort((mentionA, mentionB) => mentionB.length - mentionA.length);
  }, [activeFileMentions]);

  const fileMentionRegex = useMemo(() => {
    if (sortedFileMentions.length === 0) {
      return null;
    }
    const pattern = sortedFileMentions.map(escapeRegExp).join('|');
    return new RegExp(`(${pattern})`, 'g');
  }, [sortedFileMentions]);

  const fileMentionSet = useMemo(() => new Set(sortedFileMentions), [sortedFileMentions]);

  const renderInputWithMentions = useCallback(
    (text: string) => {
      if (!text) {
        return '';
      }
      if (!fileMentionRegex) {
        return text;
      }

      const parts = text.split(fileMentionRegex);
      return parts.map((part, index) =>
        fileMentionSet.has(part) ? (
          <span
            key={`mention-${index}`}
            className="-ml-0.5 rounded-md bg-blue-200/70 box-decoration-clone px-0.5 text-transparent dark:bg-blue-300/40"
          >
            {part}
          </span>
        ) : (
          <span key={`text-${index}`}>{part}</span>
        ),
      );
    },
    [fileMentionRegex, fileMentionSet],
  );

  const selectFile = useCallback(
    (file: MentionableFile) => {
      const textBeforeAt = input.slice(0, atSymbolPosition);
      const textAfterAtQuery = input.slice(atSymbolPosition);
      const spaceIndex = textAfterAtQuery.indexOf(' ');
      const textAfterQuery = spaceIndex !== -1 ? textAfterAtQuery.slice(spaceIndex) : '';
      const token = file.insertText ?? file.path;

      const newInput = `${textBeforeAt}${token} ${textAfterQuery}`;
      const newCursorPosition = textBeforeAt.length + token.length + 1;

      if (textareaRef.current && !textareaRef.current.matches(':focus')) {
        textareaRef.current.focus();
      }

      setInput(newInput);
      setCursorPosition(newCursorPosition);
      setFileMentions((previousMentions) =>
        previousMentions.includes(token) ? previousMentions : [...previousMentions, token],
      );

      setShowFileDropdown(false);
      setAtSymbolPosition(-1);

      if (!textareaRef.current) {
        return;
      }

      requestAnimationFrame(() => {
        if (!textareaRef.current) {
          return;
        }
        textareaRef.current.setSelectionRange(newCursorPosition, newCursorPosition);
        if (!textareaRef.current.matches(':focus')) {
          textareaRef.current.focus();
        }
      });
    },
    [input, atSymbolPosition, textareaRef, setInput],
  );

  const handleFileMentionsKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
      if (!showFileDropdown) {
        return false;
      }

      if (event.key === 'Escape') {
        event.preventDefault();
        // The caret is still inside the `@` query, so a refetch landing after
        // this would re-open the dropdown (or first show it, when nothing
        // matched yet) and take the next Enter. Drop it; re-opening the
        // dropdown fetches again.
        fileListRequestRef.current?.abort();
        setShowFileDropdown(false);
        return true;
      }

      if (filteredFiles.length === 0) {
        return false;
      }

      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setSelectedFileIndex((previousIndex) =>
          previousIndex < filteredFiles.length - 1 ? previousIndex + 1 : 0,
        );
        return true;
      }

      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setSelectedFileIndex((previousIndex) =>
          previousIndex > 0 ? previousIndex - 1 : filteredFiles.length - 1,
        );
        return true;
      }

      if (event.key === 'Tab' || event.key === 'Enter') {
        event.preventDefault();
        if (selectedFileIndex >= 0) {
          selectFile(filteredFiles[selectedFileIndex]);
        } else if (filteredFiles.length > 0) {
          selectFile(filteredFiles[0]);
        }
        return true;
      }

      return false;
    },
    [showFileDropdown, filteredFiles, selectedFileIndex, selectFile],
  );

  return {
    showFileDropdown,
    filteredFiles,
    selectedFileIndex,
    renderInputWithMentions,
    selectFile,
    setCursorPosition,
    handleFileMentionsKeyDown,
  };
}
