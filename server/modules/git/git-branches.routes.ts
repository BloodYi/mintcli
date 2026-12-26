import type { Response, Router } from 'express';

import { AppError, readErrorMessage, readQueryString } from '@/shared/utils.js';

import { getBranchDiffForFile, listBranchDiffFiles } from './git-branch-diff.service.js';
import { deleteLocalBranch } from './git-branch.service.js';
import {
  normalizeRepositoryRelativeFilePath,
  stripDiffHeaders,
  validateBranchName,
  validateFilePath,
  type createGitRepositoryService,
} from './git-repository.service.js';
import { checkSharedCheckoutGuard } from './shared-checkout-guard.service.js';

// Shared error shaping for the two compare routes: service AppErrors (unknown
// ref, no merge base) keep their status/code; anything else follows the
// module's GET convention of a 200 with `error`/`details`.
function sendBranchDiffError(res: Response, error: unknown, context: string) {
  if (error instanceof AppError) {
    return res.status(error.statusCode).json({ error: error.message, code: error.code, details: error.details });
  }
  console.error(`Git ${context} error:`, error);
  res.json({ error: 'Git operation failed', details: readErrorMessage(error) });
}

/** Registers the branch routes: list, compare with a base, switch, create and delete. Used by git.routes.ts. */
export function registerGitBranchRoutes(router: Router, git: ReturnType<typeof createGitRepositoryService>): void {
  const { fs, spawnAsync, getActualProjectPath, validateGitRepository, getRepositoryRootPath } = git;

  // Get list of branches
  router.get('/branches', async (req, res) => {
    const project = readQueryString(req.query.project);

    if (!project) {
      return res.status(400).json({ error: 'Project id is required' });
    }

    try {
      const projectPath = await getActualProjectPath(project);
    
      // Validate git repository
      await validateGitRepository(projectPath);
    
      // Get all branches
      const { stdout } = await spawnAsync('git', ['branch', '-a'], { cwd: projectPath });

      const rawLines = stdout
        .split('\n')
        .map(b => b.trim())
        .filter(b => b && !b.includes('->'));

      // Local branches (may start with '* ' for current)
      const localBranches = rawLines
        .filter(b => !b.startsWith('remotes/'))
        .map(b => (b.startsWith('* ') ? b.substring(2) : b));

      // Remote branches — strip 'remotes/<remote>/' prefix
      const remoteBranches = rawLines
        .filter(b => b.startsWith('remotes/'))
        .map(b => b.replace(/^remotes\/[^/]+\//, ''))
        .filter(name => !localBranches.includes(name)); // skip if already a local branch

      // Backward-compat flat list (local + unique remotes, deduplicated)
      const branches = [...localBranches, ...remoteBranches]
        .filter((b, i, arr) => arr.indexOf(b) === i);

      // Full remote-tracking names (`origin/main`) for callers that need an
      // unambiguous ref, e.g. the Compare tab's base selector.
      const remoteRefs = rawLines
        .filter(b => b.startsWith('remotes/'))
        .map(b => b.replace(/^remotes\//, ''));

      res.json({ branches, localBranches, remoteBranches, remoteRefs });
    } catch (error) {
      if (!(error instanceof AppError && error.code === 'NOT_A_GIT_REPOSITORY')) {
        console.error('Git branches error:', error);
      }
      res.json({ error: readErrorMessage(error) });
    }
  });

  // List files the working copy changed relative to the merge base with `base`
  router.get('/branch-diff', async (req, res) => {
    const project = readQueryString(req.query.project);
    const base = readQueryString(req.query.base);

    if (!project || !base) {
      return res.status(400).json({ error: 'Project id and base branch are required' });
    }

    try {
      validateBranchName(base);
    } catch (error) {
      return res.status(400).json({ error: readErrorMessage(error) });
    }

    try {
      const projectPath = await getActualProjectPath(project);
      await validateGitRepository(projectPath);
      // Run from the repository root so untracked paths are root-relative like
      // everything else the panel shows, even for projects nested in a repo.
      const repositoryRootPath = await getRepositoryRootPath(projectPath);
      const result = await listBranchDiffFiles({
        projectPath: repositoryRootPath,
        base,
        runCommand: spawnAsync,
      });
      res.json(result);
    } catch (error) {
      sendBranchDiffError(res, error, 'branch diff');
    }
  });

  // Diff of one file between the merge base with `base` and the working copy.
  // `oldPath` is the pre-rename path of an `R` entry from `/branch-diff`.
  router.get('/branch-diff/file', async (req, res) => {
    const project = readQueryString(req.query.project);
    const base = readQueryString(req.query.base);
    const file = readQueryString(req.query.file);
    const oldPathRaw = req.query.oldPath;
    const oldPath = oldPathRaw === undefined ? undefined : readQueryString(oldPathRaw);

    if (!project || !base || !file) {
      return res.status(400).json({ error: 'Project id, base branch and file path are required' });
    }

    try {
      validateBranchName(base);
      validateFilePath(file);
      if (oldPath !== undefined) {
        validateFilePath(oldPath);
      }
    } catch (error) {
      return res.status(400).json({ error: readErrorMessage(error) });
    }

    try {
      const projectPath = await getActualProjectPath(project);
      await validateGitRepository(projectPath);

      // `/branch-diff` already reports repository-root-relative paths, and
      // compare files need not appear in `git status` (committed-only changes),
      // so the status-based resolver is skipped: its bare-filename fallback
      // could remap e.g. `README.md` onto a changed `docs/README.md`.
      const repositoryRootPath = await getRepositoryRootPath(projectPath);
      const repositoryRelativeFilePath = normalizeRepositoryRelativeFilePath(file);
      validateFilePath(repositoryRelativeFilePath, repositoryRootPath);
      const repositoryRelativeOldPath = oldPath === undefined ? undefined : normalizeRepositoryRelativeFilePath(oldPath);
      if (repositoryRelativeOldPath !== undefined) {
        validateFilePath(repositoryRelativeOldPath, repositoryRootPath);
      }

      const diff = await getBranchDiffForFile({
        projectPath: repositoryRootPath,
        base,
        file: repositoryRelativeFilePath,
        oldPath: repositoryRelativeOldPath,
        runCommand: spawnAsync,
        readFile: (absolutePath) => fs.readFile(absolutePath, 'utf-8'),
      });
      res.json({ diff: stripDiffHeaders(diff) });
    } catch (error) {
      sendBranchDiffError(res, error, 'branch diff file');
    }
  });

  // Checkout branch
  router.post('/checkout', async (req, res) => {
    const { project, branch, force = false } = req.body;

    if (!project || !branch) {
      return res.status(400).json({ error: 'Project id and branch are required' });
    }

    try {
      const projectPath = await getActualProjectPath(project);
      if (!force) {
        const guard = await checkSharedCheckoutGuard(projectPath);
        if (guard.busy) {
          return res.status(409).json({
            error: `当前工作区有正在运行的会话（${guard.activeSessions.map((s) => s.title).join(', ')}），切分支会干扰运行中的 Agent。建议使用独立 Worktree 或确认强制切换。`,
            code: 'SHARED_CHECKOUT_BUSY',
            activeSessions: guard.activeSessions,
          });
        }
      }

      // Checkout the branch
      validateBranchName(branch);
      const { stdout } = await spawnAsync('git', ['checkout', branch, '--'], { cwd: projectPath });

      res.json({ success: true, output: stdout });
    } catch (error) {
      console.error('Git checkout error:', error);
      res.status(500).json({ error: readErrorMessage(error) });
    }
  });

  // Create new branch
  router.post('/create-branch', async (req, res) => {
    const { project, branch, force = false } = req.body;

    if (!project || !branch) {
      return res.status(400).json({ error: 'Project id and branch name are required' });
    }

    try {
      const projectPath = await getActualProjectPath(project);
      if (!force) {
        const guard = await checkSharedCheckoutGuard(projectPath);
        if (guard.busy) {
          return res.status(409).json({
            error: `当前工作区有正在运行的会话（${guard.activeSessions.map((s) => s.title).join(', ')}），建议先改用 Worktree 新建分支或等待完成。`,
            code: 'SHARED_CHECKOUT_BUSY',
            activeSessions: guard.activeSessions,
          });
        }
      }

      // Create and checkout new branch
      validateBranchName(branch);
      const { stdout } = await spawnAsync('git', ['checkout', '-b', branch], { cwd: projectPath });

      res.json({ success: true, output: stdout });
    } catch (error) {
      console.error('Git create branch error:', error);
      res.status(500).json({ error: readErrorMessage(error) });
    }
  });

  // Delete a local branch
  router.post('/delete-branch', async (req, res) => {
    const { project, branch, force = false } = req.body;

    if (!project || !branch) {
      return res.status(400).json({ error: 'Project id and branch name are required' });
    }

    if (typeof force !== 'boolean') {
      return res.status(400).json({ error: 'force must be a boolean' });
    }

    try {
      const projectPath = await getActualProjectPath(project);
      await validateGitRepository(projectPath);
      validateBranchName(branch);
      const stdout = await deleteLocalBranch({
        projectPath,
        branch,
        force,
        runCommand: spawnAsync,
      });
      res.json({ success: true, output: stdout });
    } catch (error) {
      console.error('Git delete branch error:', error);
      if (error instanceof AppError) {
        return res.status(error.statusCode).json({ error: error.message });
      }
      res.status(500).json({ error: readErrorMessage(error) });
    }
  });

}
