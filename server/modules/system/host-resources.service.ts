import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { projectsDb } from '@/modules/database/index.js';
import { AppError, getAppDataDir } from '@/shared/utils.js';

export type PressureLevel = 'normal' | 'elevated' | 'critical';

export type AttributedProcess = {
  pid: number;
  name: string;
  command: string;
  rssMb: number;
  cwd: string | null;
  projectName: string | null;
  projectPath: string | null;
  killable: boolean;
};

export type DiskUsageInfo = {
  path: string;
  totalGb: number;
  usedGb: number;
  freeGb: number;
  usedPercent: number;
};

export type HostResourcesSnapshot = {
  timestamp: string;
  hostname: string;
  platform: string;
  uptimeSec: number;
  cpu: {
    cores: number;
    load1m: number;
    load5m: number;
    load15m: number;
    usagePercent: number;
  };
  memory: {
    totalMb: number;
    usedMb: number;
    availableMb: number;
    usedPercent: number;
  };
  disk: DiskUsageInfo | null;
  pressure: PressureLevel;
  warnings: string[];
  topProcesses: AttributedProcess[];
};

let prevCpuTotals: { idle: number; total: number } | null = null;

function sampleCpuPercent(): number {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    idle += cpu.times.idle;
    total += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.idle + cpu.times.irq;
  }
  if (!prevCpuTotals) {
    prevCpuTotals = { idle, total };
    const load1 = os.loadavg()[0] || 0;
    return Math.min(100, Math.round((load1 / Math.max(1, cpus.length)) * 100));
  }
  const diffIdle = idle - prevCpuTotals.idle;
  const diffTotal = total - prevCpuTotals.total;
  prevCpuTotals = { idle, total };
  if (diffTotal <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round(((diffTotal - diffIdle) / diffTotal) * 100)));
}

function readMemoryInfo(): { totalMb: number; usedMb: number; availableMb: number; usedPercent: number } {
  const totalBytes = os.totalmem();
  let availableBytes = os.freemem();
  if (process.platform === 'linux') {
    try {
      const meminfo = fs.readFileSync('/proc/meminfo', 'utf8');
      const availMatch = /^MemAvailable:\s+(\d+)\s+kB/m.exec(meminfo);
      if (availMatch) {
        availableBytes = Number.parseInt(availMatch[1], 10) * 1024;
      }
    } catch {
      // Fall back to os.freemem().
    }
  }
  const usedBytes = Math.max(0, totalBytes - availableBytes);
  const toMb = (b: number) => Math.round(b / (1024 * 1024));
  const usedPercent = totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 1000) / 10 : 0;
  return {
    totalMb: toMb(totalBytes),
    usedMb: toMb(usedBytes),
    availableMb: toMb(availableBytes),
    usedPercent,
  };
}

function readDiskInfo(targetPath: string): DiskUsageInfo | null {
  try {
    const stat = fs.statfsSync(targetPath);
    const total = Number(stat.blocks) * Number(stat.bsize);
    const free = Number(stat.bavail) * Number(stat.bsize);
    const used = Math.max(0, total - free);
    const toGb = (b: number) => Math.round((b / (1024 ** 3)) * 10) / 10;
    const usedPercent = total > 0 ? Math.round((used / total) * 1000) / 10 : 0;
    return {
      path: targetPath,
      totalGb: toGb(total),
      usedGb: toGb(used),
      freeGb: toGb(free),
      usedPercent,
    };
  } catch {
    return null;
  }
}

const CRITICAL_SELF_COMMAND_RE =
  /mintcli\/dist-server\/server\/index\.js|antigravity-bridge|uvicorn\s+app:app|claude-agy\.mjs|orchestrator-mcp\.js|agy-fast\/dist\/mcp-server\.mjs|mintcli-magpie-agy|\/\.(?:mintcli|cloudcli)\/plugins\//i;

