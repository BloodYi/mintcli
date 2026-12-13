import { useCallback, useEffect, useMemo, useState } from 'react';
import { ChevronRight, History, RefreshCw, Search, Sparkles } from 'lucide-react';

import { api } from '@/shared/api';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import GitDiffViewer from '@/modules/git-panel/GitDiffViewer';

type TurnCheckpointFile = {
  path: string;
  additions: number;
  deletions: number;
  binary?: boolean;
};

type TurnCheckpointSummary = {
  id: string;
  sessionId: string;
  projectPath: string;
  turnIndex: number;
  files: TurnCheckpointFile[];
  totalAdditions: number;
  totalDeletions: number;
  createdAt: string;
};

type TurnDiffsViewProps = {
  projectId: string;
  sessionId: string | null;
  isMobile: boolean;
  wrapText: boolean;
  onOpenFile?: (filePath: string) => void;
};

/**
 * Displays automatic per-turn Git diffs captured cleanly around each agent turn
 * (isolating that turn's edits from unrelated branch pulls or manual changes).
 */
export default function TurnDiffsView({
  projectId,
  sessionId,
  isMobile,
  wrapText,
  onOpenFile,
}: TurnDiffsViewProps) {
  const { subscribe } = useWebSocket();
  const [turns, setTurns] = useState<TurnCheckpointSummary[]>([]);
  const [selectedTurnId, setSelectedTurnId] = useState<string | null>(null);
  const [turnDiffs, setTurnDiffs] = useState<Record<string, string>>({});
  const [expandedFiles, setExpandedFiles] = useState<Set<string>>(new Set());
  const [searchQuery, setSearchQuery] = useState('');
  const [loadingTurns, setLoadingTurns] = useState(false);
  const [loadingDiff, setLoadingDiff] = useState(false);

  const loadTurns = useCallback(async () => {
    if (!projectId || !sessionId) {
      setTurns([]);
      setSelectedTurnId(null);
      return;
    }
    setLoadingTurns(true);
    try {
      const res = await api.git.turnDiffs(projectId, sessionId);
      if (!res.ok) return;
      const data = (await res.json()) as { turns?: TurnCheckpointSummary[] };
      const list = Array.isArray(data.turns) ? data.turns : [];
      setTurns(list);
      setSelectedTurnId((prev) => (prev && list.some((t) => t.id === prev) ? prev : list[0]?.id ?? null));
    } catch {
      // Non-critical lookup.
    } finally {
      setLoadingTurns(false);
    }
  }, [projectId, sessionId]);

  useEffect(() => {
    void loadTurns();
  }, [loadTurns]);

  useEffect(() => {
    if (!sessionId) return undefined;
    return subscribe((event) => {
      if (event.kind === 'turn_diff_ready' && event.sessionId === sessionId) {
        void loadTurns();
      }
    });
  }, [loadTurns, sessionId, subscribe]);

  useEffect(() => {
    if (!projectId || !selectedTurnId) {
      setTurnDiffs({});
      return;
    }
    let cancelled = false;
    setLoadingDiff(true);
    void api.git
      .turnDiff(projectId, selectedTurnId)
      .then(async (res) => {
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as { diffs?: Record<string, string> };
        if (!cancelled) {
          const diffs = data.diffs ?? {};
          setTurnDiffs(diffs);
          // Auto-expand when a turn only touched 1-3 files for immediate review.
          const keys = Object.keys(diffs);
          setExpandedFiles(new Set(keys.length <= 3 ? keys : keys.slice(0, 1)));
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setLoadingDiff(false);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, selectedTurnId]);

  const activeTurn = useMemo(
    () => turns.find((item) => item.id === selectedTurnId) ?? null,
    [selectedTurnId, turns],
  );

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const visibleFiles = useMemo(() => {
    if (!activeTurn) return [];
    if (!normalizedQuery) return activeTurn.files;
    return activeTurn.files.filter((file) => {
      if (file.path.toLowerCase().includes(normalizedQuery)) return true;
      const diffText = turnDiffs[file.path] ?? '';
      return diffText.toLowerCase().includes(normalizedQuery);
    });
  }, [activeTurn, normalizedQuery, turnDiffs]);

  // Auto-expand matching files during search (like t3code's cross-file diff search).
  useEffect(() => {
    if (normalizedQuery && visibleFiles.length > 0) {
      setExpandedFiles(new Set(visibleFiles.map((file) => file.path)));
    }
  }, [normalizedQuery, visibleFiles]);

  if (!sessionId) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center p-6 text-center text-muted-foreground">
        <Sparkles className="mb-2 h-8 w-8 opacity-40" />
        <p className="text-sm font-medium text-foreground/80">请先打开一个会话</p>
        <p className="mt-1 text-xs">每轮 Agent 运行结束后，这里会自动记录该轮实际改动的文件与 Diff。</p>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex flex-wrap items-center gap-2 border-b border-border/60 bg-muted/20 px-3 py-2">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 rounded-lg border border-border bg-background px-2 py-1 text-xs">
          <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="跨文件搜索本轮改动内容或文件名…"
            className="min-w-0 flex-1 bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
          />
        </div>
        <button
          type="button"
          onClick={() => void loadTurns()}
          disabled={loadingTurns}
          title="刷新本轮记录"
          className="inline-flex items-center gap-1 rounded-lg border border-border bg-background px-2 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loadingTurns ? 'animate-spin' : ''}`} />
          <span>刷新</span>
        </button>
      </div>

      {turns.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center p-6 text-center text-muted-foreground">
          <History className="mb-2 h-8 w-8 opacity-40" />
          <p className="text-sm font-medium text-foreground/80">本会话暂无记录到的每轮改动</p>
          <p className="mt-1 max-w-xs text-xs">
            每轮对话开始与结束时会自动拍摄无侵入 Git 快照，仅显示该轮产生的改动（不受 pull/merge 干扰）。
          </p>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {/* Turn selector strip */}
          <div className="flex shrink-0 gap-1.5 overflow-x-auto border-b border-border/60 bg-muted/15 px-3 py-2">
            {turns.map((turn) => {
              const active = turn.id === selectedTurnId;
              return (
                <button
                  key={turn.id}
                  type="button"
                  onClick={() => setSelectedTurnId(turn.id)}
                  className={`flex shrink-0 items-center gap-2 rounded-lg border px-2.5 py-1 text-xs transition-colors ${
                    active
                      ? 'border-primary/50 bg-primary/10 text-primary'
                      : 'border-border bg-background text-muted-foreground hover:bg-muted hover:text-foreground'
                  }`}
                >
                  <span className="font-semibold">Turn #{turn.turnIndex}</span>
                  <span>{turn.files.length} 文件</span>
                  <span className="font-mono text-[11px]">
                    <span className="text-emerald-600 dark:text-emerald-400">+{turn.totalAdditions}</span>
                    {' '}
                    <span className="text-red-600 dark:text-red-400">-{turn.totalDeletions}</span>
                  </span>
                  <span className="text-[10px] opacity-70">
                    {new Date(turn.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                  </span>
                </button>
              );
            })}
          </div>

          {/* Changed files for active turn */}
          <div className="min-h-0 flex-1 overflow-y-auto">
            {loadingDiff ? (
              <div className="flex h-32 items-center justify-center text-muted-foreground">
                <RefreshCw className="h-5 w-5 animate-spin" />
              </div>
            ) : visibleFiles.length === 0 ? (
              <div className="p-6 text-center text-xs text-muted-foreground">没有匹配搜索条件的文件</div>
            ) : (
              visibleFiles.map((file) => {
                const expanded = expandedFiles.has(file.path);
                const diffText = turnDiffs[file.path];
                return (
                  <div key={file.path} className="border-b border-border last:border-0">
                    <div className="flex items-center gap-2 px-3 py-2 text-xs hover:bg-accent/50">
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedFiles((prev) => {
                            const next = new Set(prev);
                            if (next.has(file.path)) next.delete(file.path);
                            else next.add(file.path);
                            return next;
                          })
                        }
                        className="rounded p-0.5 hover:bg-accent"
                      >
                        <ChevronRight className={`h-3.5 w-3.5 transition-transform ${expanded ? 'rotate-90' : ''}`} />
                      </button>
                      <button
                        type="button"
                        onClick={() => onOpenFile?.(file.path)}
                        className="min-w-0 flex-1 truncate text-left font-mono text-xs text-foreground hover:text-primary hover:underline"
                      >
                        {file.path}
                      </button>
                      <span className="shrink-0 font-mono text-[11px]">
                        {file.binary ? (
                          <span className="text-muted-foreground">BIN</span>
                        ) : (
                          <>
                            <span className="text-emerald-600 dark:text-emerald-400">+{file.additions}</span>
                            {' '}
                            <span className="text-red-600 dark:text-red-400">-{file.deletions}</span>
                          </>
                        )}
                      </span>
                    </div>

                    {expanded && (
                      <div className="max-h-[32rem] overflow-y-auto border-t border-border/50 bg-muted/30">
                        <GitDiffViewer
                          diff={diffText ?? null}
                          isMobile={isMobile}
                          wrapText={wrapText}
                          filePath={file.path}
                          projectId={projectId}
                          initialSearchQuery={searchQuery}
                        />
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
}
