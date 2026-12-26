import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { projectsDb } from '@/modules/database/index.js';
import { AppError, getAppDataDir, redactSecrets } from '@/shared/index.js';

type PressureLevel = 'normal' | 'elevated' | 'critical';

type AttributedProcess = {
  pid: number;
  name: string;
  command: string;
  rssMb: number;
  cwd: string | null;
  projectName: string | null;
  projectPath: string | null;
  killable: boolean;
};

type DiskUsageInfo = {
  path: string;
  totalGb: number;
  usedGb: number;
  freeGb: number;
  usedPercent: number;
};

type HostResourcesSnapshot = {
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

let prevCpuTotals: { idle: number; total: number; percent: number } | null = null;

function sampleCpuPercent(cpus: os.CpuInfo[], load1: number): number {
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    idle += cpu.times.idle;
    total += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.idle + cpu.times.irq;
  }
  const cores = Math.max(1, cpus.length);
  if (!prevCpuTotals) {
    const percent = Math.min(100, Math.round((load1 / cores) * 100));
    prevCpuTotals = { idle, total, percent };
    return percent;
  }
  const diffIdle = idle - prevCpuTotals.idle;
  const diffTotal = total - prevCpuTotals.total;
  // A details request often follows a summary within the same scheduler tick.
  // Keep the last reading until enough time has passed to take another sample.
  if (diffTotal >= 0 && diffTotal < 250 * cores) return prevCpuTotals.percent;
  const percent = diffTotal > 0
    ? Math.max(0, Math.min(100, Math.round(((diffTotal - diffIdle) / diffTotal) * 100)))
    : 0;
  prevCpuTotals = { idle, total, percent };
  return percent;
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
    // bfree includes reserved blocks. Like df, count only allocated blocks as
    // used, and compute pressure against the space available to ordinary writers.
    const used = Math.max(0, total - Number(stat.bfree) * Number(stat.bsize));
    const usable = used + free;
    const toGb = (b: number) => Math.round((b / (1024 ** 3)) * 10) / 10;
    const usedPercent = usable > 0 ? Math.round((used / usable) * 1000) / 10 : 0;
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

// Redact whole arguments before truncation, including flag values containing spaces.
function displayCommand(raw: string, name: string): string {
  // Limit parsing even if the process received megabytes of input on its command line.
  const args = raw.slice(0, 2048).split('\0');
  for (let i = 1; i < args.length; i++) {
    const key = /^[\w-]*(?:password|passwd|secret|token|api[_-]?key|authorization|access[_-]?key)(=|$)/i.exec(args[i]);
    if (key?.[1] === '=') args[i] = key[0] + '[REDACTED]';
    else if (key && i + 1 < args.length) args[++i] = '[REDACTED]';
  }
  const command = args.join(' ').trim().replace(/(\b\w+:\/\/)[^\s/@]+@/g, '$1[REDACTED]@');
  return redactSecrets(command).slice(0, 220) || name;
}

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

  const ranked: Array<{ pid: number; name: string; rssKb: number }> = [];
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
      ranked.push({ pid, name, rssKb });
    } catch {
      // Process exited or unreadable.
    }
  }

  // Only the top rows need command lines, working directories and project attribution.
  // If a process disappears between reads, keep going until the list is full.
  const results: AttributedProcess[] = [];
  ranked.sort((a, b) => b.rssKb - a.rssKb);
  for (const { pid, name, rssKb } of ranked) {
    if (results.length >= 15) break;
    try {
      const rawCmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
      const command = displayCommand(rawCmd, name);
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

      const isCriticalSelf = isProtectedSelfProcess(pid, selfPid, parentPid, rawCmd.replace(/\0/g, ' '), cwd);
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

  return results;
}

/** Used by the system snapshot and cross-feature monitoring tests to evaluate host thresholds. */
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

/** Used by the system routes and external MCP monitor. Process details are opt-out for existing callers. */
export const hostResourcesService = {
  getSnapshot({ includeProcesses = true } = {}): HostResourcesSnapshot {
    const cpus = os.cpus();
    const cores = Math.max(1, cpus.length);
    const [load1m = 0, load5m = 0, load15m = 0] = os.loadavg();
    const memory = readMemoryInfo();
    const disk = readDiskInfo(getAppDataDir()) ?? readDiskInfo(process.cwd());
    const cpuUsage = sampleCpuPercent(cpus, load1m);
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
      topProcesses: includeProcesses ? scanAttributedProcesses() : [],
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
