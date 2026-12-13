import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

import spawn from 'cross-spawn';

import { AppError } from '@/shared/utils.js';

import { scanListeningPorts, stopLocalPortProcess } from './port-scanner.service.js';

const execFileAsync = promisify(execFile);

export type ProjectScriptDefinition = {
  name: string;
  command: string;
  description?: string;
  previewUrl?: string;
};

export type WorktreeCreateHook = {
  command: string;
  async: boolean;
  timeoutSec: number;
  copyFiles: string[];
};

export type ParsedProjectConfig = {
  sourceFile: string;
  runOnWorktreeCreate: WorktreeCreateHook | null;
  runOnSettle: string[];
  stopOnSettle: boolean;
  previewUrl: string | null;
  autoOpenPreview: boolean;
  worktreeSubmodules: boolean;
  worktreeSparsePatternsPath: string | null;
  scripts: ProjectScriptDefinition[];
};

export type ProjectScriptRunRecord = {
  id: string;
  projectPath: string;
  name: string;
  command: string;
  status: 'running' | 'completed' | 'failed';
  exitCode: number | null;
  output: string;
  startedAt: string;
  completedAt: string | null;
};

const MAX_RUN_HISTORY = 40;
const MAX_LOG_CHARS = 16_000;
const runHistory: ProjectScriptRunRecord[] = [];

function recordRun(run: ProjectScriptRunRecord): void {
  runHistory.unshift(run);
  if (runHistory.length > MAX_RUN_HISTORY) {
    runHistory.length = MAX_RUN_HISTORY;
  }
}

function parseWorktreeHook(raw: unknown): WorktreeCreateHook | null {
  if (typeof raw === 'string' && raw.trim()) {
    return { command: raw.trim(), async: false, timeoutSec: 180, copyFiles: [] };
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    const command = typeof obj.command === 'string' ? obj.command.trim() : '';
    const copyFiles = Array.isArray(obj.copyFiles)
      ? obj.copyFiles.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : [];
    if (!command && copyFiles.length === 0) {
      return null;
    }
    const timeoutRaw = Number(obj.timeoutSec);
    return {
      command,
      async: obj.async === true,
      timeoutSec: Number.isFinite(timeoutRaw) ? Math.min(600, Math.max(5, Math.round(timeoutRaw))) : 180,
      copyFiles,
    };
  }
  return null;
}

function parseCommandList(raw: unknown): string[] {
  if (typeof raw === 'string' && raw.trim()) {
    return [raw.trim()];
  }
  if (Array.isArray(raw)) {
    return raw
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .map((item) => item.trim());
  }
  return [];
}

function parseScripts(raw: unknown): ProjectScriptDefinition[] {
  if (Array.isArray(raw)) {
    return raw
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
      .map((item) => ({
        name: typeof item.name === 'string' ? item.name.trim() : '',
        command: typeof item.command === 'string' ? item.command.trim() : '',
        ...(typeof item.description === 'string' && item.description.trim()
          ? { description: item.description.trim() }
          : {}),
        ...(typeof item.previewUrl === 'string' && item.previewUrl.trim()
          ? { previewUrl: item.previewUrl.trim() }
          : {}),
      }))
      .filter((item) => Boolean(item.name && item.command));
  }
  if (raw && typeof raw === 'object') {
    return Object.entries(raw as Record<string, unknown>)
      .map(([name, value]) => {
        if (typeof value === 'string' && value.trim()) {
          return { name: name.trim(), command: value.trim() };
        }
        if (value && typeof value === 'object') {
          const obj = value as Record<string, unknown>;
          return {
            name: name.trim(),
            command: typeof obj.command === 'string' ? obj.command.trim() : '',
            ...(typeof obj.description === 'string' && obj.description.trim()
              ? { description: obj.description.trim() }
              : {}),
            ...(typeof obj.previewUrl === 'string' && obj.previewUrl.trim()
              ? { previewUrl: obj.previewUrl.trim() }
              : {}),
          };
        }
        return { name: '', command: '' };
      })
      .filter((item) => Boolean(item.name && item.command));
  }
  return [];
}

/**
 * Loads `.mintcli.json` (falling back to `t3.json`) from a repository root.
 */
