import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { Columns2, MessageSquarePlus, Rows3, Search, X } from 'lucide-react';

import { addReviewComment } from '@/shared/reviewComments';

type GitDiffViewerProps = {
  diff: string | null;
  isMobile: boolean;
  wrapText: boolean;
  /** Optional file path + projectId enable line-level Review Comments into the chat composer. */
  filePath?: string;
  projectId?: string;
  /** Optional externally driven search query (e.g. from Turn Diff cross-file search). */
  initialSearchQuery?: string;
};

type ParsedDiffRow = {
  index: number;
  raw: string;
  kind: 'add' | 'del' | 'context' | 'hunk' | 'meta';
  oldLine: number | null;
  newLine: number | null;
};

type SplitPair = {
  left: ParsedDiffRow | null;
  right: ParsedDiffRow | null;
};

const PREVIEW_CHARACTER_LIMIT = 200_000;
const PREVIEW_LINE_LIMIT = 1_500;

function parseUnifiedDiff(diff: string): {
  rows: ParsedDiffRow[];
  isCharacterTruncated: boolean;
  isLineTruncated: boolean;
} {
  const isCharacterTruncated = diff.length > PREVIEW_CHARACTER_LIMIT;
  const previewText = isCharacterTruncated ? diff.slice(0, PREVIEW_CHARACTER_LIMIT) : diff;
  const rawLines = previewText.split('\n');
  const isLineTruncated = rawLines.length > PREVIEW_LINE_LIMIT;
  const lines = isLineTruncated ? rawLines.slice(0, PREVIEW_LINE_LIMIT) : rawLines;

  let oldLine: number | null = null;
  let newLine: number | null = null;
  const rows: ParsedDiffRow[] = [];

  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index];
    if (raw.startsWith('@@')) {
      const match = raw.match(/@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      oldLine = match ? Number.parseInt(match[1], 10) : null;
      newLine = match ? Number.parseInt(match[2], 10) : null;
      rows.push({ index, raw, kind: 'hunk', oldLine: null, newLine: null });
      continue;
    }

    if (
      raw.startsWith('diff --git ')
      || raw.startsWith('index ')
      || raw.startsWith('--- ')
      || raw.startsWith('+++ ')
      || raw.startsWith('new file mode')
      || raw.startsWith('deleted file mode')
      || raw.startsWith('\\ No newline')
    ) {
      rows.push({ index, raw, kind: 'meta', oldLine: null, newLine: null });
      continue;
    }

    if (raw.startsWith('+')) {
      const assigned = newLine;
      if (newLine !== null) newLine += 1;
      rows.push({ index, raw, kind: 'add', oldLine: null, newLine: assigned });
      continue;
    }

    if (raw.startsWith('-')) {
      const assigned = oldLine;
      if (oldLine !== null) oldLine += 1;
      rows.push({ index, raw, kind: 'del', oldLine: assigned, newLine: null });
      continue;
    }

    const assignedOld = oldLine;
    const assignedNew = newLine;
    if (oldLine !== null) oldLine += 1;
    if (newLine !== null) newLine += 1;
    rows.push({ index, raw, kind: 'context', oldLine: assignedOld, newLine: assignedNew });
  }

  return { rows, isCharacterTruncated, isLineTruncated };
}

function buildSplitPairs(rows: ParsedDiffRow[]): SplitPair[] {
  const pairs: SplitPair[] = [];
  let i = 0;
  while (i < rows.length) {
    const row = rows[i];
    if (row.kind === 'hunk' || row.kind === 'meta' || row.kind === 'context') {
      pairs.push({ left: row, right: row });
      i += 1;
      continue;
    }
    const dels: ParsedDiffRow[] = [];
    const adds: ParsedDiffRow[] = [];
    while (i < rows.length && (rows[i].kind === 'del' || rows[i].kind === 'add')) {
      if (rows[i].kind === 'del') dels.push(rows[i]);
      else adds.push(rows[i]);
      i += 1;
    }
    const maxLen = Math.max(dels.length, adds.length);
    for (let j = 0; j < maxLen; j += 1) {
      pairs.push({ left: dels[j] ?? null, right: adds[j] ?? null });
    }
  }
  return pairs;
}

