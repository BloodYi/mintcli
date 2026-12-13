import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type Database from 'better-sqlite3';

import { getConnection } from '@/modules/database/index.js';
import { connectedClients, WS_OPEN_STATE } from '@/modules/websocket/index.js';

import { checkSharedCheckoutGuard, isLinkedGitWorktree } from './shared-checkout-guard.service.js';

const execFileAsync = promisify(execFile);

const SNAPSHOT_TIMEOUT_MS = 8_000;
const DIFF_TIMEOUT_MS = 15_000;
const MAX_DIFF_BUFFER = 8 * 1024 * 1024;
const MAX_TURNS_PER_SESSION = 30;
const TURN_REF_PREFIX = 'refs/mintcli/turns/';

export type TurnCheckpointFileStat = {
  path: string;
  additions: number;
  deletions: number;
  binary?: boolean;
};

export type TurnCheckpointSummary = {
  id: string;
  sessionId: string;
  projectPath: string;
  turnIndex: number;
  beforeTree: string;
  afterTree: string;
  files: TurnCheckpointFileStat[];
  totalAdditions: number;
  totalDeletions: number;
  createdAt: string;
};

export type TurnStartHandle = {
  sessionId: string;
  repoRoot: string;
  beforeTree: string;
  startedAt: number;
};

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS turn_checkpoints (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    project_path TEXT NOT NULL,
    turn_index INTEGER NOT NULL,
    before_tree TEXT NOT NULL,
    after_tree TEXT NOT NULL,
    files_json TEXT NOT NULL,
    total_additions INTEGER NOT NULL DEFAULT 0,
    total_deletions INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_turn_checkpoints_session ON turn_checkpoints(session_id, turn_index DESC);
`;

const initializedDbs = new WeakSet<Database.Database>();
const memoryCheckpoints: TurnCheckpointSummary[] = [];

function shouldUseMemoryOnly(): boolean {
  return process.env.NODE_ENV === 'test' && !process.env.DATABASE_PATH;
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

function sanitizeRefSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'session';
}

async function runGit(
  cwd: string,
  args: string[],
  options?: { env?: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    env: options?.env ?? process.env,
    timeout: options?.timeoutMs ?? SNAPSHOT_TIMEOUT_MS,
    maxBuffer: MAX_DIFF_BUFFER,
  });
  return stdout;
}

async function resolveGitRepoRoot(projectPath: string): Promise<string | null> {
  if (!projectPath) return null;
  try {
    const root = (await runGit(projectPath, ['rev-parse', '--show-toplevel'], { timeoutMs: 3000 })).trim();
    return root || null;
  } catch {
    return null;
  }
}

/**
 * Captures the complete working tree (tracked + non-ignored untracked files)
 * into a Git tree object using a temporary GIT_INDEX_FILE. Never mutates
 * the repository's real index, HEAD, working tree, or git stash.
 */
export async function captureWorkingTreeSnapshot(repoRoot: string): Promise<string | null> {
  const tmpIndex = path.join(os.tmpdir(), `mintcli-turn-idx-${process.pid}-${randomUUID()}`);
  const env = { ...process.env, GIT_INDEX_FILE: tmpIndex };
  try {
    // Seed temp index from HEAD if repo has commits, else start from an empty index.
    try {
      await runGit(repoRoot, ['read-tree', 'HEAD'], { env, timeoutMs: 3000 });
    } catch {
      // Unborn HEAD (no commits yet) is fine; git add -A builds the tree from scratch.
    }
    await runGit(repoRoot, ['add', '-A'], { env, timeoutMs: SNAPSHOT_TIMEOUT_MS });
    const treeHash = (await runGit(repoRoot, ['write-tree'], { env, timeoutMs: SNAPSHOT_TIMEOUT_MS })).trim();
    return /^[0-9a-f]{40,64}$/i.test(treeHash) ? treeHash : null;
  } catch {
    return null;
  } finally {
    await fs.rm(tmpIndex, { force: true }).catch(() => undefined);
  }
}

async function pinTurnTrees(
  repoRoot: string,
  sessionId: string,
  turnIndex: number,
  beforeTree: string,
  afterTree: string,
): Promise<void> {
  try {
    const safeSession = sanitizeRefSegment(sessionId);
    const beforeCommit = (
      await runGit(repoRoot, ['commit-tree', beforeTree, '-m', `mintcli turn ${turnIndex} before`])
    ).trim();
    const afterCommit = (
      await runGit(repoRoot, ['commit-tree', afterTree, '-p', beforeCommit, '-m', `mintcli turn ${turnIndex} after`])
    ).trim();
    const refName = `${TURN_REF_PREFIX}${safeSession}/${String(turnIndex).padStart(4, '0')}`;
    await runGit(repoRoot, ['update-ref', refName, afterCommit]);

    // Prune older turn refs beyond retention cap so .git/refs stays clean.
    const refsRaw = await runGit(repoRoot, [
      'for-each-ref',
      '--sort=-refname',
      '--format=%(refname)',
      `${TURN_REF_PREFIX}${safeSession}/`,
    ]);
    const refs = refsRaw.split('\n').map((line) => line.trim()).filter(Boolean);
    for (const staleRef of refs.slice(MAX_TURNS_PER_SESSION)) {
      await runGit(repoRoot, ['update-ref', '-d', staleRef]).catch(() => undefined);
    }
  } catch {
    // Pinning failure is non-fatal; loose objects remain valid until gc.
  }
}

export function parseGitNumstat(output: string): TurnCheckpointFileStat[] {
  const files: TurnCheckpointFileStat[] = [];
  for (const rawLine of output.split('\n')) {
    const line = rawLine.trimEnd();
    if (!line) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const [addRaw, delRaw, ...pathParts] = parts;
    const filePath = pathParts.join('\t');
    const binary = addRaw === '-' || delRaw === '-';
    files.push({
      path: filePath,
      additions: binary ? 0 : Number.parseInt(addRaw, 10) || 0,
      deletions: binary ? 0 : Number.parseInt(delRaw, 10) || 0,
      ...(binary ? { binary: true } : {}),
    });
  }
  return files;
}

export function splitUnifiedDiffByFile(unifiedDiff: string): Record<string, string> {
  const map: Record<string, string> = {};
  if (!unifiedDiff.trim()) return map;

  const chunks = unifiedDiff.split(/^diff --git /m);
  for (const chunk of chunks) {
    if (!chunk.trim()) continue;
    const fullChunk = `diff --git ${chunk}`;
    const headerLine = chunk.split('\n', 1)[0] ?? '';
    const match = headerLine.match(/^a\/(.+?) b\/(.+)$/);
    const filePath = match ? match[2] : headerLine.trim();
    if (filePath) {
      map[filePath] = fullChunk.trimEnd();
    }
  }
  return map;
}

function saveCheckpointRecord(record: TurnCheckpointSummary): void {
  const db = openDb();
  if (!db) {
    memoryCheckpoints.unshift(record);
    if (memoryCheckpoints.length > 200) {
      memoryCheckpoints.length = 200;
    }
    return;
  }

  db.prepare(`
    INSERT INTO turn_checkpoints (
      id, session_id, project_path, turn_index, before_tree, after_tree,
      files_json, total_additions, total_deletions, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    record.id,
    record.sessionId,
    record.projectPath,
    record.turnIndex,
    record.beforeTree,
    record.afterTree,
    JSON.stringify(record.files),
    record.totalAdditions,
    record.totalDeletions,
    record.createdAt,
  );

  // Prune older rows for this session beyond retention cap.
  db.prepare(`
    DELETE FROM turn_checkpoints
    WHERE session_id = ? AND id NOT IN (
      SELECT id FROM turn_checkpoints
      WHERE session_id = ?
      ORDER BY turn_index DESC
      LIMIT ?
    )
  `).run(record.sessionId, record.sessionId, MAX_TURNS_PER_SESSION);
}