function isProtectedSelfProcess(pid: number, selfPid: number, parentPid: number, command: string, cwd: string | null): boolean {
  if (pid === selfPid || pid === parentPid) return true;
  if (CRITICAL_SELF_COMMAND_RE.test(command)) return true;
  if (cwd && /antigravity-bridge/i.test(cwd)) return true;
  return false;
}

const SAFE_KILL_NAMES = new Set([
  'node',
  'npm',
  'pnpm',
  'yarn',
  'bun',
  'deno',
  'vite',
  'next-server',
  'python',
  'python3',
  'uvicorn',
  'gunicorn',
  'go',
  'cargo',
  'rustc',
  'ruby',
  'java',
  'chromium',
  'chrome',
  'playwright',
]);

function scanAttributedProcesses(): AttributedProcess[] {
  if (process.platform !== 'linux') return [];
  const currentUid = typeof process.getuid === 'function' ? process.getuid() : -1;
  const selfPid = process.pid;
  const parentPid = process.ppid;
  let knownProjects: Array<{ path: string; name: string }> = [];
  try {
    knownProjects = projectsDb.getProjectPaths().map((p) => ({
      path: path.resolve(p.project_path),
      name: p.custom_project_name || path.basename(p.project_path),
    }));
  } catch {
    knownProjects = [];
  }

  let entries: string[] = [];
  try {
    entries = fs.readdirSync('/proc').filter((name) => /^\d+$/.test(name));
  } catch {
    return [];
  }

  const results: AttributedProcess[] = [];
  for (const pidStr of entries) {
    const pid = Number.parseInt(pidStr, 10);
    if (!Number.isFinite(pid) || pid <= 1) continue;
    try {
      const statusText = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
      const uidMatch = /^Uid:\s+(\d+)/m.exec(statusText);
      const procUid = uidMatch ? Number.parseInt(uidMatch[1], 10) : -1;
      if (currentUid >= 0 && procUid !== currentUid) continue;

      const rssMatch = /^VmRSS:\s+(\d+)\s+kB/m.exec(statusText);
      const rssKb = rssMatch ? Number.parseInt(rssMatch[1], 10) : 0;
      if (rssKb < 12 * 1024) continue; // Ignore tiny (<12MB) processes.

      const nameMatch = /^Name:\s+(.+)$/m.exec(statusText);
      const name = (nameMatch?.[1] || '').trim();
      const rawCmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
      const command = rawCmd.replace(/\u0000+/g, ' ').trim().slice(0, 220) || name;
      let cwd: string | null = null;
      try {
        cwd = fs.readlinkSync(`/proc/${pid}/cwd`);
      } catch {
        cwd = null;
      }

      let matchedProject: { path: string; name: string } | null = null;
      if (cwd) {
        const resolvedCwd = path.resolve(cwd);
        for (const project of knownProjects) {
          if (resolvedCwd === project.path || resolvedCwd.startsWith(`${project.path}${path.sep}`)) {
            if (!matchedProject || project.path.length > matchedProject.path.length) {
              matchedProject = project;
            }
          }
        }
      }

      const isCriticalSelf = isProtectedSelfProcess(pid, selfPid, parentPid, command, cwd);
      const killable = !isCriticalSelf && SAFE_KILL_NAMES.has(name.toLowerCase());

      results.push({
        pid,
        name,
        command,
        rssMb: Math.round((rssKb / 1024) * 10) / 10,
        cwd,
        projectName: matchedProject?.name ?? null,
        projectPath: matchedProject?.path ?? null,
        killable,
      });
    } catch {
      // Process exited or unreadable.
    }
  }

  return results
    .sort((a, b) => b.rssMb - a.rssMb)
    .slice(0, 15);
}