export function loadProjectConfig(projectPath: string): ParsedProjectConfig | null {
  if (!projectPath || !projectPath.trim()) {
    return null;
  }
  const resolvedRoot = path.resolve(projectPath);
  const candidates = [
    path.join(resolvedRoot, '.mintcli.json'),
    path.join(resolvedRoot, 't3.json'),
  ];
  const filePath = candidates.find((candidate) => fs.existsSync(candidate));
  if (!filePath) {
    return null;
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
  } catch (error) {
    throw new AppError(
      `Failed to parse ${path.basename(filePath)}: ${error instanceof Error ? error.message : String(error)}`,
      { code: 'INVALID_PROJECT_CONFIG', statusCode: 400 },
    );
  }

  return {
    sourceFile: path.basename(filePath),
    runOnWorktreeCreate: parseWorktreeHook(parsed.runOnWorktreeCreate),
    runOnSettle: parseCommandList(parsed.runOnSettle),
    stopOnSettle: parsed.stopOnSettle === true,
    previewUrl: typeof parsed.previewUrl === 'string' && parsed.previewUrl.trim() ? parsed.previewUrl.trim() : null,
    autoOpenPreview: parsed.autoOpenPreview === true,
    worktreeSubmodules: parsed.worktreeSubmodules === true,
    worktreeSparsePatternsPath:
      typeof parsed.worktreeSparsePatternsPath === 'string' && parsed.worktreeSparsePatternsPath.trim()
        ? parsed.worktreeSparsePatternsPath.trim()
        : null,
    scripts: parseScripts(parsed.scripts),
  };
}

function safeCopyRelativeFile(sourceRoot: string, targetRoot: string, relFile: string): boolean {
  const normalizedRel = relFile.replace(/^[/\\]+/, '');
  const srcPath = path.resolve(sourceRoot, normalizedRel);
  const dstPath = path.resolve(targetRoot, normalizedRel);
  const srcRootResolved = path.resolve(sourceRoot);
  const dstRootResolved = path.resolve(targetRoot);
  if (!srcPath.startsWith(`${srcRootResolved}${path.sep}`) || !dstPath.startsWith(`${dstRootResolved}${path.sep}`)) {
    return false;
  }
  if (!fs.existsSync(srcPath) || fs.existsSync(dstPath)) {
    return false;
  }
  const stat = fs.statSync(srcPath);
  if (!stat.isFile()) {
    return false;
  }
  fs.mkdirSync(path.dirname(dstPath), { recursive: true });
  fs.copyFileSync(srcPath, dstPath);
  return true;
}

function executeShellCommand(input: {
  cwd: string;
  name: string;
  command: string;
  timeoutSec?: number;
  env?: Record<string, string>;
}): Promise<ProjectScriptRunRecord> {
  const run: ProjectScriptRunRecord = {
    id: randomUUID(),
    projectPath: input.cwd,
    name: input.name,
    command: input.command,
    status: 'running',
    exitCode: null,
    output: '',
    startedAt: new Date().toISOString(),
    completedAt: null,
  };
  recordRun(run);

  const timeoutMs = (input.timeoutSec ?? 180) * 1000;

  return new Promise((resolve) => {
    const shell = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
    const shellArgs = process.platform === 'win32' ? ['/c', input.command] : ['-lc', input.command];
    const child = spawn(shell, shellArgs, {
      cwd: input.cwd,
      env: { ...process.env, ...input.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const append = (chunk: Buffer | string) => {
      const text = chunk.toString('utf8');
      if (run.output.length < MAX_LOG_CHARS) {
        run.output += text.slice(0, MAX_LOG_CHARS - run.output.length);
      }
    };

    child.stdout?.on('data', append);
    child.stderr?.on('data', append);

    let finished = false;
    const finalize = (exitCode: number | null, extraError?: string) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (extraError) {
        append(`\n${extraError}\n`);
      }
      run.exitCode = exitCode;
      run.status = exitCode === 0 ? 'completed' : 'failed';
      run.completedAt = new Date().toISOString();
      resolve(run);
    };

    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      finalize(124, `Timed out after ${input.timeoutSec ?? 180}s.`);
    }, timeoutMs);
    timer.unref?.();

    child.on('error', (error) => finalize(1, error.message));
    child.on('close', (code) => finalize(code ?? 1));
  });
}

