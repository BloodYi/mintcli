import express from 'express';
import type { Request, Response } from 'express';

import { diagnostics } from '@/modules/cli/index.js';
import { getDatabasePath } from '@/modules/database/index.js';
import { providerRuntimeService } from '@/modules/providers/index.js';
import { scheduledMessagesService } from '@/modules/scheduled-messages/services/scheduled-messages.service.js';
import { idleCompactionService } from '@/modules/scheduled-messages/services/idle-compaction.service.js';
import { goalLoopService } from '@/modules/scheduled-messages/services/goal-loop.service.js';
import { quotaAutoContinueService } from '@/modules/scheduled-messages/services/quota-auto-continue.service.js';
import { usageLimitRecoveryService } from '@/modules/scheduled-messages/services/usage-limit-recovery.service.js';
import { restartContinuationService } from '@/modules/scheduled-messages/services/restart-continuation.service.js';
import { backgroundCompactionService } from '@/modules/scheduled-messages/services/background-compaction.service.js';
import { AppError, asyncHandler, createApiSuccessResponse } from '@/shared/utils.js';

type AuthenticatedRequest = Request & { user?: { id?: number | string } };

function readUserId(request: Request): number {
  const userId = Number((request as AuthenticatedRequest).user?.id);
  if (!Number.isInteger(userId)) {
    throw new AppError('Authenticated user is required.', {
      code: 'USER_REQUIRED',
      statusCode: 401,
    });
  }
  return userId;
}

function readString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new AppError(`${field} is required.`, {
      code: 'INVALID_REQUEST_BODY',
      statusCode: 400,
    });
  }
  return value;
}

const router = express.Router();

router.get(
  '/',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId : '';
    const userId = readUserId(req);
    res.json(createApiSuccessResponse(
      sessionId
        ? scheduledMessagesService.listForSession(userId, sessionId)
        : scheduledMessagesService.listPending(userId),
    ));
  }),
);

router.post(
  '/',
  asyncHandler(async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const result = scheduledMessagesService.schedule({
      userId: readUserId(req),
      sessionId: readString(body.sessionId, 'sessionId'),
      content: readString(body.content, 'content'),
      options: body.options,
      scheduledFor: readString(body.scheduledFor, 'scheduledFor'),
    });
    res.status(201).json(createApiSuccessResponse(result));
  }),
);

router.get('/diagnostics', asyncHandler(async (_req: Request, res: Response) => {
  res.json({ checks: diagnostics(getDatabasePath()) });
}));

router.get('/history', asyncHandler(async (req: Request, res: Response) => {
  res.json(createApiSuccessResponse(scheduledMessagesService.history(readUserId(req))));
}));

router.get('/usage-limit-recovery/:sessionId', asyncHandler(async (req: Request, res: Response) => {
  const state = usageLimitRecoveryService.getSessionRecoveryState(
    readUserId(req),
    readString(req.params.sessionId, 'sessionId'),
  );
  res.json(createApiSuccessResponse(state));
}));

router.post('/usage-limit-recovery', asyncHandler(async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const userId = readUserId(req);
  const sessionId = readString(body.sessionId, 'sessionId');
  const mode = readString(body.mode, 'mode');

  if (mode === 'auto_resume') {
    const resetAt = readString(body.resetAt, 'resetAt');
    const result = usageLimitRecoveryService.armAutoResume({
      userId,
      sessionId,
      resetAt,
      prompt: typeof body.prompt === 'string' ? body.prompt : undefined,
      options: body.options && typeof body.options === 'object' && !Array.isArray(body.options)
        ? (body.options as Record<string, unknown>)
        : undefined,
      runKey: typeof body.runKey === 'string' ? body.runKey : undefined,
      failedAtMs: typeof body.failedAtMs === 'number' ? body.failedAtMs : undefined,
    });
    res.status(result.deduplicated ? 200 : 201).json(createApiSuccessResponse(result));
    return;
  }

  if (mode === 'snooze') {
    const resetAt = readString(body.resetAt, 'resetAt');
    const snooze = usageLimitRecoveryService.snoozeUntilReset({
      userId,
      sessionId,
      resetAt,
      reason: typeof body.reason === 'string' ? body.reason : undefined,
    });
    res.json(createApiSuccessResponse({ snooze }));
    return;
  }

  if (mode === 'clear_snooze') {
    const cleared = usageLimitRecoveryService.clearSnooze(userId, sessionId);
    res.json(createApiSuccessResponse({ cleared }));
    return;
  }

  throw new AppError('mode must be "auto_resume", "snooze", or "clear_snooze".', {
    code: 'INVALID_RECOVERY_MODE',
    statusCode: 400,
  });
}));

