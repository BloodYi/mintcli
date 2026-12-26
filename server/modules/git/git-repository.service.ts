import type { ChildProcess, SpawnOptions } from 'node:child_process';
import type { EventEmitter } from 'node:events';
import path from 'path';

import { AppError, getGitErrorDetails } from '@/shared/utils.js';

type GitProcessResult = {
  stdout: string;
  stderr: string;
};

type GitSpawnedProcess = EventEmitter & {
  stdout: NodeJS.ReadableStream | null;
  stderr: NodeJS.ReadableStream | null;
  kill?: ChildProcess['kill'];
};

type GitRepositoryDependencies = {
  fileSystem: typeof import('node:fs/promises');
  spawnProcess: (
    command: string,
    args: string[],
    options?: SpawnOptions,
  ) => GitSpawnedProcess;
  resolveProjectPathById(projectId: string): string | null | Promise<string | null>;
};

type GitCommandError = Error & {
  code?: number | string | null;
  stdout?: string;
  stderr?: string;
};

type GitSpawnOptions = SpawnOptions & {
  timeoutMs?: number;
  maxBuffer?: number;
};

const DEFAULT_GIT_TIMEOUT_MS = 60_000;
const DEFAULT_GIT_MAX_BUFFER = 16 * 1024 * 1024;

/** What git wrote about a failed command, or '' for any other error. Used by git-changes.routes.ts. */
export function readErrorStderr(error: unknown): string {
  return typeof error === 'object' && error !== null && 'stderr' in error && typeof error.stderr === 'string'
    ? error.stderr
    : '';
}

/** Refuses a name git could read as an option or a range. Used by the branch and remote routes. */
export function validateBranchName(branch: string): string {
  if (
    typeof branch !== 'string'
    || !branch
    || branch.startsWith('-')
    || branch.startsWith('/')
    || branch.endsWith('/')
    || branch.endsWith('.lock')
    || branch.includes('..')
    || branch.includes('//')
    || !/^[a-zA-Z0-9._/-]+$/.test(branch)
  ) {
    throw new Error('Invalid branch name');
  }
  return branch;
}

/** Refuses a path that leaves the project it is given for. Used here and by git-branches.routes.ts. */
export function validateFilePath(file: string, projectPath?: string): string {
  if (typeof file !== 'string' || !file || file.includes('\0')) {
    throw new Error('Invalid file path');
  }
  // Prevent path traversal: resolve the file relative to the project root
  // and ensure the result stays within the project directory
  if (projectPath) {
    const resolved = path.resolve(projectPath, file);
    const normalizedRoot = path.resolve(projectPath) + path.sep;
    if (!resolved.startsWith(normalizedRoot) && resolved !== path.resolve(projectPath)) {
      throw new Error('Invalid file path: path traversal detected');
    }
  }
  return file;
}

function validateProjectPath(projectPath: string): string {
  if (!projectPath || projectPath.includes('\0')) {
    throw new Error('Invalid project path');
  }
  const resolved = path.resolve(projectPath);
  // Must be an absolute path after resolution
  if (!path.isAbsolute(resolved)) {
    throw new Error('Invalid project path: must be absolute');
  }
  // Block obviously dangerous paths
  if (resolved === '/' || resolved === path.sep) {
    throw new Error('Invalid project path: root directory not allowed');
  }
  return resolved;
}

/** Leaves the hunks of a diff, without the lines naming the files. Used by the change and branch routes. */
export function stripDiffHeaders(diff: string): string {
  if (!diff) return '';

  const lines = diff.split('\n');
  const filteredLines: string[] = [];
  let startIncluding = false;

  for (const line of lines) {
    // Skip all header lines including diff --git, index, file mode, and --- / +++ file paths
    if (line.startsWith('diff --git') ||
        line.startsWith('index ') ||
        line.startsWith('new file mode') ||
        line.startsWith('deleted file mode') ||
        line.startsWith('---') ||
        line.startsWith('+++')) {
      continue;
    }

    // Start including lines from @@ hunk headers onwards
    if (line.startsWith('@@') || startIncluding) {
      startIncluding = true;
      filteredLines.push(line);
    }
  }

  return filteredLines.join('\n');
}

function isMissingHeadRevisionError(error: unknown): boolean {
  const errorDetails = getGitErrorDetails(error).toLowerCase();
  return errorDetails.includes('unknown revision')
    || errorDetails.includes('ambiguous argument')
    || errorDetails.includes('needed a single revision')
    || errorDetails.includes('bad revision');
}

/** Writes a path the way git does: forward slashes, no leading `./` or `/`. Used here and by git-branches.routes.ts. */
export function normalizeRepositoryRelativeFilePath(filePath: string): string {
  return String(filePath)
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '')
    .trim();
}

