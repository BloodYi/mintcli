import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

import { sessionsDb } from '@/modules/database/index.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';

const execFileAsync = promisify(execFile);

export type ActiveCheckoutSession = {
  sessionId: string;
  provider: string;
  title: string;
  startedAt: number;
  projectPath: string;
};

export type SharedCheckoutGuardStatus = {
  busy: boolean;
  repoRoot: string;
  isLinkedWorktree: boolean;
  activeSessions: ActiveCheckoutSession[];
};

async function resolveGitTopLevel(dirPath: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], {
      cwd: dirPath,
      timeout: 3_000,
    });
    const resolved = stdout.trim();
    return resolved ? path.resolve(resolved) : path.resolve(dirPath);
  } catch {
    return path.resolve(dirPath);
  }
}

export async function isLinkedGitWorktree(dirPath: string): Promise<boolean> {
  try {
    const [{ stdout: gitDirOut }, { stdout: commonDirOut }] = await Promise.all([
      execFileAsync('git', ['rev-parse', '--git-dir'], { cwd: dirPath, timeout: 3_000 }),
      execFileAsync('git', ['rev-parse', '--git-common-dir'], { cwd: dirPath, timeout: 3_000 }),
    ]);
    const gitDir = path.resolve(dirPath, gitDirOut.trim());
    const commonDir = path.resolve(dirPath, commonDirOut.trim());
    return gitDir !== commonDir;
  } catch {
    return false;
  }
}

/**
 * Checks whether any live coding-agent run is currently active inside the same
 * Git checkout / worktree root as `projectPath`. Prevents destructive git
 * operations (branch checkout, pull, discard, soft reset) from pulling files
 * out from underneath a running agent.
 */
export async function checkSharedCheckoutGuard(
  projectPath: string,
  ignoreSessionId?: string,
): Promise<SharedCheckoutGuardStatus> {
  const repoRoot = await resolveGitTopLevel(projectPath);
  const linked = await isLinkedGitWorktree(repoRoot);
  const running = chatRunRegistry.listRunningRuns();
  const activeSessions: ActiveCheckoutSession[] = [];

  for (const run of running) {
    if (ignoreSessionId && run.sessionId === ignoreSessionId) {
      continue;
    }
    const row = sessionsDb.getSessionById(run.sessionId);
    const sessionProjectPath = row?.project_path;
    if (!sessionProjectPath) continue;
    const sessionRoot = await resolveGitTopLevel(sessionProjectPath);
    if (sessionRoot === repoRoot) {
      activeSessions.push({
        sessionId: run.sessionId,
        provider: run.provider,
        title: row?.custom_name || row?.session_id?.slice(0, 8) || run.sessionId.slice(0, 8),
        startedAt: run.startedAt,
        projectPath: sessionProjectPath,
      });
    }
  }

  return {
    busy: activeSessions.length > 0,
    repoRoot,
    isLinkedWorktree: linked,
    activeSessions,
  };
}