router.get('/idle-compaction/config', asyncHandler(async (_req: Request, res: Response) => {
  res.json(createApiSuccessResponse(idleCompactionService.getConfig()));
}));

router.put('/idle-compaction/config', asyncHandler(async (req: Request, res: Response) => {
  const updated = idleCompactionService.updateConfig((req.body ?? {}) as Record<string, unknown>);
  res.json(createApiSuccessResponse(updated));
}));

router.get('/idle-compaction/session/:sessionId', asyncHandler(async (req: Request, res: Response) => {
  const hint = idleCompactionService.getSessionHint(
    readString(req.params.sessionId, 'sessionId'),
    providerRuntimeService,
  );
  res.json(createApiSuccessResponse(hint));
}));

router.get('/restart-continuation/config', asyncHandler(async (_req: Request, res: Response) => {
  res.json(createApiSuccessResponse(restartContinuationService.getConfig()));
}));

router.put('/restart-continuation/config', asyncHandler(async (req: Request, res: Response) => {
  const updated = restartContinuationService.updateConfig((req.body ?? {}) as Record<string, unknown>);
  res.json(createApiSuccessResponse(updated));
}));

router.get('/restart-continuation/history', asyncHandler(async (_req: Request, res: Response) => {
  res.json(createApiSuccessResponse({
    records: restartContinuationService.listRecent(30),
    recoverable: restartContinuationService.listRecoverable(),
  }));
}));

router.post('/restart-continuation/:sessionId/resume', asyncHandler(async (req: Request, res: Response) => {
  const record = await restartContinuationService.manualResume(
    readString(req.params.sessionId, 'sessionId'),
    readUserId(req),
  );
  res.json(createApiSuccessResponse({ record }));
}));

router.post('/restart-continuation/:sessionId/dismiss', asyncHandler(async (req: Request, res: Response) => {
  const record = restartContinuationService.dismiss(readString(req.params.sessionId, 'sessionId'));
  res.json(createApiSuccessResponse({ record }));
}));

router.get('/background-compaction/config', asyncHandler(async (_req: Request, res: Response) => {
  res.json(createApiSuccessResponse(backgroundCompactionService.getConfig()));
}));

router.put('/background-compaction/config', asyncHandler(async (req: Request, res: Response) => {
  const updated = backgroundCompactionService.updateConfig((req.body ?? {}) as Record<string, unknown>);
  res.json(createApiSuccessResponse(updated));
}));

router.get('/background-compaction/session/:sessionId', asyncHandler(async (req: Request, res: Response) => {
  const compaction = backgroundCompactionService.getSessionState(
    readString(req.params.sessionId, 'sessionId'),
  );
  res.json(createApiSuccessResponse({ compaction }));
}));

router.post('/background-compaction/session/:sessionId/prepare', asyncHandler(async (req: Request, res: Response) => {
  const compaction = await backgroundCompactionService.prepareForSession(
    readString(req.params.sessionId, 'sessionId'),
  );
  res.json(createApiSuccessResponse({ compaction }));
}));

router.post('/background-compaction/session/:sessionId/apply', asyncHandler(async (req: Request, res: Response) => {
  const compaction = await backgroundCompactionService.applyForSession(
    readString(req.params.sessionId, 'sessionId'),
    readUserId(req),
  );
  res.json(createApiSuccessResponse({ compaction }));
}));

