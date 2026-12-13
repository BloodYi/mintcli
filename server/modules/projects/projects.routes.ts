import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import express from 'express';

import { createProject, updateProjectDisplayName } from '@/modules/projects/services/project-management.service.js';
import { createProjectCloneRouter } from '@/modules/projects/project-clone.routes.js';
import { createPendingCloneRequests } from '@/modules/projects/services/project-clone-request.service.js';
import { startCloneProject } from '@/modules/projects/services/project-clone.service.js';
import { getProjectTaskMaster } from '@/modules/projects/services/projects-has-taskmaster.service.js';
import { AppError, asyncHandler, createApiSuccessResponse, getPrimaryWorkspaceRoot, validateWorkspacePath } from '@/shared/utils.js';

const execFileAsync = promisify(execFile);
import { getArchivedProjectsWithSessions, getProjectSessionsPage, getProjectsWithSessions } from '@/modules/projects/services/projects-with-sessions-fetch.service.js';
import { deleteOrArchiveProject, restoreArchivedProject } from '@/modules/projects/services/project-delete.service.js';
import { applyLegacyStarredProjectIds, toggleProjectStar } from '@/modules/projects/services/project-star.service.js';
import { projectsDb } from '@/modules/database/index.js';
import { resolveProjectFavicon } from '@/modules/projects/project-favicon.service.js';

/**
 * How long a posted clone request waits for its progress stream to be opened.
 * The client opens the stream as soon as the POST resolves, so this only has
 * to outlast a slow round trip.
 */
const PENDING_CLONE_REQUEST_TTL_MS = 60_000;

const router = express.Router();

function readQueryStringValue(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }

  if (Array.isArray(value) && typeof value[0] === 'string') {
    return value[0];
  }

  return '';
}

function readOptionalNumericQueryValue(value: unknown): number | null {
  const rawValue = readQueryStringValue(value).trim();
  if (!rawValue) {
    return null;
  }

  const parsedValue = Number.parseInt(rawValue, 10);
  return Number.isNaN(parsedValue) ? null : parsedValue;
}

function parseNonNegativeIntQuery(value: unknown, name: string, fallback: number): number {
  const rawValue = readQueryStringValue(value).trim();
  if (!rawValue) {
    return fallback;
  }

  const parsedValue = Number.parseInt(rawValue, 10);
  if (Number.isNaN(parsedValue) || parsedValue < 0) {
    throw new AppError(`${name} must be a non-negative integer`, {
      code: 'INVALID_QUERY_PARAMETER',
      statusCode: 400,
    });
  }

  return parsedValue;
}

router.get(
  '/',
  asyncHandler(async (req, res) => {
    const skipSynchronization =
      readQueryStringValue(req.query.skipSynchronization).trim() === '1' ||
      readQueryStringValue(req.query.skipSync).trim() === '1';
    const sessionsLimit = readOptionalNumericQueryValue(req.query.sessionsLimit) ?? undefined;
    const sessionsOffset = readOptionalNumericQueryValue(req.query.sessionsOffset) ?? undefined;
    const projects = await getProjectsWithSessions({
      userId: Number((req as express.Request & { user?: { id?: number | string } }).user?.id),
      skipSynchronization,
      sessionsLimit,
      sessionsOffset,
    });
    res.json(projects);
  }),
);

router.get(
  '/archived',
  asyncHandler(async (_req, res) => {
    const projects = await getArchivedProjectsWithSessions();
    res.json(createApiSuccessResponse({ projects }));
  }),
);

router.get(
  '/:projectId/sessions',
  asyncHandler(async (req, res) => {
    const projectId = typeof req.params.projectId === 'string' ? req.params.projectId : '';
    const limit = parseNonNegativeIntQuery(req.query.limit, 'limit', 20);
    const offset = parseNonNegativeIntQuery(req.query.offset, 'offset', 0);
    const userId = Number((req as express.Request & { user?: { id?: number | string } }).user?.id);
    const sessionsPage = await getProjectSessionsPage(projectId, { limit, offset, userId });
    res.json(sessionsPage);
  }),
);

