import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { FolderGit2, Layers, Loader2, Plus, Trash2, X } from 'lucide-react';

import { api } from '@/shared/api';
import type { Project } from '@/shared/types';

type TaskFolderRepoEntry = {
  projectId: string;
  sourcePath: string;
  repoSlug: string;
  worktreePath: string;
  branch: string;
};

type TaskFolderRecord = {
  id: string;
  name: string;
  folderPath: string;
  projectId: string | null;
  branch: string;
  repos: TaskFolderRepoEntry[];
  createdAt: string;
};

type TaskFoldersModalProps = {
  open: boolean;
  onClose: () => void;
  projects: Project[];
  onRefreshProjects: () => void;
  onSelectProject?: (project: Project) => void;
};

export default function TaskFoldersModal({
  open,
  onClose,
  projects,
  onRefreshProjects,
  onSelectProject,
}: TaskFoldersModalProps) {
  const [folders, setFolders] = useState<TaskFolderRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [name, setName] = useState('');
  const [branch, setBranch] = useState('');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);

  const loadFolders = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.worktrees.listTaskFolders();
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as { data?: { taskFolders?: TaskFolderRecord[] } };
      setFolders(Array.isArray(json.data?.taskFolders) ? json.data.taskFolders : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载多仓库任务目录失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open) {
      void loadFolders();
    }
  }, [loadFolders, open]);

  if (!open || typeof document === 'undefined') return null;

  const toggleProject = (projectId: string) => {
    setSelectedIds((prev) => {
      if (prev.includes(projectId)) return prev.filter((id) => id !== projectId);
      if (prev.length >= 6) return prev;
      return [...prev, projectId];
    });
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || selectedIds.length === 0) return;
    setCreating(true);
    setError(null);
    try {
      const res = await api.worktrees.createTaskFolder({
        name: name.trim(),
        branch: branch.trim() || undefined,
        projects: selectedIds.map((projectId) => ({ projectId })),
      });
      const json = (await res.json().catch(() => null)) as {
        data?: { taskFolder?: TaskFolderRecord; project?: Project };
        error?: { message?: string } | string;
      } | null;
      if (!res.ok) {
        const msg = typeof json?.error === 'string' ? json.error : json?.error?.message;
        throw new Error(msg || `HTTP ${res.status}`);
      }
      setName('');
      setBranch('');
      setSelectedIds([]);
      onRefreshProjects();
      await loadFolders();
      if (json?.data?.project && onSelectProject) {
        onSelectProject(json.data.project);
        onClose();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建多仓库任务目录失败');
    } finally {
      setCreating(false);
    }
  };

  const handleRemove = async (id: string) => {
    setRemovingId(id);
    setError(null);
    try {
      const res = await api.worktrees.deleteTaskFolder(id);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      onRefreshProjects();
      await loadFolders();
    } catch (err) {
      setError(err instanceof Error ? err.message : '移除任务目录失败');
    } finally {
      setRemovingId(null);
    }
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[85] flex items-center justify-center bg-black/50 p-4 backdrop-blur-[1px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="多仓库联合任务目录"
        className="flex max-h-[84vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-border bg-background shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <div className="flex items-center gap-2">
            <Layers className="h-4 w-4 text-primary" />
            <div>
              <h2 className="text-sm font-semibold text-foreground">多仓库联合任务目录（Task Folders）</h2>
              <p className="text-[11px] text-muted-foreground">
                为 1~6 个 Git 仓库分别创建隔离 Worktree 并汇总至统一目录，单会话即可跨仓联调与提交。
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
            aria-label="关闭"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto p-4 text-xs">
          {error && (
            <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive">
              {error}
            </div>
          )}

          <form onSubmit={(e) => void handleCreate(e)} className="space-y-3 rounded-xl border border-border bg-muted/20 p-3.5">
            <div className="font-semibold text-foreground">新建联合任务目录</div>
            <div className="grid gap-2.5 sm:grid-cols-2">
              <label className="block space-y-1">
                <span className="text-muted-foreground">任务名称</span>
                <input
                  type="text"
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="例如：billing-v2-migration"
                  className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-muted-foreground">统一分支名（留空默认 task/&lt;slug&gt;）</span>
                <input
                  type="text"
                  value={branch}
                  onChange={(e) => setBranch(e.target.value)}
                  placeholder="feat/billing-v2"
                  className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                />
              </label>
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-muted-foreground">
                <span>勾选需要纳入联合目录的 Git 仓库（已选 {selectedIds.length}/6）</span>
              </div>
              <div className="max-h-36 space-y-1 overflow-y-auto rounded-lg border border-border bg-background p-2">
                {projects.length === 0 ? (
                  <div className="py-3 text-center text-muted-foreground">暂无可用项目</div>
                ) : (
                  projects.map((p) => {
                    const checked = selectedIds.includes(p.projectId);
                    return (
                      <label
                        key={p.projectId}
                        className={`flex cursor-pointer items-center gap-2 rounded-md px-2 py-1 hover:bg-accent/50 ${
                          checked ? 'bg-primary/10 text-foreground' : 'text-muted-foreground'
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleProject(p.projectId)}
                          className="h-3.5 w-3.5 rounded accent-primary"
                        />
                        <span className="truncate font-medium text-foreground">
                          {String(p.displayName || p.name || p.projectId)}
                        </span>
                        <span className="ml-auto truncate max-w-[220px] font-mono text-[10px] opacity-70">
                          {String(p.path || p.fullPath || '')}
                        </span>
                      </label>
                    );
                  })
                )}
              </div>
            </div>

            <div className="flex justify-end">
              <button
                type="submit"
                disabled={creating || !name.trim() || selectedIds.length === 0}
                className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
              >
                {creating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
                创建并打开联合目录
              </button>
            </div>
          </form>

          <div className="space-y-2">
            <div className="font-semibold text-foreground">已创建的联合任务目录 ({folders.length})</div>
            {loading ? (
              <div className="flex items-center justify-center gap-2 py-6 text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" />
                <span>加载中…</span>
              </div>
            ) : folders.length === 0 ? (
              <div className="rounded-lg border border-dashed border-border p-4 text-center text-muted-foreground">
                还没有联合任务目录。
              </div>
            ) : (
              folders.map((folder) => {
                const matchedProject = folder.projectId
                  ? projects.find((p) => p.projectId === folder.projectId)
                  : null;
                return (
                  <div key={folder.id} className="space-y-2 rounded-lg border border-border bg-card p-3">
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="font-semibold text-foreground">{folder.name}</span>
                          <span className="rounded bg-primary/10 px-1.5 py-0.5 font-mono text-[10px] text-primary">
                            {folder.branch}
                          </span>
                        </div>
                        <div className="truncate font-mono text-[10px] text-muted-foreground">
                          {folder.folderPath}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        {matchedProject && onSelectProject && (
                          <button
                            type="button"
                            onClick={() => {
                              onSelectProject(matchedProject);
                              onClose();
                            }}
                            className="rounded-md border border-primary/40 bg-primary/10 px-2.5 py-1 text-[11px] font-medium text-primary hover:bg-primary/20"
                          >
                            打开工作区
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={removingId === folder.id}
                          onClick={() => void handleRemove(folder.id)}
                          className="rounded-md border border-border p-1 text-muted-foreground hover:bg-destructive/10 hover:text-destructive disabled:opacity-40"
                          title="清理并移除任务目录及 Worktree"
                        >
                          {removingId === folder.id ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Trash2 className="h-3.5 w-3.5" />
                          )}
                        </button>
                      </div>
                    </div>

                    <div className="flex flex-wrap gap-1.5">
                      {folder.repos.map((repo) => (
                        <span
                          key={repo.worktreePath}
                          className="inline-flex items-center gap-1 rounded border border-border/70 bg-muted/40 px-2 py-0.5 font-mono text-[10px] text-foreground"
                        >
                          <FolderGit2 className="h-3 w-3 text-primary" />
                          <span>{repo.repoSlug}/</span>
                        </span>
                      ))}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