router.get('/goals/:sessionId', asyncHandler(async (req: Request, res: Response) => {
  const sessionId = readString(req.params.sessionId, 'sessionId');
  res.json(createApiSuccessResponse({ goal: goalLoopService.getGoal(sessionId) }));
}));

router.post('/goals/:sessionId', asyncHandler(async (req: Request, res: Response) => {
  const sessionId = readString(req.params.sessionId, 'sessionId');
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const action = typeof body.action === 'string' ? body.action.trim().toLowerCase() : 'set';
  if (action === 'pause') {
    res.json(createApiSuccessResponse({ goal: goalLoopService.pauseGoal(sessionId) }));
    return;
  }
  if (action === 'resume') {
    res.json(createApiSuccessResponse({ goal: goalLoopService.resumeGoal(sessionId) }));
    return;
  }
  if (action === 'clear') {
    goalLoopService.clearGoal(sessionId);
    res.json(createApiSuccessResponse({ goal: null }));
    return;
  }
  const criteria = readString(body.criteria, 'criteria');
  const goal = goalLoopService.setGoal({
    sessionId,
    criteria,
    maxIterations: body.maxIterations !== undefined ? Number(body.maxIterations) : undefined,
    userId: readUserId(req),
  });
  res.status(201).json(createApiSuccessResponse({ goal }));
}));

router.get('/quota-auto-continue/:sessionId', asyncHandler(async (req: Request, res: Response) => {
  const sessionId = readString(req.params.sessionId, 'sessionId');
  const refreshQuota = req.query.refresh === '1' || req.query.refresh === 'true';
  const connectionId = typeof req.query.connectionId === 'string' && req.query.connectionId.trim()
    ? req.query.connectionId.trim()
    : undefined;
  const view = await quotaAutoContinueService.getSessionView(sessionId, {
    refreshQuota,
    connectionId,
    userId: readUserId(req),
  });
  res.json(createApiSuccessResponse(view));
}));

router.post('/quota-auto-continue/:sessionId', asyncHandler(async (req: Request, res: Response) => {
  const sessionId = readString(req.params.sessionId, 'sessionId');
  const userId = readUserId(req);
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const action = typeof body.action === 'string' ? body.action.trim().toLowerCase() : 'enable';

  if (action === 'enable') {
    const state = await quotaAutoContinueService.enable({
      sessionId,
      userId,
      connectionId: typeof body.connectionId === 'string' ? body.connectionId : undefined,
      resetAt: typeof body.resetAt === 'string' ? body.resetAt : undefined,
      customPrompt: typeof body.customPrompt === 'string' ? body.customPrompt : undefined,
      waitForNextReset: body.waitForNextReset === true,
    });
    res.json(createApiSuccessResponse({ state }));
    return;
  }

  if (action === 'disable') {
    const state = quotaAutoContinueService.disable(sessionId);
    res.json(createApiSuccessResponse({ state }));
    return;
  }

  if (action === 'check_now') {
    const state = await quotaAutoContinueService.handleScheduledWakeup(sessionId, { manual: true });
    res.json(createApiSuccessResponse({ state }));
    return;
  }

  if (action === 'dismiss') {
    quotaAutoContinueService.dismiss(sessionId);
    res.json(createApiSuccessResponse({ state: null }));
    return;
  }

  throw new AppError('action must be "enable", "disable", "check_now", or "dismiss".', {
    code: 'INVALID_AUTO_CONTINUE_ACTION',
    statusCode: 400,
  });
}));

router.post('/:id/retry', asyncHandler(async (req: Request, res: Response) => {
  scheduledMessagesService.retry(readUserId(req), readString(req.params.id, 'id'),
    req.body?.content === undefined ? undefined : readString(req.body.content, 'content'));
  res.json(createApiSuccessResponse({ retried: true }));
}));

router.delete(
  '/:id',
  asyncHandler(async (req: Request, res: Response) => {
    scheduledMessagesService.cancel(readUserId(req), readString(req.params.id, 'id'));
    res.json(createApiSuccessResponse({ cancelled: true }));
  }),
);

export default router;