router.post(
  '/create-project',
  asyncHandler(async (req, res) => {
    const requestBody = req.body as Record<string, unknown>;
    const projectPath = typeof requestBody.path === 'string' ? requestBody.path : '';
    const customName = typeof requestBody.customName === 'string' ? requestBody.customName : null;

    if (requestBody.workspaceType !== undefined) {
      throw new AppError('workspaceType is no longer supported. Use the single create-project flow.', {
        code: 'LEGACY_WORKSPACE_TYPE_UNSUPPORTED',
        statusCode: 400,
      });
    }

    if (requestBody.githubUrl || requestBody.githubTokenId || requestBody.newGithubToken) {
      throw new AppError('Repository cloning is not supported on create-project', {
        code: 'CLONE_NOT_SUPPORTED_ON_CREATE_PROJECT',
        statusCode: 400,
        details: 'Use /api/projects/clone for cloning workflows',
      });
    }

    const projectCreationResult = await createProject({
      projectPath,
      customName,
    });

    res.json({
      success: true,
      project: projectCreationResult.project,
      message:
        projectCreationResult.outcome === 'reactivated_archived'
          ? 'Archived project path reused successfully'
          : 'Project created successfully',
    });
  }),
);

/**
 * Creates a lightweight project-less Scratch workspace under
 * `~/.mintcli/scratch/<YYYY-MM-DD>-<slug>` so users can start chatting
 * immediately and optionally promote it to a full git project later.
 */
router.post(
  '/scratch',
  asyncHandler(async (req, res) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const rawName = typeof body.name === 'string' ? body.name.trim() : '';
    const datePrefix = new Date().toISOString().slice(0, 10);
    const slug = (rawName || `scratch-${Math.random().toString(36).slice(2, 7)}`)
      .toLowerCase()
      .replace(/[^a-z0-9一-龥_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'chat';
    const scratchRoot = path.join(getPrimaryWorkspaceRoot(), '.mintcli-scratch');
    const dirName = `${datePrefix}-${slug}`;
    let scratchPath = path.join(scratchRoot, dirName);
    let suffix = 1;
    while (fs.existsSync(scratchPath)) {
      scratchPath = path.join(scratchRoot, `${dirName}-${suffix}`);
      suffix += 1;
    }
    fs.mkdirSync(scratchPath, { recursive: true });
    const displayName = rawName ? `Scratch: ${rawName}` : `Scratch (${dirName})`;
    let created;
    try {
      created = await createProject({
        projectPath: scratchPath,
        customName: displayName,
      });
    } catch (error) {
      fs.rmSync(scratchPath, { recursive: true, force: true });
      throw error;
    }
    res.status(201).json({
      success: true,
      project: created.project,
      scratchPath,
      isScratch: true,
    });
  }),
);

/**
 * Promotes a Scratch workspace into a real Git-tracked project (runs `git init`
 * and optionally renames the project display name).
 */
router.post(
  '/scratch/promote',
  asyncHandler(async (req, res) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const projectId = typeof body.projectId === 'string' ? body.projectId.trim() : '';
    const requestedPath = typeof body.projectPath === 'string' ? body.projectPath.trim() : '';
    const projectPath = (projectId ? projectsDb.getProjectPathById(projectId) : null) || requestedPath;
    const displayName = typeof body.displayName === 'string' ? body.displayName.trim() : '';
    if (!projectPath || !fs.existsSync(projectPath)) {
      throw new AppError('Valid projectPath is required to promote scratch workspace.', {
        code: 'INVALID_SCRATCH_PATH',
        statusCode: 400,
      });
    }
    const validation = await validateWorkspacePath(projectPath);
    if (!validation.valid || !validation.resolvedPath) {
      throw new AppError(validation.error || 'Scratch workspace path is outside allowed workspace roots.', {
        code: 'INVALID_SCRATCH_PATH',
        statusCode: 403,
      });
    }
    const safeProjectPath = validation.resolvedPath;
    let gitInitialized = false;
    if (!fs.existsSync(path.join(safeProjectPath, '.git'))) {
      await execFileAsync('git', ['init'], { cwd: safeProjectPath, timeout: 15_000 });
      gitInitialized = true;
    }
    if (projectId && displayName) {
      updateProjectDisplayName(projectId, displayName);
    }
    res.json(createApiSuccessResponse({
      projectId,
      projectPath: safeProjectPath,
      displayName: displayName || undefined,
      gitInitialized,
    }));
  }),
);

