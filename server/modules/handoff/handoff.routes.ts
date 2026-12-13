import express from 'express';

import type { LLMProvider } from '@/shared/types.js';
import { AppError, asyncHandler, createApiSuccessResponse } from '@/shared/utils.js';

import { contextHandoffService } from './context-handoff.service.js';

const router = express.Router();

type RequestWithUser = express.Request & {
  user?: { id?: string | number; userId?: string | number };
};

router.post('/preview', asyncHandler(async (req, res) => {
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const sourceSessionId = typeof body.sourceSessionId === 'string' ? body.sourceSessionId.trim() : '';
  const targetProvider = typeof body.targetProvider === 'string' ? body.targetProvider.trim() : '';
  if (!sourceSessionId || !targetProvider) {
    throw new AppError('sourceSessionId and targetProvider are required.', {
      code: 'HANDOFF_INVALID_INPUT',
      statusCode: 400,
    });
  }
  const bundle = await contextHandoffService.previewHandoff({
    sourceSessionId,
    targetProvider: targetProvider as LLMProvider,
    tokenBudget: body.tokenBudget !== undefined ? Number(body.tokenBudget) : undefined,
    nextPrompt: typeof body.nextPrompt === 'string' ? body.nextPrompt : undefined,
  });
  res.json(createApiSuccessResponse(bundle));
}));

router.post('/execute', asyncHandler(async (req: RequestWithUser, res) => {
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const sourceSessionId = typeof body.sourceSessionId === 'string' ? body.sourceSessionId.trim() : '';
  const targetProvider = typeof body.targetProvider === 'string' ? body.targetProvider.trim() : '';
  const targetConnectionId = typeof body.targetConnectionId === 'string' ? body.targetConnectionId.trim() : '';
  if (!sourceSessionId || (!targetProvider && !targetConnectionId)) {
    throw new AppError('sourceSessionId and targetProvider (or targetConnectionId) are required.', {
      code: 'HANDOFF_INVALID_INPUT',
      statusCode: 400,
    });
  }
  const result = await contextHandoffService.executeHandoff({
    sourceSessionId,
    targetProvider: (targetProvider || 'codex') as LLMProvider,
    targetConnectionId: targetConnectionId || undefined,
    targetModel: typeof body.targetModel === 'string' ? body.targetModel : undefined,
    targetEffort: typeof body.targetEffort === 'string' ? body.targetEffort : undefined,
    permissionMode: typeof body.permissionMode === 'string' ? body.permissionMode : undefined,
    tokenBudget: body.tokenBudget !== undefined ? Number(body.tokenBudget) : undefined,
    nextPrompt: typeof body.nextPrompt === 'string' ? body.nextPrompt : undefined,
    userId: req.user?.id ?? req.user?.userId ?? null,
    dispatchNow: body.dispatchNow !== false,
  });
  res.status(201).json(createApiSuccessResponse(result));
}));

router.get('/lineage/:sessionId', asyncHandler(async (req, res) => {
  const sessionId = String(req.params.sessionId || '').trim();
  const lineage = contextHandoffService.getLineage(sessionId);
  res.json(createApiSuccessResponse(lineage));
}));

export default router;