export function evaluateHostPressure(input: {
  memoryUsedPercent: number;
  diskUsedPercent: number | null;
  load1m: number;
  cores: number;
}): { pressure: PressureLevel; warnings: string[] } {
  const warnings: string[] = [];
  let level: PressureLevel = 'normal';
  const elevate = (next: PressureLevel) => {
    if (next === 'critical' || (next === 'elevated' && level === 'normal')) {
      level = next;
    }
  };

  if (input.memoryUsedPercent >= 90) {
    elevate('critical');
    warnings.push(`内存占用过高 (${input.memoryUsedPercent}%)，可能导致 Agent 子进程被 OOM 终止。`);
  } else if (input.memoryUsedPercent >= 80) {
    elevate('elevated');
    warnings.push(`内存使用偏高 (${input.memoryUsedPercent}%)。`);
  }

  if (input.diskUsedPercent !== null) {
    if (input.diskUsedPercent >= 92) {
      elevate('critical');
      warnings.push(`磁盘空间告急 (${input.diskUsedPercent}% 已用)，建议清理旧 Worktree 或 node_modules。`);
    } else if (input.diskUsedPercent >= 84) {
      elevate('elevated');
      warnings.push(`磁盘已用 ${input.diskUsedPercent}%。`);
    }
  }

  const loadRatio = input.load1m / Math.max(1, input.cores);
  if (loadRatio >= 2.0) {
    elevate('critical');
    warnings.push(`CPU 负载过高 (${input.load1m.toFixed(2)} / ${input.cores} 核)。`);
  } else if (loadRatio >= 1.3) {
    elevate('elevated');
    warnings.push(`CPU 负载偏高 (${input.load1m.toFixed(2)} / ${input.cores} 核)。`);
  }

  return { pressure: level, warnings };
}

export const hostResourcesService = {
  getSnapshot(): HostResourcesSnapshot {
    const cores = Math.max(1, os.cpus().length);
    const [load1m = 0, load5m = 0, load15m = 0] = os.loadavg();
    const memory = readMemoryInfo();
    const disk = readDiskInfo(getAppDataDir()) ?? readDiskInfo(process.cwd());
    const cpuUsage = sampleCpuPercent();
    const { pressure, warnings } = evaluateHostPressure({
      memoryUsedPercent: memory.usedPercent,
      diskUsedPercent: disk?.usedPercent ?? null,
      load1m,
      cores,
    });

    return {
      timestamp: new Date().toISOString(),
      hostname: os.hostname(),
      platform: `${process.platform}-${process.arch}`,
      uptimeSec: Math.round(os.uptime()),
      cpu: {
        cores,
        load1m: Math.round(load1m * 100) / 100,
        load5m: Math.round(load5m * 100) / 100,
        load15m: Math.round(load15m * 100) / 100,
        usagePercent: cpuUsage,
      },
      memory,
      disk,
      pressure,
      warnings,
      topProcesses: scanAttributedProcesses(),
    };
  },

  killProcess(pid: number): { killed: boolean; pid: number } {
    if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid || pid === process.ppid) {
      throw new AppError('Refused to terminate protected process PID.', {
        code: 'PROTECTED_PID',
        statusCode: 403,
      });
    }
    const snapshot = this.getSnapshot();
    const found = snapshot.topProcesses.find((p) => p.pid === pid);
    if (!found || !found.killable) {
      throw new AppError('Only non-critical user dev-server / worker processes may be stopped from UI.', {
        code: 'PID_NOT_KILLABLE',
        statusCode: 403,
      });
    }
    try {
      process.kill(pid, 'SIGTERM');
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (err.code === 'ESRCH') {
        throw new AppError(`Process ${pid} has already exited.`, {
          code: 'PROCESS_NOT_FOUND',
          statusCode: 404,
        });
      }
      if (err.code === 'EPERM') {
        throw new AppError(`Permission denied terminating process ${pid}.`, {
          code: 'PROCESS_PERMISSION_DENIED',
          statusCode: 403,
        });
      }
      throw error;
    }
    return { killed: true, pid };
  },
};