/**
 * One-time (or idempotent) migration: apply legacy `localStorage` starred projectIds to the DB, then clear client storage.
 */
router.post(
  '/migrate-legacy-stars',
  asyncHandler(async (req, res) => {
    const projectIds = Array.isArray((req.body as { projectIds?: unknown })?.projectIds)
      ? ((req.body as { projectIds: unknown[] }).projectIds as unknown[]).map((x) => String(x))
      : [];
    const { updated } = applyLegacyStarredProjectIds(projectIds);
    res.json({ success: true, updated });
  }),
);

router.use(
  createProjectCloneRouter({
    startCloneProject,
    pendingCloneRequests: createPendingCloneRequests(PENDING_CLONE_REQUEST_TTL_MS),
  }),
);

router.get(
  '/:projectId/taskmaster',
  asyncHandler(async (req, res) => {
    const projectId = typeof req.params.projectId === 'string' ? req.params.projectId : '';
    const taskMasterDetails = await getProjectTaskMaster(projectId);
    res.json(taskMasterDetails);
  }),
);

router.get(
  '/:projectId/favicon',
  asyncHandler(async (req, res) => {
    const projectId = typeof req.params.projectId === 'string' ? req.params.projectId : '';
    const projectPath = projectsDb.getProjectPathById(projectId);
    if (!projectPath) {
      res.status(204).end();
      return;
    }
    const favicon = resolveProjectFavicon(projectPath);
    if (!favicon) {
      res.status(204).end();
      return;
    }
    res.setHeader('Content-Type', favicon.mimeType);
    res.setHeader('Cache-Control', 'private, max-age=600');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
    res.sendFile(favicon.filePath);
  }),
);

router.put('/:projectId/rename', (req, res) => {
  try {
    const projectId = typeof req.params.projectId === 'string' ? req.params.projectId : '';
    const { displayName } = req.body as { displayName?: unknown };
    updateProjectDisplayName(projectId, displayName);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to rename project' });
  }
});

router.post(
  '/:projectId/toggle-star',
  asyncHandler(async (req, res) => {
    const projectId = typeof req.params.projectId === 'string' ? req.params.projectId : '';
    const { isStarred } = toggleProjectStar(projectId);
    res.json({ success: true, isStarred });
  }),
);

router.post(
  '/:projectId/restore',
  asyncHandler(async (req, res) => {
    const projectId = typeof req.params.projectId === 'string' ? req.params.projectId : '';
    restoreArchivedProject(projectId);
    res.json(createApiSuccessResponse({ projectId, isArchived: false }));
  }),
);

/**
 * - `force` not set / false: archive project in DB only (`isArchived` = 1; hidden from active list).
 * - `force=true`: remove DB row, delete session rows for that path, remove all `*.jsonl` under the Claude project dir.
 */
router.delete(
  '/:projectId',
  asyncHandler(async (req, res) => {
    const projectId = typeof req.params.projectId === 'string' ? req.params.projectId : '';
    const force = req.query.force === 'true';
    await deleteOrArchiveProject(projectId, force);
    res.json({ success: true });
  }),
);

export default router;
