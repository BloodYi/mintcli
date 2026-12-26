import type { Router } from 'express';

import { readErrorMessage, readQueryString } from '@/shared/utils.js';

import { parseGitLogWithStats } from './git-parsing.service.js';
import type { createGitRepositoryService } from './git-repository.service.js';

const COMMIT_DIFF_CHARACTER_LIMIT = 500_000;

// Fields are joined with the ASCII unit separator so pipes (or anything else
// typed into a commit subject) cannot break parsing.
const GIT_LOG_PRETTY_FORMAT = '%H%x1f%P%x1f%D%x1f%an%x1f%ae%x1f%ad%x1f%s';

// Input validation helpers (defense-in-depth)
function validateCommitRef(commit: string): string {
  // Reject leading hyphens (git option injection) and '..' ranges (bulk history dump)
  if (
    typeof commit !== 'string'
    || !commit
    || commit.startsWith('-')
    || commit.includes('..')
    || !/^[a-zA-Z0-9._~^{}@/-]+$/.test(commit)
  ) {
    throw new Error('Invalid commit reference');
  }
  return commit;
}

/** Registers the history routes: the commit graph and the diff of one commit. Used by git.routes.ts. */
export function registerGitHistoryRoutes(router: Router, git: ReturnType<typeof createGitRepositoryService>): void {
  const { spawnAsync, getActualProjectPath, validateGitRepository } = git;

  // Get recent commits (across all branches, in graph order)
  router.get('/commits', async (req, res) => {
    const project = readQueryString(req.query.project);
    const limit = req.query.limit ?? 10;

    if (!project) {
      return res.status(400).json({ error: 'Project id is required' });
    }

    try {
      const projectPath = await getActualProjectPath(project);
      await validateGitRepository(projectPath);
      const parsedLimit = Number.parseInt(String(limit), 10);
      const safeLimit = Number.isFinite(parsedLimit) && parsedLimit > 0
        ? Math.min(parsedLimit, 100)
        : 10;

      // Branches/remotes/tags (not --all, which would drag in refs/stash) with
      // `--topo-order` guarantee children appear before their parents across
      // every branch, which the frontend lane-assignment relies on.
      // `--shortstat` replaces the previous per-commit `git show --stat` calls.
      const { stdout } = await spawnAsync(
        'git',
        [
          'log',
          '--branches',
          '--remotes',
          '--tags',
          '--topo-order',
          '--shortstat',
          `--pretty=format:${GIT_LOG_PRETTY_FORMAT}`,
          '--date=iso-strict',
          '-n', String(safeLimit)
        ],
        { cwd: projectPath },
      );

      res.json({ commits: parseGitLogWithStats(stdout) });
    } catch (error) {
      console.error('Git commits error:', error);
      res.json({ error: readErrorMessage(error) });
    }
  });

  // Get diff for a specific commit
  router.get('/commit-diff', async (req, res) => {
    const project = readQueryString(req.query.project);
    const commit = readQueryString(req.query.commit);

    if (!project || !commit) {
      return res.status(400).json({ error: 'Project id and commit hash are required' });
    }

    try {
      const projectPath = await getActualProjectPath(project);

      // Validate commit reference (defense-in-depth)
      validateCommitRef(commit);

      // Get diff for the commit (--end-of-options blocks git flag injection)
      const { stdout } = await spawnAsync(
        'git', ['show', '--end-of-options', commit],
        { cwd: projectPath }
      );

      const isTruncated = stdout.length > COMMIT_DIFF_CHARACTER_LIMIT;
      const diff = isTruncated
        ? `${stdout.slice(0, COMMIT_DIFF_CHARACTER_LIMIT)}\n\n... Diff truncated to keep the UI responsive ...`
        : stdout;

      res.json({ diff, isTruncated });
    } catch (error) {
      console.error('Git commit diff error:', error);
      res.json({ error: readErrorMessage(error) });
    }
  });

}
