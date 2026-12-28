import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ChevronRight, EyeOff, FolderTree, History, RefreshCw, RotateCcw, Search, ShieldCheck, Sparkles } from 'lucide-react';

import { api } from '@/shared/api';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import GitDiffViewer from '@/modules/git-panel/GitDiffViewer';
import DiffFileTree from '@/modules/git-panel/DiffFileTree';
import { isTestFilePath } from '@/modules/git-panel/utils/isTestFile';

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
  // Refreshes from the socket can overlap manual reloads. Only apply the latest list.
  const listRequest = useRef(0);
  // A later click or a different turn invalidates a pending rollback preview.
  const previewRequest = useRef(0);
  const [turns, setTurns] = useState<TurnCheckpointSummary[]>([]);
  const [selectedTurnId, setSelectedTurnId] = useState<string | null>(null);
  const [turnDiffs, setTurnDiffs] = useState<Record<string, string>>({});
  const [expandedFiles, setExpandedFiles] = useState<Set<string>>(new Set());
  const [searchQuery, setSearchQuery] = useState('');
  const [hideTests, setHideTests] = useState(false);
  const [showFileTree, setShowFileTree] = useState(false);
  const [loadingTurns, setLoadingTurns] = useState(false);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [rollbackSafety, setRollbackSafety] = useState<{
    safe: boolean;
    level: 'isolated' | 'caution' | 'blocked';
    isLinkedWorktree: boolean;
    reasons: string[];
  } | null>(null);
  const [rollingBack, setRollingBack] = useState(false);
  const [rollbackNotice, setRollbackNotice] = useState<string | null>(null);
  const [rollbackConfirm, setRollbackConfirm] = useState<{ turnId: string; files?: string[] } | null>(null);

  const loadTurns = useCallback(async () => {
    if (!projectId || !sessionId) {
      setTurns([]);
      setSelectedTurnId(null);
      return;
    }
    const request = ++listRequest.current;
    setLoadingTurns(true);
    try {
      const res = await api.git.turnDiffs(projectId, sessionId);
      if (!res.ok) return;
      const data = (await res.json()) as { turns?: TurnCheckpointSummary[] };
      if (request !== listRequest.current) return;
      const list = Array.isArray(data.turns) ? data.turns : [];
      setTurns(list);
      setSelectedTurnId((prev) => (prev && list.some((t) => t.id === prev) ? prev : list[0]?.id ?? null));
    } catch {
      // Non-critical lookup.
    } finally {
      if (request === listRequest.current) setLoadingTurns(false);
    }
  }, [projectId, sessionId]);

  useEffect(() => {
    void loadTurns();
    return () => { listRequest.current++; };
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
    previewRequest.current++;
    setRollbackConfirm(null);
    setRollbackSafety(null);
    setTurnDiffs({});
    if (!projectId || !selectedTurnId) {
      setLoadingDiff(false);
      return;
    }
    const controller = new AbortController();
    let cancelled = false;
    setLoadingDiff(true);
    void api.git
      .turnDiff(projectId, selectedTurnId, undefined, { signal: controller.signal })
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
      controller.abort();
    };
  }, [projectId, selectedTurnId]);

  const activeTurn = useMemo(
    () => turns.find((item) => item.id === selectedTurnId) ?? null,
    [selectedTurnId, turns],
  );

  const summary = useMemo(() => {
    const paths = new Set<string>();
    let added = 0;
    let removed = 0;
    for (const turn of turns) {
      for (const file of turn.files) paths.add(file.path);
      added += turn.totalAdditions;
      removed += turn.totalDeletions;
    }
    return { files: paths.size, added, removed };
  }, [turns]);

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const hiddenTestCount = useMemo(
    () => (activeTurn ? activeTurn.files.filter((f) => isTestFilePath(f.path)).length : 0),
    [activeTurn],
  );
  const visibleFiles = useMemo(() => {
    if (!activeTurn) return [];
    const base = hideTests ? activeTurn.files.filter((f) => !isTestFilePath(f.path)) : activeTurn.files;
    if (!normalizedQuery) return base;
    return base.filter((file) => {
      if (file.path.toLowerCase().includes(normalizedQuery)) return true;
      const diffText = turnDiffs[file.path] ?? '';
      return diffText.toLowerCase().includes(normalizedQuery);
    });
  }, [activeTurn, hideTests, normalizedQuery, turnDiffs]);

  const requestRollback = useCallback(async (files?: string[]) => {
    if (!projectId || !selectedTurnId) return;
    const request = ++previewRequest.current;
    setRollbackConfirm(null);
    setRollbackSafety(null);
    setRollbackNotice(null);
    try {
      const res = await api.git.turnRollbackSafety(projectId, selectedTurnId);
      if (res.ok) {
        const json = (await res.json()) as {
          safety?: { safe: boolean; level: 'isolated' | 'caution' | 'blocked'; isLinkedWorktree: boolean; reasons: string[] };
        };
        if (request !== previewRequest.current || !json.safety) throw new Error('Unavailable');
        setRollbackSafety(json.safety);
        setRollbackConfirm({ turnId: selectedTurnId, files });
        return;
      }
    } catch {
      // A stale or missing safety result must never authorize a different snapshot.
    }
    if (request === previewRequest.current) setRollbackNotice('未能确认回滚范围，请重试。');
  }, [projectId, selectedTurnId]);

  const executeRollback = useCallback(async (force = false) => {
    if (!projectId || !selectedTurnId || rollbackConfirm?.turnId !== selectedTurnId || rollingBack) return;
    setRollingBack(true);
    try {
      const res = await api.git.turnRollback(projectId, selectedTurnId, {
        files: rollbackConfirm.files,
        force,
      });
      const json = (await res.json()) as {
        error?: string;
        restoredFiles?: string[];
        removedFiles?: string[];
      };
      if (!res.ok) {
        setRollbackNotice(`回滚未执行：${json.error || `HTTP ${res.status}`}`);
        return;
      }
      const count = (json.restoredFiles?.length ?? 0) + (json.removedFiles?.length ?? 0);
      setRollbackConfirm(null);
      setRollbackNotice(`已安全回滚 ${count} 个文件，并自动备份回滚前快照。`);
      void loadTurns();
    } finally {
      setRollingBack(false);
    }
  }, [loadTurns, projectId, rollbackConfirm, rollingBack, selectedTurnId]);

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
          onClick={() => setShowFileTree((prev) => !prev)}
          title="切换目录树视图"
          aria-pressed={showFileTree}
          className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-xs transition-colors ${
            showFileTree
              ? 'border-primary/40 bg-primary/10 text-primary'
              : 'border-border bg-background text-muted-foreground hover:bg-muted hover:text-foreground'
          }`}
        >
          <FolderTree className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">文件树</span>
        </button>
        {hiddenTestCount > 0 && (
          <button
            type="button"
            onClick={() => setHideTests((prev) => !prev)}
            aria-pressed={hideTests}
            title="隐藏测试与快照文件"
            className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-xs transition-colors ${
              hideTests
                ? 'border-primary/40 bg-primary/10 text-primary'
                : 'border-border bg-background text-muted-foreground hover:bg-muted hover:text-foreground'
            }`}
          >
            <EyeOff className="h-3.5 w-3.5" />
            <span>{hideTests ? `已隐藏 ${hiddenTestCount} 测试` : '隐藏测试'}</span>
          </button>
        )}
        {activeTurn && (
          <button
            type="button"
            onClick={() => void requestRollback()}
            title="安全回滚此轮改动到执行前状态（会自动拍摄备份快照）"
            className="inline-flex items-center gap-1 rounded-lg border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-xs font-medium text-amber-700 hover:bg-amber-500/20 dark:text-amber-300"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            <span>安全回滚本轮</span>
          </button>
        )}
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

      {rollbackNotice && (
        <div className="border-b border-primary/25 bg-primary/5 px-3 py-1.5 text-xs text-foreground">
          {rollbackNotice}
        </div>
      )}

      {rollbackConfirm && activeTurn && rollbackConfirm.turnId === activeTurn.id && (
        <div className="space-y-2 border-b border-amber-500/35 bg-amber-500/10 px-3 py-2.5 text-xs">
          <div className="flex items-center gap-1.5 font-semibold text-foreground">
            {rollbackSafety?.safe ? (
              <ShieldCheck className="h-4 w-4 text-emerald-500" />
            ) : (
              <AlertTriangle className="h-4 w-4 text-amber-500" />
            )}
            <span>
              确认回滚 Turn #{activeTurn.turnIndex}
              {rollbackConfirm.files?.length ? `（仅 ${rollbackConfirm.files[0]}）` : `（全部 ${activeTurn.files.length} 个文件）`}
            </span>
          </div>
          {rollbackSafety?.reasons?.length ? (
            <ul className="list-disc space-y-0.5 pl-5 text-[11px] text-amber-800 dark:text-amber-200">
              {rollbackSafety.reasons.map((r, i) => <li key={i}>{r}</li>)}
            </ul>
          ) : (
            <p className="text-[11px] text-muted-foreground">独立 Worktree 安全隔离，回滚前会自动保留备份快照，随时可撤销。</p>
          )}
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setRollbackConfirm(null)}
              className="rounded-md border border-border bg-background px-2.5 py-1 text-[11px] hover:bg-muted"
            >
              取消
            </button>
            <button
              type="button"
              disabled={rollingBack}
              onClick={() => void executeRollback(rollbackSafety?.level === 'blocked')}
              className="rounded-md bg-amber-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-amber-700 disabled:opacity-50"
            >
              {rollingBack ? '回滚中…' : rollbackSafety?.level === 'blocked' ? '仍要强制回滚' : '确认回滚'}
            </button>
          </div>
        </div>
      )}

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
          <div className="flex flex-wrap items-center gap-x-3 border-b border-border/60 px-3 py-1.5 text-xs text-muted-foreground">
            <span>已记录 {turns.length} 轮 · {summary.files} 个文件</span>
            <span title="每轮行数相加，重复修改也会计入">
              逐轮累计 <span className="font-mono text-emerald-600 dark:text-emerald-400">+{summary.added}</span>
              {' '}<span className="font-mono text-red-600 dark:text-red-400">-{summary.removed}</span>
            </span>
          </div>
          {/* Turn selector strip */}
          <div className="flex shrink-0 gap-1.5 overflow-x-auto border-b border-border/60 bg-muted/15 px-3 py-2">
            {turns.map((turn) => {
              const active = turn.id === selectedTurnId;
              return (
                <button
                  key={turn.id}
                  type="button"
                  aria-pressed={active}
                  disabled={rollingBack}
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

          {/* Optional collapsible file tree */}
          {showFileTree && visibleFiles.length > 0 && (
            <DiffFileTree
              entries={visibleFiles.map((f) => ({ path: f.path, additions: f.additions, deletions: f.deletions }))}
              expandedFilePaths={expandedFiles}
              onSelectFile={(filePath) => {
                setExpandedFiles((prev) => new Set([...prev, filePath]));
              }}
            />
          )}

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
                      <button
                        type="button"
                        onClick={() => void requestRollback([file.path])}
                        title="仅回滚此文件到本轮之前"
                        className="shrink-0 rounded p-1 text-muted-foreground hover:bg-amber-500/15 hover:text-amber-600 dark:hover:text-amber-400"
                      >
                        <RotateCcw className="h-3 w-3" />
                      </button>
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
