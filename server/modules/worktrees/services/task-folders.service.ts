import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import type Database from 'better-sqlite3';

import { getConnection, projectsDb } from '@/modules/database/index.js';
import { createProject, deleteOrArchiveProject } from '@/modules/projects/index.js';
import { AppError, getPrimaryWorkspaceRoot } from '@/shared/utils.js';

const execFileAsync = promisify(execFile);

export type TaskFolderRepoEntry = {
  projectId: string;
  sourcePath: string;
  repoSlug: string;
  worktreePath: string;
  branch: string;
};

export type TaskFolderRecord = {
  id: string;
  name: string;
  folderPath: string;
  projectId: string | null;
  branch: string;
  repos: TaskFolderRepoEntry[];
  createdAt: string;
};

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS task_folders (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  folder_path TEXT NOT NULL UNIQUE,
  project_id TEXT,
  branch TEXT NOT NULL,
  repos_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);
`;

const initializedDbs = new WeakSet<Database.Database>();
const memoryFolders = new Map<string, TaskFolderRecord>();

function shouldUseMemoryOnly(): boolean {
  const isNodeTest =
    process.env.NODE_ENV === 'test'
    || Boolean(process.env.NODE_TEST_CONTEXT)
    || process.execArgv.includes('--test')
    || process.argv.includes('--test');
  return isNodeTest && !process.env.DATABASE_PATH;
}

function openDb(): Database.Database | null {
  if (shouldUseMemoryOnly()) return null;
  try {
    const db = getConnection();
    if (!db.open) return null;
    if (!initializedDbs.has(db)) {
      db.exec(SCHEMA_SQL);
      initializedDbs.add(db);
    }
    return db;
  } catch {
    return null;
  }
}

function sanitizeSlug(raw: string, fallback: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 42) || fallback;
}

function validateGitRefArg(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith('-') || trimmed.includes('..') || /[\s~^:?*[\]\\@{}\x00-\x1f\x7f]/.test(trimmed)) {
    throw new AppError(`Invalid ${label}: "${value}"`, {
      code: 'INVALID_GIT_REF',
      statusCode: 400,
    });
  }
  return trimmed;
}

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, timeout: 30_000 });
  return stdout.trim();
}

export const taskFoldersService = {
  list(): TaskFolderRecord[] {
    const db = openDb();
    if (!db) {
      return Array.from(memoryFolders.values()).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    }
    const rows = db.prepare('SELECT * FROM task_folders ORDER BY created_at DESC').all() as Array<{
      id: string;
      name: string;
      folder_path: string;
      project_id: string | null;
      branch: string;
      repos_json: string;
      created_at: string;
    }>;
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      folderPath: row.folder_path,
      projectId: row.project_id ?? null,
      branch: row.branch,
      repos: (() => {
        try {
          return JSON.parse(row.repos_json || '[]') as TaskFolderRepoEntry[];
        } catch {
          return [];
        }
      })(),
      createdAt: row.created_at,
    }));
  },

  async create(input: {
    name: string;
    branch?: string;
    projects: Array<{ projectId?: string; projectPath?: string; baseRef?: string }>;
    baseDir?: string;
  }): Promise<{ taskFolder: TaskFolderRecord; project?: unknown }> {
    const name = input.name.trim();
    if (!name) {
      throw new AppError('任务目录名称不能为空。', { code: 'TASK_FOLDER_NAME_REQUIRED', statusCode: 400 });
    }
    if (!Array.isArray(input.projects) || input.projects.length < 1 || input.projects.length > 6) {
      throw new AppError('请选择 1 到 6 个 Git 仓库。', { code: 'TASK_FOLDER_REPOS_REQUIRED', statusCode: 400 });
    }

    const slug = sanitizeSlug(name, `task-${Date.now().toString(36)}`);
    const branch = validateGitRefArg((input.branch?.trim() || `task/${slug}`).replace(/\s+/g, '-'), 'branch name');
    const datePrefix = new Date().toISOString().slice(0, 10);
    // Keep task folders under the active workspace root so createProject() validation
    // succeeds even in systemd deployments where HOME=/var/lib/mintcli is forbidden.
    const rootBase = input.baseDir || path.join(getPrimaryWorkspaceRoot(), '.mintcli-task-folders');
    await fs.mkdir(rootBase, { recursive: true });

    let folderPath = path.join(rootBase, `${datePrefix}-${slug}`);
    let suffix = 1;
    while (await fs.access(folderPath).then(() => true).catch(() => false)) {
      folderPath = path.join(rootBase, `${datePrefix}-${slug}-${suffix}`);
      suffix += 1;
    }
    await fs.mkdir(folderPath, { recursive: true });

    const createdRepos: TaskFolderRepoEntry[] = [];
    const usedSlugs = new Set<string>();
    let registeredProject: { projectId?: string } | undefined;

    try {
      for (const entry of input.projects) {
        const sourcePath = entry.projectPath?.trim()
          || (entry.projectId ? projectsDb.getProjectPathById(entry.projectId) : null)
          || '';
        if (!sourcePath) {
          throw new AppError(`无法解析仓库路径: ${entry.projectId || '(empty)'}`, {
            code: 'REPO_NOT_FOUND',
            statusCode: 404,
          });
        }
        // Verify git repository
        await runGit(sourcePath, ['rev-parse', '--show-toplevel']);

        let repoSlug = sanitizeSlug(path.basename(sourcePath), 'repo');
        let idx = 1;
        while (usedSlugs.has(repoSlug)) {
          repoSlug = `${sanitizeSlug(path.basename(sourcePath), 'repo')}-${idx}`;
          idx += 1;
        }
        usedSlugs.add(repoSlug);

        const worktreePath = path.join(folderPath, repoSlug);
        const branchExists = await runGit(sourcePath, ['rev-parse', '--verify', `refs/heads/${branch}`])
          .then(() => true)
          .catch(() => false);

        if (branchExists) {
          await runGit(sourcePath, ['worktree', 'add', '--', worktreePath, branch]);
        } else {
          const baseRef = validateGitRefArg(entry.baseRef?.trim() || 'HEAD', 'base ref');
          await runGit(sourcePath, ['worktree', 'add', '-b', branch, '--', worktreePath, baseRef]);
        }

        createdRepos.push({
          projectId: entry.projectId || repoSlug,
          sourcePath,
          repoSlug,
          worktreePath,
          branch,
        });
      }

      const manifest = [
        `# Multi-Repo Task Workspace: ${name}`,
        '',
        `Branch: \`${branch}\``,
        `Created: ${new Date().toISOString()}`,
        '',
        '## Linked Repository Worktrees',
        ...createdRepos.map((r) => `- **${r.repoSlug}/** → \`${r.worktreePath}\` (source: \`${r.sourcePath}\`, branch: \`${r.branch}\`)`),
        '',
        'All subdirectories above are isolated Git worktrees ready for coordinated edits and commits.',
      ].join('\n');
      await fs.writeFile(path.join(folderPath, 'TASK_WORKSPACE.md'), manifest, 'utf8');

      if (!shouldUseMemoryOnly()) {
        const created = await createProject({
          projectPath: folderPath,
          customName: `Task: ${name}`,
        });
        registeredProject = created.project;
      }
    } catch (error) {
      // Roll back partially created worktrees cleanly.
      for (const repo of createdRepos) {
        await runGit(repo.sourcePath, ['worktree', 'remove', '--force', repo.worktreePath]).catch(() => undefined);
      }
      await fs.rm(folderPath, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }

    const record: TaskFolderRecord = {
      id: randomUUID(),
      name,
      folderPath,
      projectId: registeredProject?.projectId ?? null,
      branch,
      repos: createdRepos,
      createdAt: new Date().toISOString(),
    };

    const db = openDb();
    if (!db) {
      memoryFolders.set(record.id, record);
    } else {
      db.prepare(`
        INSERT INTO task_folders (id, name, folder_path, project_id, branch, repos_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        record.id,
        record.name,
        record.folderPath,
        record.projectId,
        record.branch,
        JSON.stringify(record.repos),
        record.createdAt,
      );
    }

    return { taskFolder: record, project: registeredProject };
  },

  async remove(id: string): Promise<{ deleted: boolean; id: string }> {
    const all = this.list();
    const found = all.find((item) => item.id === id);
    if (!found) {
      throw new AppError('Task folder not found.', { code: 'TASK_FOLDER_NOT_FOUND', statusCode: 404 });
    }
    for (const repo of found.repos) {
      await runGit(repo.sourcePath, ['worktree', 'remove', '--force', repo.worktreePath]).catch(() => undefined);
    }
    await fs.rm(found.folderPath, { recursive: true, force: true }).catch(() => undefined);
    if (found.projectId && !shouldUseMemoryOnly()) {
      await deleteOrArchiveProject(found.projectId, false).catch(() => undefined);
    }
    const db = openDb();
    if (!db) {
      memoryFolders.delete(id);
    } else {
      db.prepare('DELETE FROM task_folders WHERE id = ?').run(id);
    }
    return { deleted: true, id };
  },

  resetForTests(): void {
    memoryFolders.clear();
  },
};
