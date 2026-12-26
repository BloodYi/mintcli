import type { Router } from 'express';

import { readErrorMessage, readQueryString } from '@/shared/utils.js';

import { checkpoint } from './checkpoints.service.js';
import type { createGitRepositoryService } from './git-repository.service.js';
import { checkSharedCheckoutGuard } from './shared-checkout-guard.service.js';
import { turnCheckpointsService } from './turn-checkpoints.service.js';

/** Registers the checkpoint routes: saved states, what each turn changed, and taking a turn back. Used by git.routes.ts. */
export function registerGitCheckpointRoutes(router: Router, git: ReturnType<typeof createGitRepositoryService>): void {
  const { getActualProjectPath } = git;

  // Get Git status for a project; parsing is isolated in git-parsing.service.ts.
  router.post('/checkpoints', async (req, res) => {
    const { project, action, id } = req.body ?? {};
    if (typeof project !== 'string' || typeof action !== 'string' || (id !== undefined && typeof id !== 'string')) {
      return res.status(400).json({ error: '参数无效' });
    }
    try {
      res.json(await checkpoint(await getActualProjectPath(project), action, id));
    } catch (error) {
      res.status(409).json({ error: error instanceof Error ? error.message : 'Git 操作失败' });
    }
  });

  // List automatic per-turn diffs captured for a session without touching HEAD or git stash.
  router.get('/turn-diffs', async (req, res) => {
    const project = readQueryString(req.query.project);
    const sessionId = readQueryString(req.query.sessionId);
    if (!project || !sessionId) {
      return res.status(400).json({ error: 'project and sessionId are required' });
    }
    try {
      const projectPath = await getActualProjectPath(project);
      const turns = turnCheckpointsService.listTurns(sessionId);
      res.json({ projectPath, turns });
    } catch (error) {
      res.status(500).json({ error: readErrorMessage(error) });
    }
  });

  // Fetch unified diff for a specific captured turn (optionally filtered to one file).
  router.get('/turn-diff', async (req, res) => {
    const project = readQueryString(req.query.project);
    const turnId = readQueryString(req.query.turnId);
    const file = readQueryString(req.query.file);
    if (!project || !turnId) {
      return res.status(400).json({ error: 'project and turnId are required' });
    }
    try {
      const projectPath = await getActualProjectPath(project);
      const result = await turnCheckpointsService.readTurnDiff(projectPath, turnId, file || undefined);
      if (!result) {
        return res.status(404).json({ error: 'Turn checkpoint not found' });
      }
      res.json(result);
    } catch (error) {
      res.status(500).json({ error: readErrorMessage(error) });
    }
  });

  // Shared checkout guard inspection: checks whether an agent run is actively modifying this git checkout.
  router.get('/checkout-guard', async (req, res) => {
    const project = readQueryString(req.query.project);
    const ignoreSessionId = readQueryString(req.query.ignoreSessionId) || undefined;
    if (!project) {
      return res.status(400).json({ error: 'Project id is required' });
    }
    try {
      const projectPath = await getActualProjectPath(project);
      const guard = await checkSharedCheckoutGuard(projectPath, ignoreSessionId);
      res.json(guard);
    } catch (error) {
      res.status(500).json({ error: readErrorMessage(error) });
    }
  });

  // Assess rollback safety for a turn checkpoint.
  router.get('/turn-rollback-safety', async (req, res) => {
    const project = readQueryString(req.query.project);
    const turnId = readQueryString(req.query.turnId);
    if (!project || !turnId) {
      return res.status(400).json({ error: 'project and turnId are required' });
    }
    try {
      const projectPath = await getActualProjectPath(project);
      const safety = await turnCheckpointsService.assessRollbackSafety(projectPath, turnId);
      if (!safety) {
        return res.status(404).json({ error: 'Turn checkpoint not found' });
      }
      res.json({ safety });
    } catch (error) {
      res.status(500).json({ error: readErrorMessage(error) });
    }
  });

  // Safely roll back files from a captured turn checkpoint (optionally scoped to selected files).
  router.post('/turn-rollback', async (req, res) => {
    const { project, turnId, files, force = false } = req.body ?? {};
    if (!project || !turnId) {
      return res.status(400).json({ error: 'project and turnId are required' });
    }
    try {
      const projectPath = await getActualProjectPath(String(project));
      const result = await turnCheckpointsService.rollbackTurn(projectPath, String(turnId), {
        files: Array.isArray(files) ? files.map(String) : undefined,
        force: Boolean(force),
      });
      res.json({ success: true, ...result });
    } catch (error) {
      const err = error as Error & { code?: string; statusCode?: number; safety?: unknown };
      if (err.statusCode === 409) {
        return res.status(409).json({
          error: err.message,
          code: err.code || 'ROLLBACK_BLOCKED_BUSY',
          safety: err.safety,
        });
      }
      res.status(500).json({ error: readErrorMessage(error) });
    }
  });

}
