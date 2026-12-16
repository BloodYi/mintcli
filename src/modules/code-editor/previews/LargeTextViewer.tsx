import { useEffect, useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight, Code2, FileText, Search } from 'lucide-react';

import type { CodeEditorGotoTarget } from '@/shared/types';

type LargeTextViewerProps = {
  content: string;
  fontSize?: number;
  gotoTarget?: CodeEditorGotoTarget | null;
  onSwitchToFullEditor: () => void;
};

const LINES_PER_PAGE = 250;

export default function LargeTextViewer({
  content,
  fontSize,
  gotoTarget = null,
  onSwitchToFullEditor,
}: LargeTextViewerProps) {
  const lines = useMemo(() => content.split(/\r\n|\r|\n/), [content]);
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  const [jumpDraft, setJumpDraft] = useState('');

  const matchedEntries = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return null;
    const hits: Array<{ lineNumber: number; text: string }> = [];
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i].toLowerCase().includes(needle)) {
        hits.push({ lineNumber: i + 1, text: lines[i] });
        if (hits.length >= 1000) break;
      }
    }
    return hits;
  }, [lines, query]);

  const totalItems = matchedEntries ? matchedEntries.length : lines.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / LINES_PER_PAGE));

  const rawTotalPages = Math.max(1, Math.ceil(lines.length / LINES_PER_PAGE));

  useEffect(() => {
    if (!gotoTarget?.line) return;
    setQuery('');
    const targetPage = Math.max(0, Math.min(rawTotalPages - 1, Math.floor((gotoTarget.line - 1) / LINES_PER_PAGE)));
    setPage(targetPage);
  }, [gotoTarget, rawTotalPages]);

  const clampedPage = Math.min(page, totalPages - 1);
  const startIdx = clampedPage * LINES_PER_PAGE;
  const endIdx = Math.min(totalItems, startIdx + LINES_PER_PAGE);

  const visibleLines = useMemo(() => {
    if (matchedEntries) {
      return matchedEntries.slice(startIdx, endIdx);
    }
    return lines.slice(startIdx, endIdx).map((text, idx) => ({
      lineNumber: startIdx + idx + 1,
      text,
    }));
  }, [endIdx, lines, matchedEntries, startIdx]);

  const handleJump = () => {
    const num = Number.parseInt(jumpDraft, 10);
    if (!Number.isFinite(num) || num < 1) return;
    setQuery('');
    setPage(Math.max(0, Math.min(Math.ceil(lines.length / LINES_PER_PAGE) - 1, Math.floor((num - 1) / LINES_PER_PAGE))));
    setJumpDraft('');
  };

  return (
    <div className="flex h-full flex-col bg-background">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-amber-500/10 px-3 py-2 text-xs">
        <div className="flex items-center gap-2 text-foreground">
          <FileText className="h-3.5 w-3.5 text-amber-500" />
          <span className="font-medium">大文件分块只读模式</span>
          <span className="text-muted-foreground">
            {lines.length.toLocaleString()} 行 · {(content.length / 1024).toFixed(0)} KB
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-muted-foreground" />
            <input
              type="text"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setPage(0);
              }}
              placeholder="过滤日志/关键字…"
              className="h-7 w-44 rounded-md border border-border bg-background pl-6 pr-2 text-xs text-foreground focus:border-primary focus:outline-none"
            />
          </div>

          <form
            className="flex items-center gap-1"
            onSubmit={(e) => {
              e.preventDefault();
              handleJump();
            }}
          >
            <input
              type="number"
              min={1}
              max={lines.length}
              value={jumpDraft}
              onChange={(e) => setJumpDraft(e.target.value)}
              placeholder="跳到行…"
              className="h-7 w-20 rounded-md border border-border bg-background px-2 text-xs text-foreground focus:border-primary focus:outline-none"
            />
          </form>

          <button
            type="button"
            onClick={onSwitchToFullEditor}
            className="inline-flex h-7 items-center gap-1 rounded-md border border-border bg-card px-2 text-[11px] font-medium text-foreground hover:bg-accent"
            title="强制加载完整 CodeMirror 编辑器（可能较慢）"
          >
            <Code2 className="h-3 w-3" />
            <span>完整编辑</span>
          </button>
        </div>
      </div>

      <div
        className="flex-1 overflow-auto font-mono text-xs leading-5"
        style={fontSize ? { fontSize: `${fontSize}px`, lineHeight: 1.55 } : undefined}
      >
        {visibleLines.length === 0 ? (
          <div className="p-8 text-center text-muted-foreground">未匹配到任何行</div>
        ) : (
          <table className="w-full border-collapse">
            <tbody>
              {visibleLines.map((entry) => {
                const isTarget = gotoTarget?.line === entry.lineNumber;
                return (
                  <tr
                    key={entry.lineNumber}
                    className={isTarget ? 'bg-primary/15' : 'hover:bg-muted/35'}
                  >
                    <td className="w-14 select-none border-r border-border/60 px-2 text-right text-[11px] text-muted-foreground">
                      {entry.lineNumber}
                    </td>
                    <td className="whitespace-pre-wrap break-all px-3 text-foreground">
                      {entry.text || ' '}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      <div className="flex items-center justify-between border-t border-border bg-muted/20 px-3 py-1.5 text-xs text-muted-foreground">
        <span>
          显示第 {startIdx + 1}–{endIdx} {matchedEntries ? '条匹配' : '行'} / 共 {totalItems.toLocaleString()}
          {matchedEntries && matchedEntries.length >= 1000 ? '（仅显示前 1000 条匹配）' : ''}
        </span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            disabled={clampedPage === 0}
            onClick={() => setPage((p) => Math.max(0, p - 1))}
            className="inline-flex h-6 items-center rounded border border-border px-1.5 hover:bg-accent disabled:opacity-40"
          >
            <ChevronLeft className="h-3.5 w-3.5" />
          </button>
          <span className="px-1.5 font-mono text-[11px]">
            {clampedPage + 1} / {totalPages}
          </span>
          <button
            type="button"
            disabled={clampedPage >= totalPages - 1}
            onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
            className="inline-flex h-6 items-center rounded border border-border px-1.5 hover:bg-accent disabled:opacity-40"
          >
            <ChevronRight className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
}
