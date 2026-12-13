import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Activity, AlertTriangle, Cpu, HardDrive, Loader2, MemoryStick, RefreshCw, Skull, X } from 'lucide-react';

import { useHostResources } from '@/shared/hooks/useHostResources';
import type { Project } from '@/shared/types';

type HostResourcesPopoverProps = {
  project?: Project | null;
};

function barTone(percent: number): string {
  if (percent >= 90) return 'bg-red-500';
  if (percent >= 78) return 'bg-amber-500';
  return 'bg-emerald-500';
}

export default function HostResourcesPopover({ project }: HostResourcesPopoverProps) {
  const { snapshot, loading, refresh, killProcess } = useHostResources(true);
  const [open, setOpen] = useState(false);
  const [killingPid, setKillingPid] = useState<number | null>(null);
  const [actionMsg, setActionMsg] = useState<string | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ top: 52, right: 16 });

  useEffect(() => {
    const onOpenEvent = () => setOpen(true);
    window.addEventListener('mintcli:open-host-resources', onOpenEvent);
    return () => window.removeEventListener('mintcli:open-host-resources', onOpenEvent);
  }, []);

  useEffect(() => {
    if (!open) return undefined;
    const updatePosition = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      if (!rect) return;
      setPos({
        top: Math.min(window.innerHeight - 120, Math.round(rect.bottom + 6)),
        right: Math.max(12, Math.round(window.innerWidth - rect.right)),
      });
    };
    updatePosition();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        panelRef.current && !panelRef.current.contains(target)
        && triggerRef.current && !triggerRef.current.contains(target)
      ) {
        setOpen(false);
      }
    };
    window.addEventListener('resize', updatePosition);
    window.addEventListener('keydown', onKeyDown);
    document.addEventListener('mousedown', onMouseDown);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('mousedown', onMouseDown);
    };
  }, [open]);

  const handleKill = async (pid: number) => {
    setKillingPid(pid);
    setActionMsg(null);
    const res = await killProcess(pid);
    setKillingPid(null);
    setActionMsg(res.ok ? `已向 PID ${pid} 发送 SIGTERM` : (res.error || '终止失败'));
  };

  const pressureTone = snapshot?.pressure === 'critical'
    ? 'border-red-500/50 bg-red-500/15 text-red-600 dark:text-red-400'
    : snapshot?.pressure === 'elevated'
      ? 'border-amber-500/50 bg-amber-500/15 text-amber-700 dark:text-amber-300'
      : 'border-border bg-background/90 text-muted-foreground hover:bg-accent hover:text-foreground';

  const projectPath = project?.path || project?.fullPath || null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        title="宿主机资源监控 & 进程归因（CPU / 内存 / 磁盘）"
        aria-label="宿主机资源监控"
        className={`hidden h-8 shrink-0 items-center gap-1.5 rounded-lg border px-2 text-[11px] font-medium transition-colors lg:inline-flex ${pressureTone}`}
      >
        {snapshot?.pressure && snapshot.pressure !== 'normal' ? (
          <AlertTriangle className="h-3.5 w-3.5" />
        ) : (
          <Activity className="h-3.5 w-3.5" />
        )}
        {snapshot ? (
          <span className="font-mono tabular-nums">
            {snapshot.cpu.usagePercent}% · {Math.round(snapshot.memory.usedPercent)}%
          </span>
        ) : (
          <span>负载</span>
        )}
      </button>

      {open && typeof document !== 'undefined' && createPortal(
        <div
          ref={panelRef}
          style={{ top: pos.top, right: pos.right }}
          className="fixed z-[75] w-[380px] max-w-[calc(100vw-24px)] rounded-xl border border-border bg-popover p-3.5 text-xs shadow-2xl"
        >
          <div className="mb-3 flex items-center justify-between gap-2">
            <div>
              <div className="flex items-center gap-1.5 font-semibold text-foreground">
                <Activity className="h-3.5 w-3.5 text-primary" />
                <span>宿主机资源监控</span>
              </div>
              {snapshot && (
                <div className="text-[10px] text-muted-foreground">
                  {snapshot.hostname} · {snapshot.platform} · {snapshot.cpu.cores} cores
                </div>
              )}
            </div>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => void refresh()}
                className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
                title="立即刷新"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              </button>
              <button
                type="button"
                onClick={() => setOpen(false)}
                className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
                aria-label="关闭"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          {!snapshot ? (
            <div className="flex items-center justify-center gap-2 py-8 text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>读取资源指标中…</span>
            </div>
          ) : (
            <div className="space-y-3">
              {snapshot.warnings.length > 0 && (
                <div className="space-y-1 rounded-lg border border-amber-500/40 bg-amber-500/10 p-2 text-[11px] text-amber-800 dark:text-amber-200">
                  {snapshot.warnings.map((w, i) => (
                    <div key={i} className="flex items-start gap-1.5">
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      <span>{w}</span>
                    </div>
                  ))}
                </div>
              )}

              <div className="grid grid-cols-3 gap-2">
                <div className="rounded-lg border border-border/70 bg-muted/20 p-2">
                  <div className="flex items-center gap-1 text-[10px] text-muted-foreground">
                    <Cpu className="h-3 w-3" />
                    <span>CPU</span>
                  </div>
                  <div className="mt-1 font-mono text-sm font-semibold text-foreground">
                    {snapshot.cpu.usagePercent}%
                  </div>
                  <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-muted">
                    <div
                      className={`h-full ${barTone(snapshot.cpu.usagePercent)}`}
                      style={{ width: `${Math.min(100, snapshot.cpu.usagePercent)}%` }}
                    />
                  </div>
                  <div className="mt-1 font-mono text-[10px] text-muted-foreground">
                    load {snapshot.cpu.load1m.toFixed(1)}
                  </div>
                </div>

                <div className="rounded-lg border border-border/70 bg-muted/20 p-2">
                  <div className="flex items-center gap-1 text-[10px] text-muted-foreground">
                    <MemoryStick className="h-3 w-3" />
                    <span>内存</span>
                  </div>
                  <div className="mt-1 font-mono text-sm font-semibold text-foreground">
                    {Math.round(snapshot.memory.usedPercent)}%
                  </div>
                  <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-muted">
                    <div
                      className={`h-full ${barTone(snapshot.memory.usedPercent)}`}
                      style={{ width: `${Math.min(100, snapshot.memory.usedPercent)}%` }}
                    />
                  </div>
                  <div className="mt-1 font-mono text-[10px] text-muted-foreground">
                    {(snapshot.memory.usedMb / 1024).toFixed(1)}/{(snapshot.memory.totalMb / 1024).toFixed(1)}G
                  </div>
                </div>

                <div className="rounded-lg border border-border/70 bg-muted/20 p-2">
                  <div className="flex items-center gap-1 text-[10px] text-muted-foreground">
                    <HardDrive className="h-3 w-3" />
                    <span>磁盘</span>
                  </div>
                  <div className="mt-1 font-mono text-sm font-semibold text-foreground">
                    {snapshot.disk ? `${Math.round(snapshot.disk.usedPercent)}%` : 'N/A'}
                  </div>
                  <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-muted">
                    <div
                      className={`h-full ${barTone(snapshot.disk?.usedPercent ?? 0)}`}
                      style={{ width: `${Math.min(100, snapshot.disk?.usedPercent ?? 0)}%` }}
                    />
                  </div>
                  <div className="mt-1 font-mono text-[10px] text-muted-foreground">
                    {snapshot.disk ? `余 ${snapshot.disk.freeGb}G` : '—'}
                  </div>
                </div>
              </div>

              {actionMsg && (
                <div className="rounded border border-border bg-muted/40 px-2 py-1 text-[11px] text-foreground">
                  {actionMsg}
                </div>
              )}

              <div>
                <div className="mb-1.5 flex items-center justify-between text-[11px] font-medium text-muted-foreground">
                  <span>内存占用最高进程（含项目归因）</span>
                  <span>{snapshot.topProcesses.length} 项</span>
                </div>
                <div className="max-h-52 space-y-1 overflow-y-auto pr-0.5">
                  {snapshot.topProcesses.slice(0, 10).map((proc) => {
                    const isCurrentProject = Boolean(
                      projectPath && proc.projectPath && proc.projectPath === projectPath,
                    );
                    return (
                      <div
                        key={proc.pid}
                        className={`flex items-center justify-between gap-2 rounded-md border px-2 py-1.5 ${
                          isCurrentProject
                            ? 'border-primary/40 bg-primary/5'
                            : 'border-border/60 bg-background'
                        }`}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate font-mono font-medium text-foreground">{proc.name}</span>
                            <span className="font-mono text-[10px] text-muted-foreground">#{proc.pid}</span>
                            {proc.projectName && (
                              <span className="truncate rounded bg-muted px-1 py-0.5 text-[10px] text-foreground">
                                {proc.projectName}
                              </span>
                            )}
                          </div>
                          <div className="truncate font-mono text-[10px] text-muted-foreground" title={proc.command}>
                            {proc.command}
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <span className="font-mono text-[11px] font-medium text-foreground">
                            {proc.rssMb.toFixed(0)} MB
                          </span>
                          {proc.killable && (
                            <button
                              type="button"
                              disabled={killingPid === proc.pid}
                              onClick={() => void handleKill(proc.pid)}
                              title={`安全终止用户态子进程 PID ${proc.pid}`}
                              className="rounded border border-destructive/40 p-1 text-destructive hover:bg-destructive/10 disabled:opacity-40"
                            >
                              {killingPid === proc.pid ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : (
                                <Skull className="h-3 w-3" />
                              )}
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
        </div>,
        document.body,
      )}
    </>
  );
}
