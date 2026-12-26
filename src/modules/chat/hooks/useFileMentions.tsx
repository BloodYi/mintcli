import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Dispatch, KeyboardEvent, RefObject, SetStateAction } from 'react';

import { api } from '@/shared/api';
import { useProjectFileNames } from '@/shared/hooks/useProjectFileNames';
import { escapeRegExp } from '@/modules/chat/utils/chatFormatting';
import type { MentionableFile, Project, ProjectSession } from '@/shared/types';

type UseFileMentionsOptions = {
  selectedProject: Project | null;
  input: string;
  setInput: Dispatch<SetStateAction<string>>;
  textareaRef: RefObject<HTMLTextAreaElement>;
};

/** Used by the composer to suggest project files, threads and projects at the current caret. */
export function useFileMentions({ selectedProject, input, setInput, textareaRef }: UseFileMentionsOptions) {
  const projectId = selectedProject?.projectId;
  // The caret can move independently of the text while editing an earlier reference.
  const [cursorPosition, setCursorPosition] = useState(0);
  // Only proposals explicitly inserted from this picker receive a highlight in the input.
  const [fileMentions, setFileMentions] = useState<string[]>([]);
  const mention = useMemo(() => {
    const before = input.slice(0, cursorPosition);
    const start = before.lastIndexOf('@');
    if (start < 0) return null;
    const fragment = before.slice(start + 1);
    if (/\s/.test(fragment)) return null;
    const prefix = /^(thread|session|project):/i.exec(fragment);
    const kind = !prefix ? 'file' : prefix[1].toLowerCase() === 'project' ? 'project' : 'thread';
    return { projectId, start, kind, query: fragment.slice(prefix?.[0].length ?? 0).toLowerCase() };
  }, [input, cursorPosition, projectId]);

  // Escape applies only to the current edit. A late response cannot reopen the menu.
  const [dismissed, setDismissed] = useState<typeof mention>(null);
  const showFileDropdown = Boolean(mention && mention !== dismissed);
  const kind = showFileDropdown ? mention?.kind : undefined;
  const atSymbolPosition = mention?.start ?? -1;
  const query = mention?.query ?? '';
  const { files, cancel } = useProjectFileNames(
    projectId, kind === 'file', query, input.length > 0 && !input.includes('@'),
  );

  // Keep the most recent non-file list tied to its source. Empty is a valid response.
  const [references, setReferences] = useState<{
    projectId?: string; kind: 'project' | 'thread'; items: MentionableFile[];
  } | null>(null);
  useEffect(() => {
    if (kind !== 'thread' && kind !== 'project') return;
    if (kind === 'thread' && !projectId) return;
    const controller = new AbortController();
    const { signal } = controller;

    async function readReferences() {
      if (kind === 'thread' && projectId) {
        const response = await api.projectSessions(projectId, { limit: 20, offset: 0 }, { signal });
        if (!response.ok) return;
        const { sessions } = await response.json() as { sessions?: ProjectSession[] };
        if (signal.aborted || !Array.isArray(sessions)) return;
        const items = sessions.map((row): MentionableFile => {
          const label = (row.summary || row.title || row.name || row.id).trim();
          return {
            name: label, path: `thread:${row.id}`, kind: 'thread',
            insertText: `[Session: "${label.replace(/"/g, "'")}" (id: ${row.id})]`,
          };
        });
        setReferences({ projectId, kind, items });
      } else if (kind === 'project') {
        const response = await api.projects({ signal });
        if (!response.ok) return;
        const rows: unknown = await response.json();
        if (signal.aborted || !Array.isArray(rows)) return;
        const items = (rows as Project[]).filter(row => row.fullPath || row.path).map((row): MentionableFile => {
          const path = row.fullPath || row.path || '';
          return { name: row.displayName || path.split(/[\\/]/).pop() || path, path, kind: 'project', insertText: path };
        });
        setReferences({ projectId, kind, items });
      }
    }

    void readReferences().catch(() => undefined);
    return () => controller.abort();
  }, [kind, projectId]);

  const filteredFiles = useMemo((): MentionableFile[] => {
    if (!kind) return [];
    const matches: MentionableFile[] = [];
    if (kind === 'file') {
      // The portable path includes the filename. Stop once all visible rows are filled.
      for (const file of files) {
        if (query && !file.relativePath.toLowerCase().includes(query)) continue;
        matches.push({ name: file.name, path: file.relativePath, relativePath: file.path });
        if (matches.length === 10) break;
      }
    } else if (references && references.kind === kind && references.projectId === projectId) {
      for (const item of references.items) {
        if (query && !item.name.toLowerCase().includes(query) && !item.path.toLowerCase().includes(query)) continue;
        matches.push(item);
        if (matches.length === 10) break;
      }
    }
    return matches;
  }, [kind, query, files, references, projectId]);

  // Arrow-key navigation is valid only for the list it selected from.
  const [highlight, setHighlight] = useState<{ items: MentionableFile[]; index: number } | null>(null);
  const selectedFileIndex = highlight?.items === filteredFiles ? highlight.index : -1;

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

      setDismissed(mention);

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
    [input, atSymbolPosition, textareaRef, setInput, mention],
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
        cancel();
        setDismissed(mention);
        return true;
      }

      if (filteredFiles.length === 0) {
        return false;
      }

      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const down = event.key === 'ArrowDown';
        setHighlight(previous => {
          const index = previous?.items === filteredFiles ? previous.index : -1;
          const count = filteredFiles.length;
          const next = down ? (index + 1) % count : index > 0 ? index - 1 : count - 1;
          return { items: filteredFiles, index: next };
        });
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
    [showFileDropdown, filteredFiles, selectedFileIndex, selectFile, cancel, mention],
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
