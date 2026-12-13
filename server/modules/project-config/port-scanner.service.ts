import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export type LocalListeningPort = {
  port: number;
  pid: number;
  address: string;
  url: string;
  command: string;
  cwd: string | null;
  projectMatch: boolean;
};

function readProcCwd(pid: number): string | null {
  try {
    return fs.readlinkSync(`/proc/${pid}/cwd`);
  } catch {
    return null;
  }
}

function readProcCmdline(pid: number): string | null {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/cmdline`);
    const text = raw.toString('utf8').replace(/\0+/g, ' ').trim();
    return text || null;
  } catch {
    return null;
  }
}

function readProcUid(pid: number): number | null {
  try {
    const stat = fs.statSync(`/proc/${pid}`);
    return typeof stat.uid === 'number' ? stat.uid : null;
  } catch {
    return null;
  }
}

function normalizeForMatch(p: string): string {
  return path.resolve(p).replace(/\/+$/, '');
}

function doesMatchProject(
  projectPath: string | undefined,
  cwd: string | null,
  command: string,
): boolean {
  if (!projectPath || !projectPath.trim()) {
    return false;
  }
  const normalizedProject = normalizeForMatch(projectPath);
  if (cwd) {
    const normalizedCwd = normalizeForMatch(cwd);
    if (normalizedCwd === normalizedProject || normalizedCwd.startsWith(`${normalizedProject}${path.sep}`)) {
      return true;
    }
  }
  return command.includes(normalizedProject);
}

/**
 * Parses `ss -tlnp` output lines into structured listening socket entries.
 */
export function parseSsListeningOutput(
  stdout: string,
  options?: { projectPath?: string; selfPid?: number; selfPort?: number; currentUid?: number | null },
): LocalListeningPort[] {
  const selfPid = options?.selfPid ?? process.pid;
  const selfPort = options?.selfPort ?? Number.parseInt(process.env.SERVER_PORT || process.env.PORT || '3001', 10);
  const currentUid = options?.currentUid ?? (typeof process.getuid === 'function' ? process.getuid() : null);
  const seen = new Set<string>();
  const results: LocalListeningPort[] = [];

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('State') || !line.includes('LISTEN')) {
      continue;
    }
    const parts = line.split(/\s+/);
    if (parts.length < 5) {
      continue;
    }
    const localAddr = parts[3] || '';
    const lastColon = localAddr.lastIndexOf(':');
    if (lastColon === -1) {
      continue;
    }
    const hostPart = localAddr.slice(0, lastColon).replace(/^\[|\]$/g, '') || '127.0.0.1';
    const port = Number.parseInt(localAddr.slice(lastColon + 1), 10);
    if (!Number.isFinite(port) || port <= 0 || port > 65535 || port === selfPort) {
      continue;
    }

    const pidMatch = /pid=(\d+)/.exec(line);
    const procMatch = /users:\(\("([^"]+)"/.exec(line);
    const pid = pidMatch ? Number.parseInt(pidMatch[1], 10) : 0;
    if (!pid || pid === selfPid || pid <= 1) {
      continue;
    }

    if (currentUid !== null) {
      const procUid = readProcUid(pid);
      if (procUid !== null && procUid !== currentUid) {
        continue;
      }
    }

    const key = `${pid}:${port}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);

    const cwd = readProcCwd(pid);
    const command = readProcCmdline(pid) || procMatch?.[1] || `pid-${pid}`;
    const displayHost =
      hostPart === '*' || hostPart === '0.0.0.0' || hostPart === '::' ? '127.0.0.1' : hostPart;
    const projectMatch = doesMatchProject(options?.projectPath, cwd, command);

    results.push({
      port,
      pid,
      address: localAddr,
      url: `http://${displayHost}:${port}`,
      command: command.slice(0, 180),
      cwd,
      projectMatch,
    });
  }

  return results.sort((a, b) => Number(b.projectMatch) - Number(a.projectMatch) || a.port - b.port);
}

export async function scanListeningPorts(projectPath?: string): Promise<LocalListeningPort[]> {
  try {
    const { stdout } = await execFileAsync('ss', ['-tlnp'], { timeout: 4000, maxBuffer: 1024 * 1024 });
    return parseSsListeningOutput(stdout, { projectPath });
  } catch {
    return [];
  }
}

export async function stopLocalPortProcess(
  pid: number,
  projectPath?: string,
): Promise<{ stopped: boolean; pid: number; reason?: string }> {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) {
    return { stopped: false, pid, reason: 'Invalid or protected PID.' };
  }
  const active = await scanListeningPorts(projectPath);
  const target = active.find((entry) => entry.pid === pid);
  if (!target) {
    return { stopped: false, pid, reason: 'Process is not an owned listening local server.' };
  }
  try {
    process.kill(pid, 'SIGTERM');
    return { stopped: true, pid };
  } catch (error) {
    return {
      stopped: false,
      pid,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}
