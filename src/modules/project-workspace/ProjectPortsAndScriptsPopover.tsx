import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Check,
  ExternalLink,
  FolderGit2,
  Loader2,
  Play,
  Radio,
  RefreshCw,
  Square,
  Terminal,
  Wrench,
} from 'lucide-react';

import { api } from '@/shared/api';
import type { Project } from '@/shared/types';

type LocalPortItem = {
  port: number;
  pid: number;
  address: string;
  url: string;
  command: string;
  cwd: string | null;
  projectMatch: boolean;
};

type ProjectScriptItem = {
  name: string;
  command: string;
  description?: string;
  previewUrl?: string;
};

type ProjectConfigData = {
  sourceFile: string;
  previewUrl: string | null;
  autoOpenPreview: boolean;
  stopOnSettle: boolean;
  runOnSettle: string[];
  scripts: ProjectScriptItem[];
};

type ScriptRunItem = {
  id: string;
  name: string;
  command: string;
  status: 'running' | 'completed' | 'failed';
  exitCode: number | null;
  output: string;
  startedAt: string;
};

type ProjectPortsAndScriptsPopoverProps = {
  project: Project;
  onProjectPromoted?: () => void;
};

/**
 * Toolbar widget displaying detected local dev-server ports (Port Scanner),
 * `.mintcli.json` / `t3.json` lifecycle scripts, and a one-click Promote action
 * when inside a Scratch workspace.
 */
