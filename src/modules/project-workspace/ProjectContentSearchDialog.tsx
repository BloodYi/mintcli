import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CaseSensitive, FileCode2, Loader2, Regex, Search, X } from 'lucide-react';

import { api } from '@/shared/api';
import { extractApiErrorMessage, type ApiErrorPayload } from '@/shared/apiError';
import type { Project } from '@/shared/types';

type ContentSearchMatch = {
  filePath: string;
  relativePath: string;
  line: number;
  column: number;
  lineText: string;
  matchText: string;
};

type ContentSearchResponse = {
  query: string;
  totalMatches: number;
  truncated: boolean;
  engine: 'ripgrep' | 'node';
  matches: ContentSearchMatch[];
};

type ProjectContentSearchDialogProps = {
  open: boolean;
  onClose: () => void;
  project: Project | null;
  onOpenMatch: (filePath: string, line: number) => void;
};

function highlightSegment({ lineText, matchText, column }: ContentSearchMatch) {
  if (!matchText) return lineText;
  const idx = column - 1;
  if (idx < 0 || !lineText.startsWith(matchText, idx)) return lineText;
  return (
    <>
      {lineText.slice(0, idx)}
      <mark className="rounded bg-amber-300/70 px-0.5 text-foreground dark:bg-amber-600/60">
        {lineText.slice(idx, idx + matchText.length)}
      </mark>
      {lineText.slice(idx + matchText.length)}
    </>
  );
}