function parseStatusFilePaths(statusOutput: string): string[] {
  return statusOutput
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.trim())
    .map((line) => {
      const statusPath = line.substring(3);
      const renamedFilePath = statusPath.split(' -> ')[1];
      return normalizeRepositoryRelativeFilePath(renamedFilePath || statusPath);
    })
    .filter(Boolean);
}

function buildFilePathCandidates(projectPath: string, repositoryRootPath: string, filePath: string): string[] {
  const normalizedFilePath = normalizeRepositoryRelativeFilePath(filePath);
  const projectRelativePath = normalizeRepositoryRelativeFilePath(path.relative(repositoryRootPath, projectPath));
  const candidates = [normalizedFilePath];

  if (
    projectRelativePath
    && projectRelativePath !== '.'
    && !normalizedFilePath.startsWith(`${projectRelativePath}/`)
  ) {
    candidates.push(`${projectRelativePath}/${normalizedFilePath}`);
  }

  return Array.from(new Set(candidates.filter(Boolean)));
}

/**
 * Creates what every git route needs first: running git, finding the project
 * of an id, checking that it is a repository, and working out which file a path
 * from the client means. Used by git.routes.ts, which hands it to its groups.
 */
export function createGitRepositoryService(dependencies: GitRepositoryDependencies) {
  const fs = dependencies.fileSystem;
  const spawn = dependencies.spawnProcess;
  const projectsDb = { getProjectPathById: dependencies.resolveProjectPathById };

  function spawnAsync(command: string, args: string[], options: GitSpawnOptions = {}): Promise<GitProcessResult> {
    const {
      timeoutMs = DEFAULT_GIT_TIMEOUT_MS,
      maxBuffer = DEFAULT_GIT_MAX_BUFFER,
      ...spawnOptions
    } = options;

    return new Promise((resolve, reject) => {
      const child = spawn(command, args, {
        ...spawnOptions,
        shell: false,
      });

      let stdout = '';
      let stderr = '';
      let totalBytes = 0;
      let settled = false;

      const killChild = () => {
        try {
          if (typeof child.kill === 'function') {
            child.kill('SIGKILL');
          }
        } catch {
          // Process may already have exited.
        }
      };

      const finishReject = (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutHandle);
        reject(error);
      };

      const finishResolve = (result: GitProcessResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutHandle);
        resolve(result);
      };

      const timeoutHandle = setTimeout(() => {
        killChild();
        const timeoutError: GitCommandError = new Error(
          `Command timed out after ${Math.round(timeoutMs / 1000)}s: ${command} ${args.join(' ')}`,
        );
        timeoutError.code = 'ETIMEDOUT';
        timeoutError.stdout = stdout;
        timeoutError.stderr = stderr;
        finishReject(timeoutError);
      }, timeoutMs);
      timeoutHandle.unref?.();

      child.stdout?.on('data', (data: Buffer | string) => {
        if (settled) return;
        const chunk = typeof data === 'string' ? data : data.toString();
        totalBytes += Buffer.byteLength(chunk);
        if (totalBytes > maxBuffer) {
          killChild();
          const overflowError: GitCommandError = new Error(
            `Command output exceeded ${maxBuffer} bytes: ${command}`,
          );
          overflowError.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
          finishReject(overflowError);
          return;
        }
        stdout += chunk;
      });

      child.stderr?.on('data', (data: Buffer | string) => {
        if (settled) return;
        const chunk = typeof data === 'string' ? data : data.toString();
        totalBytes += Buffer.byteLength(chunk);
        if (totalBytes > maxBuffer) {
          killChild();
          const overflowError: GitCommandError = new Error(
            `Command output exceeded ${maxBuffer} bytes: ${command}`,
          );
          overflowError.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
          finishReject(overflowError);
          return;
        }
        stderr += chunk;
      });

      child.on('error', (error: Error) => {
        finishReject(error);
      });

      child.on('close', (code: number | null) => {
        if (code === 0) {
          finishResolve({ stdout, stderr });
          return;
        }

        const error: GitCommandError = new Error(`Command failed: ${command} ${args.join(' ')}`);
        error.code = code;
        error.stdout = stdout;
        error.stderr = stderr;
        finishReject(error);
      });
    });
  }

  /**
   * Resolve the absolute project directory for a given DB `projectId`.
   *
   * After the projectName → projectId migration, every git endpoint receives
   * the DB primary key (`project` query/body param). The legacy filesystem
   * resolver that walked Claude's JSONL history is no longer used here; the
   * path comes straight from the `projects` table and is then sanity-checked
   * by `validateProjectPath` before any `git` command runs against it.
   */
  async function getActualProjectPath(projectId: string): Promise<string> {
    const projectPath = await projectsDb.getProjectPathById(projectId);
    if (!projectPath) {
      throw new Error(`Unable to resolve project path for "${projectId}"`);
    }
    return validateProjectPath(projectPath);
  }

  // Helper function to validate git repository
  async function validateGitRepository(projectPath: string): Promise<void> {
    try {
      // Check if directory exists
      await fs.access(projectPath);
    } catch {
      throw new Error(`Project path not found: ${projectPath}`);
    }

    try {
      // Allow any directory that is inside a work tree (repo root or nested folder).
      const { stdout: insideWorkTreeOutput } = await spawnAsync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: projectPath });
      const isInsideWorkTree = insideWorkTreeOutput.trim() === 'true';
      if (!isInsideWorkTree) {
        throw new AppError('Not a git repository', {
          code: 'NOT_A_GIT_REPOSITORY',
          statusCode: 400,
        });
      }

      // Ensure git can resolve the repository root for this directory.
      await spawnAsync('git', ['rev-parse', '--show-toplevel'], { cwd: projectPath });
    } catch (error) {
      if (
        error instanceof AppError
        && error.code === 'NOT_A_GIT_REPOSITORY'
      ) {
        throw error;
      }

      if (/not a git repository/i.test(getGitErrorDetails(error))) {
        throw new AppError('Not a git repository. Initialize a git repository with "git init" to use source control features.', {
          code: 'NOT_A_GIT_REPOSITORY',
          statusCode: 400,
        });
      }

      throw error;
    }
  }

  async function getCurrentBranchName(projectPath: string): Promise<string> {
    try {
      // symbolic-ref works even when the repository has no commits.
      const { stdout } = await spawnAsync('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: projectPath });
      const branchName = stdout.trim();
      if (branchName) {
        return branchName;
      }
    } catch {
      // Fall back to rev-parse for detached HEAD and older git edge cases.
    }

    const { stdout } = await spawnAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: projectPath });
    return stdout.trim();
  }

  async function repositoryHasCommits(projectPath: string): Promise<boolean> {
    try {
      await spawnAsync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: projectPath });
      return true;
    } catch (error) {
      if (isMissingHeadRevisionError(error)) {
        return false;
      }
      throw error;
    }
  }

  async function getRepositoryRootPath(projectPath: string): Promise<string> {
    const { stdout } = await spawnAsync('git', ['rev-parse', '--show-toplevel'], { cwd: projectPath });
    return stdout.trim();
  }

  async function resolveRepositoryFilePath(projectPath: string, filePath: string): Promise<{
    repositoryRootPath: string;
    repositoryRelativeFilePath: string;
  }> {
    validateFilePath(filePath, projectPath);

    const repositoryRootPath = await getRepositoryRootPath(projectPath);
    const candidateFilePaths = buildFilePathCandidates(projectPath, repositoryRootPath, filePath);

    for (const candidateFilePath of candidateFilePaths) {
      validateFilePath(candidateFilePath, repositoryRootPath);
      const { stdout } = await spawnAsync('git', ['status', '--porcelain', '--', candidateFilePath], { cwd: repositoryRootPath });
      if (stdout.trim()) {
        return {
          repositoryRootPath,
          repositoryRelativeFilePath: candidateFilePath,
        };
      }
    }

    // If the caller sent a bare filename (e.g. "hello.ts"), recover it from changed files.
    const normalizedFilePath = normalizeRepositoryRelativeFilePath(filePath);
    if (!normalizedFilePath.includes('/')) {
      const { stdout: repositoryStatusOutput } = await spawnAsync('git', ['status', '--porcelain'], { cwd: repositoryRootPath });
      const changedFilePaths = parseStatusFilePaths(repositoryStatusOutput);
      const suffixMatches = changedFilePaths.filter(
        (changedFilePath) => changedFilePath === normalizedFilePath || changedFilePath.endsWith(`/${normalizedFilePath}`),
      );

      if (suffixMatches.length === 1) {
        validateFilePath(suffixMatches[0], repositoryRootPath);
        return {
          repositoryRootPath,
          repositoryRelativeFilePath: suffixMatches[0],
        };
      }
    }

    validateFilePath(candidateFilePaths[0], repositoryRootPath);
    return {
      repositoryRootPath,
      repositoryRelativeFilePath: candidateFilePaths[0],
    };
  }

  return {
    fs,
    spawnAsync,
    getActualProjectPath,
    validateGitRepository,
    getCurrentBranchName,
    repositoryHasCommits,
    getRepositoryRootPath,
    resolveRepositoryFilePath,
  };
}
