import { useSyncExternalStore } from 'react';

export type ReviewCommentItem = {
  id: string;
  projectId: string;
  source: 'diff' | 'file' | 'assistant';
  filePath: string;
  rangeLabel: string;
  startLine: number;
  endLine: number;
  excerpt: string;
  fenceLanguage: string;
  comment: string;
  createdAt: number;
};

const STORAGE_KEY = 'mintcli:review-comments:v1';
const MAX_COMMENTS_PER_PROJECT = 30;
const EMPTY_LIST: ReviewCommentItem[] = [];

type Listener = () => void;
const listeners = new Set<Listener>();

let stateByProject: Record<string, ReviewCommentItem[]> = readInitialState();

function readInitialState(): Record<string, ReviewCommentItem[]> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as Record<string, ReviewCommentItem[]>;
  } catch {
    return {};
  }
}

function persistState(next: Record<string, ReviewCommentItem[]>): void {
  stateByProject = next;
  if (typeof window !== 'undefined') {
    try {
      window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore storage quota errors.
    }
  }
  listeners.forEach((listener) => listener());
}

export function inferFenceLanguage(filePath: string): string {
  const ext = filePath.split('.').pop()?.toLowerCase() ?? '';
  const map: Record<string, string> = {
    ts: 'ts',
    tsx: 'tsx',
    js: 'js',
    jsx: 'jsx',
    mjs: 'js',
    cjs: 'js',
    py: 'python',
    rs: 'rust',
    go: 'go',
    java: 'java',
    kt: 'kotlin',
    rb: 'ruby',
    php: 'php',
    cs: 'csharp',
    cpp: 'cpp',
    cc: 'cpp',
    c: 'c',
    h: 'c',
    sh: 'bash',
    bash: 'bash',
    zsh: 'bash',
    json: 'json',
    yaml: 'yaml',
    yml: 'yaml',
    toml: 'toml',
    md: 'markdown',
    html: 'html',
    css: 'css',
    scss: 'scss',
    sql: 'sql',
    vue: 'vue',
    svelte: 'svelte',
  };
  return map[ext] ?? '';
}

export function formatCodeFence(language: string, contents: string): string {
  const longestRun = Math.max(0, ...Array.from(contents.matchAll(/`+/g), (match) => match[0].length));
  const fence = '`'.repeat(Math.max(3, longestRun + 1));
  return `${fence}${language}\n${contents.trimEnd()}\n${fence}`;
}

export function formatReviewCommentsForPrompt(comments: ReadonlyArray<ReviewCommentItem>, userInstruction?: string): string {
  if (comments.length === 0) return (userInstruction ?? '').trim();

  const sections = comments.map((item, idx) => {
    if (item.source === 'assistant') {
      const quoted = item.excerpt
        .trim()
        .split('\n')
        .map((line) => `> ${line}`)
        .join('\n');
      const note = item.comment.trim() ? `\nComment: ${item.comment.trim()}` : '';
      return `### ${idx + 1}. [Assistant Quote]\n${quoted}${note}`;
    }
    const kindLabel = item.source === 'diff' ? 'Diff Review' : 'File Comment';
    const header = `### ${idx + 1}. [${kindLabel}] \`${item.filePath}\` (${item.rangeLabel})`;
    const excerptBlock = item.excerpt.trim()
      ? `\n${formatCodeFence(item.fenceLanguage || (item.source === 'diff' ? 'diff' : ''), item.excerpt)}`
      : '';
    const note = `\nComment: ${item.comment.trim()}`;
    return `${header}${excerptBlock}${note}`;
  });

  const body = `Please address the following review comments:\n\n${sections.join('\n\n')}`;
  const trimmedInstruction = (userInstruction ?? '').trim();
  return trimmedInstruction ? `${trimmedInstruction}\n\n${body}` : body;
}

export function subscribeReviewComments(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getReviewCommentsForProject(projectId: string | null | undefined): ReviewCommentItem[] {
  if (!projectId) return EMPTY_LIST;
  return stateByProject[projectId] ?? EMPTY_LIST;
}

export function addReviewComment(input: Omit<ReviewCommentItem, 'id' | 'createdAt'>): ReviewCommentItem {
  const item: ReviewCommentItem = {
    ...input,
    id: `rc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    comment: input.comment.trim(),
    createdAt: Date.now(),
  };
  const current = stateByProject[item.projectId] ?? [];
  const nextList = [...current, item].slice(-MAX_COMMENTS_PER_PROJECT);
  persistState({ ...stateByProject, [item.projectId]: nextList });
  return item;
}

export function updateReviewComment(projectId: string, id: string, comment: string): void {
  const current = stateByProject[projectId];
  if (!current) return;
  const trimmed = comment.trim();
  if (!trimmed) {
    removeReviewComment(projectId, id);
    return;
  }
  const nextList = current.map((item) => (item.id === id ? { ...item, comment: trimmed } : item));
  persistState({ ...stateByProject, [projectId]: nextList });
}

export function removeReviewComment(projectId: string, id: string): void {
  const current = stateByProject[projectId];
  if (!current) return;
  const nextList = current.filter((item) => item.id !== id);
  const next = { ...stateByProject };
  if (nextList.length === 0) {
    delete next[projectId];
  } else {
    next[projectId] = nextList;
  }
  persistState(next);
}

/** Chat submission removes only the immutable versions actually sent. Edits replace objects. */
export function consumeReviewComments(projectId: string, submitted: readonly ReviewCommentItem[]): void {
  const current = stateByProject[projectId];
  if (!current || !submitted.length) return;
  const remaining = current.filter((item) => !submitted.includes(item));
  if (remaining.length === current.length) return;
  if (!remaining.length) clearReviewComments(projectId);
  else persistState({ ...stateByProject, [projectId]: remaining });
}

export function clearReviewComments(projectId: string): void {
  if (!stateByProject[projectId]) return;
  const next = { ...stateByProject };
  delete next[projectId];
  persistState(next);
}

export function useProjectReviewComments(projectId: string | null | undefined): ReviewCommentItem[] {
  return useSyncExternalStore(
    subscribeReviewComments,
    () => getReviewCommentsForProject(projectId),
    () => EMPTY_LIST,
  );
}

export function resetReviewCommentsForTests(): void {
  persistState({});
}