export default function ProjectContentSearchDialog({
  open,
  onClose,
  project,
  onOpenMatch,
}: ProjectContentSearchDialogProps) {
  const [query, setQuery] = useState('');
  const [glob, setGlob] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [regex, setRegex] = useState(false);
  // Each request owns its response, including when a project is reopened.
  const projectId = project?.projectId;
  const request = useMemo(() => {
    const q = query.trim();
    if (!open || !projectId || !q) return null;
    return {
      projectId,
      params: { q, caseSensitive, regex, glob: glob.trim() || undefined, limit: 150 },
    };
  }, [caseSensitive, glob, open, projectId, query, regex]);
  // Pair the settled data with its request so Enter cannot open stale matches.
  const [response, setResponse] = useState<{
    request: NonNullable<typeof request>;
    result?: ContentSearchResponse;
    error?: string;
  } | null>(null);
  const current = response?.request === request ? response : null;
  const loading = Boolean(request && !current);
  const result = current?.result;
  const error = current?.error;
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      const timer = window.setTimeout(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      }, 15);
      return () => window.clearTimeout(timer);
    }
  }, [open]);

  useEffect(() => {
    if (!request) return undefined;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void api
        .searchProjectContent(
          request.projectId,
          request.params,
          { signal: controller.signal },
        )
        .then(async (res) => {
          const json = (await res.json().catch(() => null)) as
            | (ContentSearchResponse & ApiErrorPayload)
            | null;
          if (!res.ok || !json) {
            throw new Error(extractApiErrorMessage(json, `HTTP ${res.status}`));
          }
          if (!controller.signal.aborted) {
            setResponse({ request, result: json });
            setSelectedIndex(0);
          }
        })
        .catch((err) => {
          if (!controller.signal.aborted) {
            setResponse({ request, error: err instanceof Error ? err.message : '搜索失败' });
          }
        });
    }, 220);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [request]);

  const flatMatches = useMemo(() => result?.matches ?? [], [result]);

  const groupedByFile = useMemo(() => {
    const groups = new Map<string, Array<{ match: ContentSearchMatch; flatIdx: number }>>();
    flatMatches.forEach((match, flatIdx) => {
      const list = groups.get(match.relativePath) ?? [];
      list.push({ match, flatIdx });
      groups.set(match.relativePath, list);
    });
    return Array.from(groups.entries());
  }, [flatMatches]);

  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      } else if (event.key === 'ArrowDown' && flatMatches.length > 0) {
        event.preventDefault();
        setSelectedIndex((prev) => (prev + 1) % flatMatches.length);
      } else if (event.key === 'ArrowUp' && flatMatches.length > 0) {
        event.preventDefault();
        setSelectedIndex((prev) => (prev - 1 + flatMatches.length) % flatMatches.length);
      } else if (event.key === 'Enter' && flatMatches[selectedIndex]) {
        event.preventDefault();
        const chosen = flatMatches[selectedIndex];
        onOpenMatch(chosen.filePath, chosen.line);
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [flatMatches, onClose, onOpenMatch, open, selectedIndex]);

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div
      className="fixed inset-0 z-[85] flex items-start justify-center bg-black/50 p-4 pt-[10vh] backdrop-blur-[1px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="全项目代码全文搜索"
        className="flex max-h-[76vh] w-full max-w-3xl flex-col overflow-hidden rounded-xl border border-border bg-background shadow-2xl"
      >
        <div className="space-y-2 border-b border-border bg-muted/20 p-3">
          <div className="flex items-center gap-2">
            <Search className="h-4 w-4 shrink-0 text-muted-foreground" />
            <input
              ref={inputRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={`在 ${project?.displayName || project?.name || '当前项目'} 中搜索代码正文…`}
              className="flex-1 bg-transparent text-sm text-foreground placeholder:text-muted-foreground focus:outline-none"
            />
            <button
              type="button"
              onClick={() => setCaseSensitive((prev) => !prev)}
              title="区分大小写"
              aria-pressed={caseSensitive}
              className={`rounded border p-1 transition-colors ${
                caseSensitive
                  ? 'border-primary/40 bg-primary/15 text-primary'
                  : 'border-border text-muted-foreground hover:text-foreground'
              }`}
            >
              <CaseSensitive className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setRegex((prev) => !prev)}
              title="正则表达式"
              aria-pressed={regex}
              className={`rounded border p-1 transition-colors ${
                regex
                  ? 'border-primary/40 bg-primary/15 text-primary'
                  : 'border-border text-muted-foreground hover:text-foreground'
              }`}
            >
              <Regex className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
              aria-label="关闭搜索"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <input
              type="text"
              value={glob}
              onChange={(e) => setGlob(e.target.value)}
              placeholder="文件过滤 Glob（可选，如 *.ts, !*.test.*）"
              className="h-7 flex-1 rounded-md border border-border bg-background px-2 font-mono text-[11px] text-foreground focus:border-primary focus:outline-none"
            />
            <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
              {loading && <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />}
              {result && !loading && (
                <span>
                  {result.totalMatches} 处匹配{result.truncated ? '+' : ''} · {groupedByFile.length} 个文件 ({result.engine})
                </span>
              )}
              <kbd className="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-[10px]">
                ↑↓ / Enter
              </kbd>
            </div>
          </div>
        </div>

        <div className="min-h-[220px] flex-1 overflow-y-auto p-2">
          {error ? (
            <div className="p-6 text-center text-xs text-destructive">{error}</div>
          ) : !query.trim() ? (
            <div className="p-10 text-center text-xs text-muted-foreground">
              输入关键字即可通过 Ripgrep 极速搜索当前项目全部源码，点击结果直接跳转对应文件与行号。
            </div>
          ) : loading && flatMatches.length === 0 ? (
            <div className="flex items-center justify-center gap-2 p-10 text-xs text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>正在检索代码库…</span>
            </div>
          ) : flatMatches.length === 0 ? (
            <div className="p-10 text-center text-xs text-muted-foreground">未找到匹配的代码行</div>
          ) : (
            <div className="space-y-3">
              {groupedByFile.map(([relativePath, items]) => (
                <div key={relativePath} className="overflow-hidden rounded-lg border border-border/70">
                  <div className="flex items-center justify-between bg-muted/40 px-2.5 py-1.5 text-xs">
                    <span className="inline-flex min-w-0 items-center gap-1.5 font-mono font-medium text-foreground">
                      <FileCode2 className="h-3.5 w-3.5 shrink-0 text-primary" />
                      <span className="truncate">{relativePath}</span>
                    </span>
                    <span className="shrink-0 rounded bg-background px-1.5 py-0.5 text-[10px] text-muted-foreground">
                      {items.length}
                    </span>
                  </div>
                  <div className="divide-y divide-border/50">
                    {items.map(({ match, flatIdx }) => (
                      <button
                        key={`${match.filePath}:${match.line}:${match.column}:${flatIdx}`}
                        type="button"
                        onClick={() => {
                          onOpenMatch(match.filePath, match.line);
                          onClose();
                        }}
                        className={`flex w-full items-baseline gap-2.5 px-2.5 py-1.5 text-left font-mono text-[11px] transition-colors ${
                          flatIdx === selectedIndex
                            ? 'bg-primary/15 text-foreground'
                            : 'text-muted-foreground hover:bg-accent/50'
                        }`}
                      >
                        <span className="w-10 shrink-0 text-right text-[10px] text-primary">
                          L{match.line}
                        </span>
                        <span className="min-w-0 flex-1 truncate text-foreground">
                          {highlightSegment(match)}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