function buildRangeLabel(selectedRows: ParsedDiffRow[]): string {
  const first = selectedRows[0];
  const last = selectedRows[selectedRows.length - 1];
  if (!first || !last) return 'selection';
  const startNum = first.newLine ?? first.oldLine ?? first.index + 1;
  const endNum = last.newLine ?? last.oldLine ?? last.index + 1;
  const prefix =
    selectedRows.every((r) => r.kind === 'add')
      ? '+'
      : selectedRows.every((r) => r.kind === 'del')
        ? '-'
        : 'L';
  return startNum === endNum ? `${prefix}${startNum}` : `${prefix}${startNum} to ${prefix}${endNum}`;
}

/** Rendered by the git panel's changes, turns, compare and history views to display one file's diff. */
export default function GitDiffViewer({
  diff,
  isMobile,
  wrapText,
  filePath,
  projectId,
  initialSearchQuery = '',
}: GitDiffViewerProps) {
  const parsed = useMemo(() => parseUnifiedDiff(diff || ''), [diff]);
  const isPreviewTruncated = parsed.isCharacterTruncated || parsed.isLineTruncated;

  const [viewMode, setViewMode] = useState<'unified' | 'split'>('unified');
  const [searchOpen, setSearchOpen] = useState(Boolean(initialSearchQuery));
  const [searchQuery, setSearchQuery] = useState(initialSearchQuery);
  const [selection, setSelection] = useState<{ start: number; end: number } | null>(null);
  const [commentDraft, setCommentDraft] = useState('');
  const [addedNotice, setAddedNotice] = useState(false);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (initialSearchQuery !== undefined) {
      setSearchQuery(initialSearchQuery);
      if (initialSearchQuery) setSearchOpen(true);
    }
  }, [initialSearchQuery]);

  const canComment = Boolean(filePath && projectId);
  const normalizedQuery = searchQuery.trim().toLowerCase();

  const matchingRowIndices = useMemo(() => {
    if (!normalizedQuery) return new Set<number>();
    const set = new Set<number>();
    for (const row of parsed.rows) {
      if (row.raw.toLowerCase().includes(normalizedQuery)) {
        set.add(row.index);
      }
    }
    return set;
  }, [normalizedQuery, parsed.rows]);

  const splitPairs = useMemo(
    () => (viewMode === 'split' && !isMobile ? buildSplitPairs(parsed.rows) : []),
    [isMobile, parsed.rows, viewMode],
  );

  if (!diff) {
    return (
      <div className="p-4 text-center text-sm text-muted-foreground">
        No diff available
      </div>
    );
  }

  const handleRowSelect = (rowIndex: number, shiftKey: boolean) => {
    if (!canComment) return;
    setAddedNotice(false);
    setSelection((previous) => {
      if (shiftKey && previous) {
        return {
          start: Math.min(previous.start, rowIndex),
          end: Math.max(previous.end, rowIndex),
        };
      }
      if (previous && previous.start === rowIndex && previous.end === rowIndex) {
        return null;
      }
      return { start: rowIndex, end: rowIndex };
    });
  };

  const selectedRows = selection
    ? parsed.rows.filter((row) => row.index >= selection.start && row.index <= selection.end)
    : [];

  const handleSubmitComment = () => {
    if (!canComment || !filePath || !projectId || selectedRows.length === 0 || !commentDraft.trim()) {
      return;
    }
    const first = selectedRows[0];
    const last = selectedRows[selectedRows.length - 1];
    addReviewComment({
      projectId,
      source: 'diff',
      filePath,
      rangeLabel: buildRangeLabel(selectedRows),
      startLine: first.newLine ?? first.oldLine ?? first.index + 1,
      endLine: last.newLine ?? last.oldLine ?? last.index + 1,
      excerpt: selectedRows.map((row) => row.raw).join('\n'),
      fenceLanguage: 'diff',
      comment: commentDraft.trim(),
    });
    setCommentDraft('');
    setSelection(null);
    setAddedNotice(true);
    window.setTimeout(() => setAddedNotice(false), 2500);
  };

  const rowColorClass = (kind: ParsedDiffRow['kind'], isSelected: boolean, isSearchHit: boolean) => {
    if (isSelected) return 'bg-primary/15 text-foreground ring-1 ring-inset ring-primary/30';
    if (isSearchHit) return 'bg-amber-200/70 text-foreground dark:bg-amber-500/25';
    if (kind === 'add') return 'bg-green-50 text-green-700 dark:bg-green-950/50 dark:text-green-300';
    if (kind === 'del') return 'bg-red-50 text-red-700 dark:bg-red-950/50 dark:text-red-300';
    if (kind === 'hunk') return 'bg-primary/5 text-primary';
    return 'text-muted-foreground/80';
  };

  const renderInlineCommentBox = () => {
    if (!canComment || !selection || selectedRows.length === 0) return null;
    return (
      <div className="border-y border-primary/30 bg-card px-3 py-2 text-xs">
        <div className="mb-1.5 flex items-center justify-between text-[11px]">
          <span className="font-mono font-medium text-primary">
            批注 {filePath} ({buildRangeLabel(selectedRows)})
          </span>
          <button
            type="button"
            onClick={() => setSelection(null)}
            className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
        <textarea
          value={commentDraft}
          onChange={(e) => setCommentDraft(e.target.value)}
          rows={2}
          autoFocus
          placeholder="写下针对所选改动的批注或修改要求… (Ctrl/Cmd+Enter 加入对话)"
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              handleSubmitComment();
            } else if (e.key === 'Escape') {
              setSelection(null);
            }
          }}
          className="w-full resize-none rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs text-foreground focus:border-primary focus:outline-none"
        />
        <div className="mt-1.5 flex items-center justify-between">
          <span className="text-[10px] text-muted-foreground">提示：按住 Shift 点击另一行可框选多行</span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setSelection(null)}
              className="rounded-md px-2 py-1 text-[11px] text-muted-foreground hover:bg-muted"
            >
              取消
            </button>
            <button
              type="button"
              disabled={!commentDraft.trim()}
              onClick={handleSubmitComment}
              className="inline-flex items-center gap-1 rounded-md bg-primary px-2.5 py-1 text-[11px] font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-40"
            >
              <MessageSquarePlus className="h-3 w-3" />
              加入对话批注
            </button>
          </div>
        </div>
      </div>
    );
  };

  return (
    <div
      className="diff-viewer"
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') {
          e.preventDefault();
          setSearchOpen(true);
          window.setTimeout(() => searchInputRef.current?.focus(), 0);
        }
      }}
    >
      {/* Compact toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 bg-muted/30 px-2.5 py-1 text-[11px] text-muted-foreground">
        <div className="flex items-center gap-2">
          {canComment && (
            <span className="hidden sm:inline">点击行号可批注到对话（Shift 多选）</span>
          )}
          {addedNotice && (
            <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 font-medium text-emerald-700 dark:text-emerald-300">
              已加入对话输入框批注
            </span>
          )}
        </div>

        <div className="ml-auto flex items-center gap-1.5">
          {searchOpen ? (
            <div className="flex items-center gap-1 rounded-md border border-border bg-background px-1.5 py-0.5">
              <Search className="h-3 w-3 text-muted-foreground" />
              <input
                ref={searchInputRef}
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="查找 diff…"
                className="w-28 bg-transparent text-[11px] text-foreground focus:outline-none sm:w-36"
              />
              {normalizedQuery && (
                <span className="font-mono text-[10px] text-muted-foreground">
                  {matchingRowIndices.size}
                </span>
              )}
              <button
                type="button"
                onClick={() => {
                  setSearchQuery('');
                  setSearchOpen(false);
                }}
                className="rounded p-0.5 hover:bg-muted"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => {
                setSearchOpen(true);
                window.setTimeout(() => searchInputRef.current?.focus(), 0);
              }}
              title="在 Diff 内查找 (Ctrl/Cmd+F)"
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-muted hover:text-foreground"
            >
              <Search className="h-3 w-3" />
              <span className="hidden sm:inline">查找</span>
            </button>
          )}

          {!isMobile && (
            <div className="inline-flex overflow-hidden rounded-md border border-border/70 bg-background">
              <button
                type="button"
                onClick={() => setViewMode('unified')}
                title="统一视图"
                className={`inline-flex items-center gap-1 px-1.5 py-0.5 ${viewMode === 'unified' ? 'bg-primary/15 text-primary' : 'hover:bg-muted'}`}
              >
                <Rows3 className="h-3 w-3" />
                <span>统一</span>
              </button>
              <button
                type="button"
                onClick={() => setViewMode('split')}
                title="分栏对比视图"
                className={`inline-flex items-center gap-1 border-l border-border/70 px-1.5 py-0.5 ${viewMode === 'split' ? 'bg-primary/15 text-primary' : 'hover:bg-muted'}`}
              >
                <Columns2 className="h-3 w-3" />
                <span>分栏</span>
              </button>
            </div>
          )}
        </div>
      </div>

      {isPreviewTruncated && (
        <div className="m-2 rounded-md border border-border bg-card px-3 py-2 text-xs text-muted-foreground">
          Large diff preview: rendering is limited to keep the tab responsive.
        </div>
      )}

      {viewMode === 'split' && !isMobile ? (
        <div className="font-mono text-xs">
          {splitPairs.map((pair, idx) => {
            const leftSelected = Boolean(
              selection && pair.left && pair.left.index >= selection.start && pair.left.index <= selection.end,
            );
            const rightSelected = Boolean(
              selection && pair.right && pair.right.index >= selection.start && pair.right.index <= selection.end,
            );
            const isAnchorEnd = Boolean(
              selection
              && ((pair.left && pair.left.index === selection.end) || (pair.right && pair.right.index === selection.end)),
            );

            if (pair.left && (pair.left.kind === 'hunk' || pair.left.kind === 'meta')) {
              return (
                <div
                  key={`split-${idx}`}
                  className={`px-3 py-0.5 ${rowColorClass(pair.left.kind, false, matchingRowIndices.has(pair.left.index))}`}
                >
                  {pair.left.raw}
                </div>
              );
            }

            return (
              <Fragment key={`split-${idx}`}>
                <div className="grid grid-cols-2 divide-x divide-border/50">
                  <div
                    onClick={(e) => pair.left && handleRowSelect(pair.left.index, e.shiftKey)}
                    className={`flex min-w-0 ${canComment && pair.left ? 'cursor-pointer' : ''} ${
                      pair.left
                        ? rowColorClass(pair.left.kind, leftSelected, matchingRowIndices.has(pair.left.index))
                        : 'bg-muted/20'
                    }`}
                  >
                    <span className="w-9 shrink-0 select-none px-1.5 py-0.5 text-right text-[10px] text-muted-foreground/60">
                      {pair.left?.oldLine ?? ''}
                    </span>
                    <span className="min-w-0 flex-1 overflow-x-auto whitespace-pre px-2 py-0.5">
                      {pair.left?.raw ?? ''}
                    </span>
                  </div>
                  <div
                    onClick={(e) => pair.right && handleRowSelect(pair.right.index, e.shiftKey)}
                    className={`flex min-w-0 ${canComment && pair.right ? 'cursor-pointer' : ''} ${
                      pair.right
                        ? rowColorClass(pair.right.kind, rightSelected, matchingRowIndices.has(pair.right.index))
                        : 'bg-muted/20'
                    }`}
                  >
                    <span className="w-9 shrink-0 select-none px-1.5 py-0.5 text-right text-[10px] text-muted-foreground/60">
                      {pair.right?.newLine ?? ''}
                    </span>
                    <span className="min-w-0 flex-1 overflow-x-auto whitespace-pre px-2 py-0.5">
                      {pair.right?.raw ?? ''}
                    </span>
                  </div>
                </div>
                {isAnchorEnd && renderInlineCommentBox()}
              </Fragment>
            );
          })}
        </div>
      ) : (
        <div className="font-mono text-xs">
          {parsed.rows.map((row) => {
            const isSelected = Boolean(selection && row.index >= selection.start && row.index <= selection.end);
            const isSearchHit = matchingRowIndices.has(row.index);
            const selectable = canComment && row.kind !== 'meta';
            return (
              <Fragment key={row.index}>
                <div
                  onClick={(e) => selectable && handleRowSelect(row.index, e.shiftKey)}
                  className={`group flex items-stretch ${selectable ? 'cursor-pointer' : ''} ${rowColorClass(row.kind, isSelected, isSearchHit)}`}
                >
                  {row.kind !== 'meta' && row.kind !== 'hunk' && (
                    <span className="flex shrink-0 select-none items-center gap-0.5 border-r border-border/40 px-1.5 py-0.5 text-right text-[10px] text-muted-foreground/60">
                      <span className="w-6">{row.oldLine ?? ''}</span>
                      <span className="w-6">{row.newLine ?? ''}</span>
                      {canComment && (
                        <span
                          aria-hidden
                          className="ml-0.5 inline-flex h-3.5 w-3.5 items-center justify-center rounded bg-primary/15 text-[10px] font-bold text-primary opacity-0 group-hover:opacity-100"
                        >
                          +
                        </span>
                      )}
                    </span>
                  )}
                  <div
                    className={`min-w-0 flex-1 px-2.5 py-0.5 ${
                      isMobile && wrapText ? 'whitespace-pre-wrap break-all' : 'overflow-x-auto whitespace-pre'
                    }`}
                  >
                    {row.raw}
                  </div>
                </div>
                {selection && row.index === selection.end && renderInlineCommentBox()}
              </Fragment>
            );
          })}
        </div>
      )}
    </div>
  );
}