export default function ProjectPortsAndScriptsPopover({
  project,
  onProjectPromoted,
}: ProjectPortsAndScriptsPopoverProps) {
  const [open, setOpen] = useState(false);
  const [ports, setPorts] = useState<LocalPortItem[]>([]);
  const [config, setConfig] = useState<ProjectConfigData | null>(null);
  const [runs, setRuns] = useState<ScriptRunItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [runningScript, setRunningScript] = useState<string | null>(null);
  const [settling, setSettling] = useState(false);
  const [promoting, setPromoting] = useState(false);
  const [promoted, setPromoted] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [popoverPos, setPopoverPos] = useState<{ top: number; left: number; maxHeight: number } | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  const projectPath = project.fullPath || project.path || '';
  const isScratch = projectPath.includes('/scratch/') || projectPath.includes('\\scratch\\');

  const refresh = useCallback(async () => {
    if (!projectPath) return;
    setLoading(true);
    try {
      const [portsRes, cfgRes] = await Promise.all([
        api.projectConfig.listPorts(projectPath).catch(() => null),
        api.projectConfig.getConfig(projectPath).catch(() => null),
      ]);
      if (portsRes?.ok) {
        const json = (await portsRes.json()) as { data?: { ports?: LocalPortItem[] } };
        setPorts(Array.isArray(json.data?.ports) ? json.data.ports : []);
      }
      if (cfgRes?.ok) {
        const json = (await cfgRes.json()) as {
          data?: { config?: ProjectConfigData | null; runs?: ScriptRunItem[] };
        };
        setConfig(json.data?.config ?? null);
        setRuns(Array.isArray(json.data?.runs) ? json.data.runs : []);
      }
    } finally {
      setLoading(false);
    }
  }, [projectPath]);

  useEffect(() => {
    if (!open) return;
    void refresh();
  }, [open, refresh]);

  const computePopoverPosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return null;
    const rect = trigger.getBoundingClientRect();
    const width = Math.min(384, Math.max(260, window.innerWidth - 16));
    const left = Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8));
    const top = Math.min(rect.bottom + 8, window.innerHeight - 160);
    const maxHeight = Math.max(180, window.innerHeight - top - 12);
    return { top, left, maxHeight };
  }, []);

  const toggleOpen = useCallback(() => {
    setOpen((prev) => {
      const next = !prev;
      setPopoverPos(next ? computePopoverPosition() : null);
      return next;
    });
  }, [computePopoverPosition]);

  useEffect(() => {
    if (!open) return;
    const updatePopoverPosition = () => {
      setPopoverPos(computePopoverPosition());
    };
    const handleOutside = (event: MouseEvent) => {
      const target = event.target as Node;
      if (containerRef.current?.contains(target) || popoverRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
      setPopoverPos(null);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
        setPopoverPos(null);
      }
    };
    window.addEventListener('resize', updatePopoverPosition);
    window.addEventListener('scroll', updatePopoverPosition, true);
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('resize', updatePopoverPosition);
      window.removeEventListener('scroll', updatePopoverPosition, true);
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open, computePopoverPosition]);

  const matchedPortsCount = ports.filter((item) => item.projectMatch).length;

  const handleStopPort = async (pid: number) => {
    setNotice(null);
    const res = await api.projectConfig.stopPort(pid, projectPath);
    if (res.ok) {
      setPorts((prev) => prev.filter((item) => item.pid !== pid));
      setNotice(`已停止进程 PID ${pid}`);
    } else {
      setNotice(`无法停止 PID ${pid}`);
    }
  };

  const handleRunScript = async (scriptName: string, runAsync = false) => {
    setRunningScript(scriptName);
    setNotice(null);
    try {
      const res = await api.projectConfig.runScript({ projectPath, scriptName, async: runAsync });
      const json = (await res.json().catch(() => null)) as {
        data?: { previewUrl?: string | null; autoOpenPreview?: boolean };
        error?: { message?: string };
      } | null;
      if (!res.ok) {
        setNotice(json?.error?.message || `脚本 ${scriptName} 执行失败`);
      } else {
        setNotice(`脚本 ${scriptName} ${runAsync ? '已在后台启动' : '已执行完成'}`);
        if (json?.data?.autoOpenPreview && json.data.previewUrl) {
          window.open(json.data.previewUrl, '_blank', 'noopener,noreferrer');
        }
        await refresh();
      }
    } finally {
      setRunningScript(null);
    }
  };

  const handleSettle = async () => {
    setSettling(true);
    setNotice(null);
    try {
      const res = await api.projectConfig.settle(projectPath);
      const json = (await res.json().catch(() => null)) as {
        data?: { stoppedPids?: number[]; runs?: ScriptRunItem[] };
      } | null;
      if (res.ok) {
        const stopped = json?.data?.stoppedPids?.length ?? 0;
        setNotice(`收尾完成（停止 ${stopped} 个服务，执行 ${json?.data?.runs?.length ?? 0} 条脚本）`);
        await refresh();
      }
    } finally {
      setSettling(false);
    }
  };

  const handlePromoteScratch = async () => {
    if (promoting || promoted) return;
    setPromoting(true);
    setNotice(null);
    try {
      const nextName = project.displayName.replace(/^Scratch:\s*/i, '').trim() || 'project';
      const res = await api.scratch.promote({
        projectId: project.projectId,
        projectPath,
        displayName: nextName,
      });
      if (res.ok) {
        setPromoted(true);
        setNotice('已初始化 Git 仓库并转为正式项目');
        onProjectPromoted?.();
      }
    } finally {
      setPromoting(false);
    }
  };

  return (
    <div ref={containerRef} className="relative flex items-center gap-1">
      {isScratch && !promoted && (
        <button
          type="button"
          onClick={() => void handlePromoteScratch()}
          disabled={promoting}
          title="初始化 Git 并将此临时 Scratch 对话转为正式项目"
          className="inline-flex h-7 items-center gap-1 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2 text-[11px] font-medium text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300"
        >
          {promoting ? <Loader2 className="h-3 w-3 animate-spin" /> : <FolderGit2 className="h-3 w-3" />}
          <span className="hidden lg:inline">转为项目 (git init)</span>
        </button>
      )}
      {promoted && (
        <span className="inline-flex h-7 items-center gap-1 rounded-md bg-emerald-500/10 px-2 text-[11px] text-emerald-600 dark:text-emerald-400">
          <Check className="h-3 w-3" />
          已转项目
        </span>
      )}

      <button
        ref={triggerRef}
        type="button"
        onClick={toggleOpen}
        title="本地运行端口扫描与项目脚本 (.mintcli.json / t3.json)"
        aria-label="端口与项目脚本"
        aria-expanded={open}
        className={`relative flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-md border px-2 text-xs transition-colors ${
          open
            ? 'border-primary/40 bg-primary/10 text-primary'
            : 'border-border/60 bg-background/80 text-muted-foreground hover:bg-accent hover:text-foreground'
        }`}
      >
        <Radio className={`h-3.5 w-3.5 ${matchedPortsCount > 0 ? 'text-emerald-500' : ''}`} />
        <span className="workspace-header-label hidden xl:inline text-[11px]">端口/脚本</span>
        {matchedPortsCount > 0 && (
          <span className="rounded-full bg-emerald-500 px-1.5 text-[10px] font-semibold text-white">
            {matchedPortsCount}
          </span>
        )}
      </button>

      {open && popoverPos && (typeof document !== 'undefined' ? createPortal(
        <div
          ref={popoverRef}
          style={{ top: popoverPos.top, left: popoverPos.left, maxHeight: popoverPos.maxHeight }}
          className="fixed z-[70] w-96 max-w-[calc(100vw-1rem)] space-y-3 overflow-y-auto overscroll-contain rounded-xl border border-border bg-popover p-3 text-xs shadow-xl"
        >
          <div className="flex items-center justify-between border-b border-border pb-2">
            <div className="flex items-center gap-1.5 font-semibold text-foreground">
              <Terminal className="h-3.5 w-3.5 text-primary" />
              本地端口与项目配置
            </div>
            <button
              type="button"
              onClick={() => void refresh()}
              disabled={loading}
              className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
              title="重新扫描"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
          </div>

          {notice && (
            <div className="rounded-lg bg-primary/10 px-2.5 py-1.5 text-[11px] text-primary">
              {notice}
            </div>
          )}

          {/* Local Listening Ports */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-[11px] font-medium text-muted-foreground">
              <span>检测到的本地服务 ({ports.length})</span>
              {config?.previewUrl && (
                <a
                  href={config.previewUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-primary hover:underline"
                >
                  默认预览 <ExternalLink className="h-2.5 w-2.5" />
                </a>
              )}
            </div>
            {ports.length === 0 ? (
              <p className="rounded-lg border border-dashed border-border p-2 text-[11px] text-muted-foreground">
                未检测到用户态本地监听服务端口。
              </p>
            ) : (
              <div className="max-h-40 space-y-1 overflow-y-auto">
                {ports.map((item) => (
                  <div
                    key={`${item.pid}:${item.port}`}
                    className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-background/80 px-2 py-1.5"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="font-mono font-semibold text-foreground">:{item.port}</span>
                        {item.projectMatch && (
                          <span className="rounded bg-emerald-500/15 px-1 py-0.5 text-[9px] font-semibold text-emerald-700 dark:text-emerald-300">
                            本项目
                          </span>
                        )}
                        <span className="text-[10px] text-muted-foreground">PID {item.pid}</span>
                      </div>
                      <div className="truncate font-mono text-[10px] text-muted-foreground" title={item.command}>
                        {item.command}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <a
                        href={item.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="rounded border border-border px-1.5 py-0.5 text-[10px] hover:bg-accent"
                      >
                        打开
                      </a>
                      <button
                        type="button"
                        onClick={() => void handleStopPort(item.pid)}
                        className="rounded border border-destructive/30 p-1 text-destructive hover:bg-destructive/10"
                        title="停止服务"
                      >
                        <Square className="h-2.5 w-2.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* .mintcli.json / t3.json Scripts */}
          <div className="space-y-1.5 border-t border-border pt-2">
            <div className="flex items-center justify-between text-[11px] font-medium text-muted-foreground">
              <span className="flex items-center gap-1">
                <Wrench className="h-3 w-3" />
                {config ? `项目配置 (${config.sourceFile})` : '项目配置 (.mintcli.json / t3.json)'}
              </span>
              {config && (config.stopOnSettle || config.runOnSettle.length > 0) && (
                <button
                  type="button"
                  onClick={() => void handleSettle()}
                  disabled={settling}
                  className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-foreground hover:bg-accent"
                >
                  {settling ? '收尾中...' : '执行收尾 (Settle)'}
                </button>
              )}
            </div>
            {!config ? (
              <p className="rounded-lg border border-dashed border-border p-2 text-[11px] text-muted-foreground">
                仓库根目录可放置 <code>.mintcli.json</code> 或 <code>t3.json</code> 定义 worktree 初始化脚本、previewUrl 与快捷命令。
              </p>
            ) : config.scripts.length === 0 ? (
              <p className="text-[11px] text-muted-foreground">已加载 {config.sourceFile}（暂无自定义 scripts）。</p>
            ) : (
              <div className="space-y-1">
                {config.scripts.map((script) => (
                  <div
                    key={script.name}
                    className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-background/80 px-2 py-1.5"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="font-medium text-foreground">{script.name}</div>
                      <div className="truncate font-mono text-[10px] text-muted-foreground">{script.command}</div>
                    </div>
                    <button
                      type="button"
                      disabled={runningScript === script.name}
                      onClick={() => void handleRunScript(script.name, false)}
                      className="inline-flex shrink-0 items-center gap-1 rounded bg-primary/10 px-2 py-1 text-[10px] font-medium text-primary hover:bg-primary/20 disabled:opacity-40"
                    >
                      {runningScript === script.name ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Play className="h-3 w-3" />
                      )}
                      运行
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {runs.length > 0 && (
            <details className="border-t border-border pt-2">
              <summary className="cursor-pointer text-[11px] text-muted-foreground hover:text-foreground">
                最近脚本日志 ({runs.length})
              </summary>
              <div className="mt-1.5 max-h-36 space-y-1.5 overflow-y-auto">
                {runs.slice(0, 5).map((run) => (
                  <div key={run.id} className="rounded border border-border/60 bg-muted/40 p-1.5">
                    <div className="flex items-center justify-between text-[10px]">
                      <span className="font-medium">{run.name}</span>
                      <span className={run.status === 'failed' ? 'text-destructive' : 'text-emerald-600'}>
                        {run.status} {run.exitCode !== null ? `(exit ${run.exitCode})` : ''}
                      </span>
                    </div>
                    {run.output && (
                      <pre className="mt-1 max-h-20 overflow-auto whitespace-pre-wrap font-mono text-[10px] text-muted-foreground">
                        {run.output.slice(-600)}
                      </pre>
                    )}
                  </div>
                ))}
              </div>
            </details>
          )}
        </div>,
        document.body,
      ) : null)}
    </div>
  );
}