export const projectConfigService = {
  loadConfig(projectPath: string): ParsedProjectConfig | null {
    return loadProjectConfig(projectPath);
  },

  listRuns(projectPath?: string): ProjectScriptRunRecord[] {
    if (!projectPath) {
      return [...runHistory];
    }
    const resolved = path.resolve(projectPath);
    return runHistory.filter((item) => path.resolve(item.projectPath) === resolved);
  },

  async runWorktreeSetup(input: {
    sourceProjectPath: string;
    worktreePath: string;
    branch: string;
  }): Promise<{
    ran: boolean;
    copiedFiles: string[];
    run?: ProjectScriptRunRecord;
    asyncStarted?: boolean;
  }> {
    let config: ParsedProjectConfig | null = null;
    try {
      config = loadProjectConfig(input.sourceProjectPath);
    } catch {
      return { ran: false, copiedFiles: [] };
    }
    if (!config) {
      return { ran: false, copiedFiles: [] };
    }

    // Apply optional sparse-checkout patterns before submodules/install.
    if (config.worktreeSparsePatternsPath) {
      const patternsFile = path.resolve(input.sourceProjectPath, config.worktreeSparsePatternsPath);
      if (
        patternsFile.startsWith(`${path.resolve(input.sourceProjectPath)}${path.sep}`)
        && fs.existsSync(patternsFile)
      ) {
        const patterns = fs
          .readFileSync(patternsFile, 'utf8')
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line && !line.startsWith('#'));
        if (patterns.length > 0) {
          await execFileAsync('git', ['sparse-checkout', 'set', '--no-cone', ...patterns], {
            cwd: input.worktreePath,
            timeout: 30_000,
          }).catch(() => undefined);
        }
      }
    }

    if (config.worktreeSubmodules) {
      await execFileAsync('git', ['submodule', 'update', '--init', '--recursive'], {
        cwd: input.worktreePath,
        timeout: 120_000,
      }).catch(() => undefined);
    }

    const copiedFiles: string[] = [];
    if (config.runOnWorktreeCreate?.copyFiles.length) {
      for (const rel of config.runOnWorktreeCreate.copyFiles) {
        if (safeCopyRelativeFile(input.sourceProjectPath, input.worktreePath, rel)) {
          copiedFiles.push(rel);
        }
      }
    }

    const hook = config.runOnWorktreeCreate;
    if (!hook || !hook.command) {
      return { ran: copiedFiles.length > 0, copiedFiles };
    }

    const env = {
      MINTCLI_WORKTREE_PATH: input.worktreePath,
      MINTCLI_SOURCE_PROJECT_PATH: input.sourceProjectPath,
      MINTCLI_WORKTREE_BRANCH: input.branch,
    };

    if (hook.async) {
      void executeShellCommand({
        cwd: input.worktreePath,
        name: 'runOnWorktreeCreate',
        command: hook.command,
        timeoutSec: hook.timeoutSec,
        env,
      });
      return { ran: true, copiedFiles, asyncStarted: true };
    }

    const run = await executeShellCommand({
      cwd: input.worktreePath,
      name: 'runOnWorktreeCreate',
      command: hook.command,
      timeoutSec: hook.timeoutSec,
      env,
    });
    return { ran: true, copiedFiles, run };
  },

  async runScript(input: {
    projectPath: string;
    scriptName: string;
    async?: boolean;
  }): Promise<{ run: ProjectScriptRunRecord; previewUrl?: string | null; autoOpenPreview?: boolean }> {
    const config = loadProjectConfig(input.projectPath);
    if (!config) {
      throw new AppError('No .mintcli.json or t3.json found in this project.', {
        code: 'PROJECT_CONFIG_NOT_FOUND',
        statusCode: 404,
      });
    }
    const script = config.scripts.find((item) => item.name === input.scriptName);
    if (!script) {
      throw new AppError(`Script "${input.scriptName}" is not defined in ${config.sourceFile}.`, {
        code: 'PROJECT_SCRIPT_NOT_FOUND',
        statusCode: 404,
      });
    }
    if (input.async) {
      const placeholder: ProjectScriptRunRecord = {
        id: randomUUID(),
        projectPath: input.projectPath,
        name: script.name,
        command: script.command,
        status: 'running',
        exitCode: null,
        output: '',
        startedAt: new Date().toISOString(),
        completedAt: null,
      };
      void executeShellCommand({
        cwd: input.projectPath,
        name: script.name,
        command: script.command,
      });
      return {
        run: placeholder,
        previewUrl: script.previewUrl ?? config.previewUrl,
        autoOpenPreview: config.autoOpenPreview,
      };
    }

    const run = await executeShellCommand({
      cwd: input.projectPath,
      name: script.name,
      command: script.command,
    });
    return {
      run,
      previewUrl: script.previewUrl ?? config.previewUrl,
      autoOpenPreview: config.autoOpenPreview,
    };
  },

  async settleProject(projectPath: string): Promise<{
    stoppedPids: number[];
    runs: ProjectScriptRunRecord[];
  }> {
    const config = loadProjectConfig(projectPath);
    const stoppedPids: number[] = [];
    const runs: ProjectScriptRunRecord[] = [];

    if (config?.stopOnSettle) {
      const ports = await scanListeningPorts(projectPath);
      const uniquePids = Array.from(new Set(ports.filter((item) => item.projectMatch).map((item) => item.pid)));
      for (const pid of uniquePids) {
        const res = await stopLocalPortProcess(pid, projectPath);
        if (res.stopped) {
          stoppedPids.push(pid);
        }
      }
    }

    if (config?.runOnSettle.length) {
      for (const command of config.runOnSettle) {
        runs.push(
          await executeShellCommand({
            cwd: projectPath,
            name: 'runOnSettle',
            command,
          }),
        );
      }
    }

    return { stoppedPids, runs };
  },
};
