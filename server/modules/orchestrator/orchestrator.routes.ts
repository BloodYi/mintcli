import express from 'express';

import type { LLMProvider } from '@/shared/types.js';
import { AppError, asyncHandler, createApiSuccessResponse } from '@/shared/utils.js';

import { orchestratorService } from './orchestrator.service.js';

const router = express.Router();

type RequestWithUser = express.Request & {
  user?: { id?: string | number; userId?: string | number };
};

function readUserId(req: RequestWithUser): string | number | null {
  return req.user?.id ?? req.user?.userId ?? null;
}

router.get('/config', asyncHandler(async (_req, res) => {
  const config = orchestratorService.getConfig();
  const capabilities = await orchestratorService.getCapabilities();
  res.json(createApiSuccessResponse({ config, capabilities }));
}));

router.put('/config', asyncHandler(async (req, res) => {
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const updated = orchestratorService.updateConfig({
    ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
    ...(body.maxConcurrencyPerParent !== undefined
      ? { maxConcurrencyPerParent: Number(body.maxConcurrencyPerParent) }
      : {}),
    ...(body.maxDepth !== undefined ? { maxDepth: Number(body.maxDepth) } : {}),
    ...(body.defaultWaitTimeoutSec !== undefined
      ? { defaultWaitTimeoutSec: Number(body.defaultWaitTimeoutSec) }
      : {}),
    ...(typeof body.autoCleanupWorktrees === 'boolean'
      ? { autoCleanupWorktrees: body.autoCleanupWorktrees }
      : {}),
    ...(typeof body.autoWakeParentOnQuestion === 'boolean'
      ? { autoWakeParentOnQuestion: body.autoWakeParentOnQuestion }
      : {}),
  });
  res.json(createApiSuccessResponse({ config: updated }));
}));

router.get('/capabilities', asyncHandler(async (_req, res) => {
  const capabilities = await orchestratorService.getCapabilities();
  res.json(createApiSuccessResponse(capabilities));
}));

router.get('/relations', asyncHandler(async (req, res) => {
  const limit = req.query.limit !== undefined ? Number(req.query.limit) : 200;
  const relations = orchestratorService.listParentChildRelations(
    Number.isFinite(limit) ? limit : 200,
  );
  res.json(createApiSuccessResponse({ relations }));
}));

router.get('/sessions/:sessionId/tasks', asyncHandler(async (req, res) => {
  const sessionId = String(req.params.sessionId || '').trim();
  if (!sessionId) {
    throw new AppError('sessionId is required.', { code: 'SESSION_ID_REQUIRED', statusCode: 400 });
  }
  const payload = orchestratorService.getSessionTasksPayload(sessionId);
  res.json(createApiSuccessResponse(payload));
}));

router.post('/tasks', asyncHandler(async (req: RequestWithUser, res) => {
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const parentSessionId = typeof body.parentSessionId === 'string' ? body.parentSessionId.trim() : '';
  if (!parentSessionId) {
    throw new AppError('parentSessionId is required.', { code: 'SESSION_ID_REQUIRED', statusCode: 400 });
  }
  const parentPermissionMode = typeof body.parentPermissionMode === 'string' ? body.parentPermissionMode : 'default';
  const scope = orchestratorService.buildUiScopeForSession(parentSessionId, readUserId(req), parentPermissionMode);
  const result = await orchestratorService.delegateTask(scope, {
    provider: typeof body.provider === 'string' && body.provider.trim()
      ? (body.provider.trim() as LLMProvider | 'api')
      : undefined,
    connectionId: typeof body.connectionId === 'string' ? body.connectionId : undefined,
    task: String(body.task || ''),
    title: typeof body.title === 'string' ? body.title : undefined,
    model: typeof body.model === 'string' ? body.model : undefined,
    effort: typeof body.effort === 'string' ? body.effort : undefined,
    role: typeof body.role === 'string' ? body.role : undefined,
    isolation: body.isolation === 'worktree' ? 'worktree' : 'shared',
    mode: body.mode === 'wait' ? 'wait' : 'async',
    permissionMode: typeof body.permissionMode === 'string' ? body.permissionMode : undefined,
  });
  res.status(201).json(createApiSuccessResponse(result));
}));

router.post('/tasks/:taskId/send', asyncHandler(async (req: RequestWithUser, res) => {
  const taskId = String(req.params.taskId || '').trim();
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const message = typeof body.message === 'string' ? body.message.trim() : '';
  if (!message) {
    throw new AppError('message is required.', { code: 'MESSAGE_REQUIRED', statusCode: 400 });
  }
  const status = await orchestratorService.getTaskStatus(taskId);
  const scope = orchestratorService.buildUiScopeForSession(
    status.task.parentSessionId,
    readUserId(req),
    status.task.permissionMode,
  );
  const result = await orchestratorService.sendToTask(scope, {
    taskId,
    message,
    mode: 'async',
  });
  res.json(createApiSuccessResponse(result));
}));

router.post('/tasks/:taskId/cancel', asyncHandler(async (req, res) => {
  const taskId = String(req.params.taskId || '').trim();
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const task = await orchestratorService.cancelTask(taskId, {
    reason: typeof body.reason === 'string' ? body.reason : 'Cancelled by user.',
  });
  res.json(createApiSuccessResponse({ task }));
}));

router.post('/tasks/:taskId/answer-question', asyncHandler(async (req, res) => {
  const taskId = String(req.params.taskId || '').trim();
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const result = orchestratorService.answerChildQuestion(null, {
    taskId,
    requestId: String(body.requestId || ''),
    answers:
      body.answers && typeof body.answers === 'object' && !Array.isArray(body.answers)
        ? (body.answers as Record<string, string>)
        : undefined,
    answerText: typeof body.answerText === 'string' ? body.answerText : undefined,
    allow: typeof body.allow === 'boolean' ? body.allow : true,
    message: typeof body.message === 'string' ? body.message : undefined,
  });
  res.json(createApiSuccessResponse(result));
}));

router.post('/sync-mcp', asyncHandler(async (req, res) => {
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const register = body.register !== false;
  const results = await orchestratorService.syncExternalProviderMcp(register);
  res.json(createApiSuccessResponse({ register, results }));
}));

router.post('/multi-launch', asyncHandler(async (req: RequestWithUser, res) => {
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const projectPath = typeof body.projectPath === 'string' ? body.projectPath.trim() : '';
  const prompt = typeof body.prompt === 'string' ? body.prompt : '';
  const rawTargets = Array.isArray(body.targets) ? body.targets : [];
  const targets = rawTargets
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((item) => ({
      provider: typeof item.provider === 'string' && item.provider.trim()
        ? (item.provider.trim() as LLMProvider | 'api')
        : undefined,
      connectionId: typeof item.connectionId === 'string' ? item.connectionId : undefined,
      model: typeof item.model === 'string' ? item.model : undefined,
      effort: typeof item.effort === 'string' ? item.effort : undefined,
      permissionMode: typeof item.permissionMode === 'string' ? item.permissionMode : undefined,
    }));

  const result = await orchestratorService.multiLaunch({
    projectPath,
    prompt,
    userId: readUserId(req),
    isolation: body.isolation === 'worktree' ? 'worktree' : 'shared',
    targets,
  });
  res.status(201).json(createApiSuccessResponse(result));
}));

export default router;