function nextTurnIndex(sessionId: string): number {
  const db = openDb();
  if (!db) {
    const max = memoryCheckpoints
      .filter((item) => item.sessionId === sessionId)
      .reduce((acc, item) => Math.max(acc, item.turnIndex), 0);
    return max + 1;
  }
  const row = db
    .prepare('SELECT MAX(turn_index) AS maxIndex FROM turn_checkpoints WHERE session_id = ?')
    .get(sessionId) as { maxIndex: number | null } | undefined;
  return (row?.maxIndex ?? 0) + 1;
}

type TurnCheckpointRow = {
  id: string;
  session_id: string;
  project_path: string;
  turn_index: number;
  before_tree: string;
  after_tree: string;
  files_json: string;
  total_additions: number;
  total_deletions: number;
  created_at: string;
};

function rowToSummary(row: TurnCheckpointRow): TurnCheckpointSummary {
  let files: TurnCheckpointFileStat[] = [];
  try {
    const parsed = JSON.parse(row.files_json);
    if (Array.isArray(parsed)) files = parsed as TurnCheckpointFileStat[];
  } catch {
    files = [];
  }
  return {
    id: row.id,
    sessionId: row.session_id,
    projectPath: row.project_path,
    turnIndex: row.turn_index,
    beforeTree: row.before_tree,
    afterTree: row.after_tree,
    files,
    totalAdditions: row.total_additions,
    totalDeletions: row.total_deletions,
    createdAt: row.created_at,
  };
}

function broadcastTurnDiffReady(record: TurnCheckpointSummary): void {
  const frame = JSON.stringify({
    kind: 'turn_diff_ready',
    sessionId: record.sessionId,
    turnId: record.id,
    turnIndex: record.turnIndex,
    fileCount: record.files.length,
    timestamp: record.createdAt,
  });

  connectedClients.forEach((client) => {
    if (client.readyState !== WS_OPEN_STATE) return;
    try {
      client.send(frame);
    } catch {
      // Non-critical broadcast.
    }
  });
}

export type TurnRollbackSafety = {
  safe: boolean;
  level: 'isolated' | 'caution' | 'blocked';
  isLinkedWorktree: boolean;
  reasons: string[];
  activeSessionIds: string[];
  newerOtherSessionTurns: number;
};

export type TurnRollbackResult = {
  rolledBackTurnId: string;
  restoredFiles: string[];
  removedFiles: string[];
  backupTree: string | null;
  safety: TurnRollbackSafety;
};

export const turnCheckpointsService = {
  async captureTurnStart(sessionId: string, projectPath: string | undefined): Promise<TurnStartHandle | null> {
    if (!sessionId || !projectPath) return null;
    try {
      const repoRoot = await resolveGitRepoRoot(projectPath);
      if (!repoRoot) return null;
      const beforeTree = await captureWorkingTreeSnapshot(repoRoot);
      if (!beforeTree) return null;
      return {
        sessionId,
        repoRoot,
        beforeTree,
        startedAt: Date.now(),
      };
    } catch {
      return null;
    }
  },

  async captureTurnEnd(handle: TurnStartHandle | null): Promise<TurnCheckpointSummary | null> {
    if (!handle) return null;
    try {
      const afterTree = await captureWorkingTreeSnapshot(handle.repoRoot);
      if (!afterTree || afterTree === handle.beforeTree) {
        return null;
      }

      const numstatOutput = await runGit(
        handle.repoRoot,
        ['diff', '--numstat', handle.beforeTree, afterTree],
        { timeoutMs: DIFF_TIMEOUT_MS },
      );
      const files = parseGitNumstat(numstatOutput);
      if (files.length === 0) {
        return null;
      }

      const turnIndex = nextTurnIndex(handle.sessionId);
      await pinTurnTrees(handle.repoRoot, handle.sessionId, turnIndex, handle.beforeTree, afterTree);

      const record: TurnCheckpointSummary = {
        id: randomUUID(),
        sessionId: handle.sessionId,
        projectPath: handle.repoRoot,
        turnIndex,
        beforeTree: handle.beforeTree,
        afterTree,
        files,
        totalAdditions: files.reduce((sum, file) => sum + file.additions, 0),
        totalDeletions: files.reduce((sum, file) => sum + file.deletions, 0),
        createdAt: new Date().toISOString(),
      };

      saveCheckpointRecord(record);
      broadcastTurnDiffReady(record);
      return record;
    } catch {
      return null;
    }
  },

  listTurns(sessionId: string, projectPath?: string): TurnCheckpointSummary[] {
    if (!sessionId) return [];
    const db = openDb();
    if (!db) {
      return memoryCheckpoints.filter(
        (item) => item.sessionId === sessionId && (!projectPath || item.projectPath === projectPath),
      );
    }
    const rows = db
      .prepare(
        `SELECT id, session_id, project_path, turn_index, before_tree, after_tree,
                files_json, total_additions, total_deletions, created_at
         FROM turn_checkpoints
         WHERE session_id = ?
         ORDER BY turn_index DESC
         LIMIT ?`,
      )
      .all(sessionId, MAX_TURNS_PER_SESSION) as TurnCheckpointRow[];
    return rows.map(rowToSummary);
  },

  getTurnById(turnId: string): TurnCheckpointSummary | null {
    const db = openDb();
    if (!db) {
      return memoryCheckpoints.find((item) => item.id === turnId) ?? null;
    }
    const row = db
      .prepare(
        `SELECT id, session_id, project_path, turn_index, before_tree, after_tree,
                files_json, total_additions, total_deletions, created_at
         FROM turn_checkpoints
         WHERE id = ?`,
      )
      .get(turnId) as TurnCheckpointRow | undefined;
    return row ? rowToSummary(row) : null;
  },

  async readTurnDiff(
    repoPath: string,
    turnId: string,
    fileFilter?: string,
  ): Promise<{ turn: TurnCheckpointSummary; diffs: Record<string, string>; fullDiff: string } | null> {
    const turn = this.getTurnById(turnId);
    if (!turn) return null;

    const repoRoot = (await resolveGitRepoRoot(repoPath)) || turn.projectPath;
    const args = ['diff', turn.beforeTree, turn.afterTree];
    if (fileFilter && fileFilter.trim()) {
      args.push('--', fileFilter.trim());
    }

    const fullDiff = await runGit(repoRoot, args, { timeoutMs: DIFF_TIMEOUT_MS });
    return {
      turn,
      diffs: splitUnifiedDiffByFile(fullDiff),
      fullDiff,
    };
  },

  async assessRollbackSafety(repoPath: string, turnId: string): Promise<TurnRollbackSafety | null> {
    const turn = this.getTurnById(turnId);
    if (!turn) return null;
    const repoRoot = (await resolveGitRepoRoot(repoPath)) || turn.projectPath;
    const [linked, guard] = await Promise.all([
      isLinkedGitWorktree(repoRoot),
      checkSharedCheckoutGuard(repoRoot),
    ]);

    const reasons: string[] = [];
    if (guard.busy) {
      reasons.push(
        `当前工作区有 ${guard.activeSessions.length} 个正在运行的会话（${guard.activeSessions.map((s) => s.title).join(', ')}），回滚可能覆盖运行中的修改。`,
      );
    }

    let newerOtherSessionTurns = 0;
    const db = openDb();
    if (db) {
      const row = db
        .prepare(
          `SELECT COUNT(*) AS count FROM turn_checkpoints
           WHERE project_path = ? AND session_id != ? AND created_at > ?`,
        )
        .get(repoRoot, turn.sessionId, turn.createdAt) as { count?: number } | undefined;
      newerOtherSessionTurns = Number(row?.count) || 0;
    } else {
      newerOtherSessionTurns = memoryCheckpoints.filter(
        (item) => item.projectPath === repoRoot && item.sessionId !== turn.sessionId && item.createdAt > turn.createdAt,
      ).length;
    }

    if (!linked) {
      reasons.push('当前位于共享主工作区而非独立 Worktree，回滚会影响同目录下的其它会话。');
    }
    if (newerOtherSessionTurns > 0) {
      reasons.push(`同目录下另有 ${newerOtherSessionTurns} 轮来自其它会话的较新改动。`);
    }

    const level: TurnRollbackSafety['level'] = guard.busy
      ? 'blocked'
      : (!linked || newerOtherSessionTurns > 0)
        ? 'caution'
        : 'isolated';

    return {
      safe: level === 'isolated',
      level,
      isLinkedWorktree: linked,
      reasons,
      activeSessionIds: guard.activeSessions.map((s) => s.sessionId),
      newerOtherSessionTurns,
    };
  },

  async rollbackTurn(
    repoPath: string,
    turnId: string,
    options?: { files?: string[]; force?: boolean },
  ): Promise<TurnRollbackResult> {
    const turn = this.getTurnById(turnId);
    if (!turn) {
      throw new Error('Turn checkpoint not found');
    }
    const repoRoot = (await resolveGitRepoRoot(repoPath)) || turn.projectPath;
    const safety = await this.assessRollbackSafety(repoRoot, turnId);
    if (!safety) {
      throw new Error('Turn checkpoint not found');
    }
    if (safety.level === 'blocked' && !options?.force) {
      const err = new Error(safety.reasons[0] || 'Checkout is busy with an active run.') as Error & {
        code?: string;
        statusCode?: number;
        safety?: TurnRollbackSafety;
      };
      err.code = 'ROLLBACK_BLOCKED_BUSY';
      err.statusCode = 409;
      err.safety = safety;
      throw err;
    }

    // Snapshot current state before restoring so the rollback itself can be audited or reversed.
    const backupTree = await captureWorkingTreeSnapshot(repoRoot);

    const requestedSet = Array.isArray(options?.files) && options.files.length > 0
      ? new Set(options.files.map((item) => item.trim()).filter(Boolean))
      : null;

    const targetPaths = turn.files
      .map((entry) => entry.path)
      .filter((filePath) => !requestedSet || requestedSet.has(filePath));

    const restoredFiles: string[] = [];
    const removedFiles: string[] = [];

    const realRepoRoot = await fs.realpath(repoRoot);
    for (const relPath of targetPaths) {
      const normalizedRel = path.normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, '');
      const gitRel = normalizedRel.replace(/\\/g, '/').replace(/^\.\//, '');
      const absPath = path.resolve(repoRoot, normalizedRel);
      if (!absPath.startsWith(`${repoRoot}${path.sep}`) && absPath !== repoRoot) {
        continue;
      }

      // Check whether this path existed in `beforeTree`.
      const lsBefore = await runGit(repoRoot, ['ls-tree', '-r', '--name-only', turn.beforeTree, '--', gitRel], {
        timeoutMs: 4_000,
      }).catch(() => '');

      if (lsBefore.trim()) {
        // Restore exact blob content from `beforeTree` directly to working tree without mutating HEAD/index.
        const blob = await execFileAsync('git', ['show', `${turn.beforeTree}:${gitRel}`], {
          cwd: repoRoot,
          encoding: 'buffer',
          maxBuffer: MAX_DIFF_BUFFER,
          timeout: DIFF_TIMEOUT_MS,
        });
        await fs.mkdir(path.dirname(absPath), { recursive: true });
        const realParent = await fs.realpath(path.dirname(absPath));
        if (realParent !== realRepoRoot && !realParent.startsWith(`${realRepoRoot}${path.sep}`)) {
          continue;
        }
        const existingStat = await fs.lstat(absPath).catch(() => null);
        if (existingStat?.isSymbolicLink()) {
          await fs.unlink(absPath);
        }
        await fs.writeFile(absPath, blob.stdout);
        restoredFiles.push(gitRel);
      } else {
        // File was added during this turn; remove it from working tree.
        const existingStat = await fs.lstat(absPath).catch(() => null);
        if (existingStat) {
          const realParent = await fs.realpath(path.dirname(absPath)).catch(() => null);
          if (realParent && (realParent === realRepoRoot || realParent.startsWith(`${realRepoRoot}${path.sep}`))) {
            await fs.rm(absPath, { force: true }).catch(() => undefined);
            removedFiles.push(gitRel);
          }
        }
      }
    }

    // Record rollback checkpoint when changes occurred so user can see/undo the rollback in Turn Diffs.
    if (backupTree && (restoredFiles.length > 0 || removedFiles.length > 0)) {
      const afterRollbackTree = await captureWorkingTreeSnapshot(repoRoot);
      if (afterRollbackTree && afterRollbackTree !== backupTree) {
        const numstatOutput = await runGit(repoRoot, ['diff', '--numstat', backupTree, afterRollbackTree], {
          timeoutMs: DIFF_TIMEOUT_MS,
        }).catch(() => '');
        const files = parseGitNumstat(numstatOutput);
        if (files.length > 0) {
          const turnIndex = nextTurnIndex(turn.sessionId);
          await pinTurnTrees(repoRoot, turn.sessionId, turnIndex, backupTree, afterRollbackTree);
          const rollbackRecord: TurnCheckpointSummary = {
            id: randomUUID(),
            sessionId: turn.sessionId,
            projectPath: repoRoot,
            turnIndex,
            beforeTree: backupTree,
            afterTree: afterRollbackTree,
            files,
            totalAdditions: files.reduce((sum, f) => sum + f.additions, 0),
            totalDeletions: files.reduce((sum, f) => sum + f.deletions, 0),
            createdAt: new Date().toISOString(),
          };
          saveCheckpointRecord(rollbackRecord);
          broadcastTurnDiffReady(rollbackRecord);
        }
      }
    }

    return {
      rolledBackTurnId: turn.id,
      restoredFiles,
      removedFiles,
      backupTree,
      safety,
    };
  },

  resetForTests(): void {
    memoryCheckpoints.length = 0;
  },
};
