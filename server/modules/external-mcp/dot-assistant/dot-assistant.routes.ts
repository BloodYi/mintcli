import express, { type Request, type Response } from 'express';

import { authenticateToken } from '@/modules/auth/index.js';
import { asyncHandler, createApiSuccessResponse } from '@/shared/utils.js';

import { resolveCanonicalOrigin } from '../oauth/oauth.routes.js';
import { dotAssistantService } from './dot-assistant.service.js';
import type { DotWorkspaceContext } from './dot-assistant.types.js';

type AuthReq = Request & { user?: { id?: number | string; userId?: number | string } };

/**
 * Authenticated owner routes for the built-in Dot Assistant drawer (`/api/external-mcp/dot-assistant`).
 * Lets the user chat directly with GPT inside mintcli and execute `mintcli_*` control tools live.
 */
export function createDotAssistantRouter() {
  const router = express.Router();
  router.use(authenticateToken);

  router.get('/state', asyncHandler(async (req: AuthReq, res: Response) => {
    const userId = req.user?.id ?? req.user?.userId ?? null;
    const origin = resolveCanonicalOrigin(req);
    const data = await dotAssistantService.getState(userId, origin);
    res.json(createApiSuccessResponse(data));
  }));

  router.get('/models', asyncHandler(async (req: AuthReq, res: Response) => {
    const connectionId = typeof req.query.connectionId === 'string' ? req.query.connectionId : undefined;
    const data = await dotAssistantService.listModelsForConnection(connectionId);
    res.json(createApiSuccessResponse(data));
  }));

  router.put('/config', asyncHandler(async (req: AuthReq, res: Response) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const updated = await dotAssistantService.updateConfig(body);
    res.json(createApiSuccessResponse({ config: updated }));
  }));

  router.post('/clear', asyncHandler(async (req: AuthReq, res: Response) => {
    const userId = req.user?.id ?? req.user?.userId ?? null;
    dotAssistantService.clearHistory(userId);
    res.json(createApiSuccessResponse({ cleared: true }));
  }));

  router.post('/abort', asyncHandler(async (req: AuthReq, res: Response) => {
    const userId = req.user?.id ?? req.user?.userId ?? null;
    const aborted = dotAssistantService.abortActiveTurn(userId);
    res.json(createApiSuccessResponse({ aborted }));
  }));

  router.post('/chat', async (req: AuthReq, res: Response) => {
    const userId = req.user?.id ?? req.user?.userId ?? null;
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const message = typeof body.message === 'string' ? body.message : '';
    const context = (body.context && typeof body.context === 'object'
      ? body.context
      : undefined) as DotWorkspaceContext | undefined;
    const connectionId = typeof body.connectionId === 'string' ? body.connectionId : undefined;
    const model = typeof body.model === 'string' ? body.model : undefined;

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const controller = new AbortController();
    req.on('close', () => {
      if (!res.writableEnded) {
        controller.abort();
      }
    });

    let emittedError = false;
    const emit = (event: Record<string, unknown>) => {
      if (res.writableEnded) return;
      if (event.type === 'error') emittedError = true;
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    };

    try {
      await dotAssistantService.streamChat({
        userId,
        message,
        context,
        connectionId,
        model,
        signal: controller.signal,
        onEvent: emit,
      });
    } catch (error) {
      if (!res.writableEnded && !emittedError) {
        const errMsg = error instanceof Error ? error.message : 'Dot 请求失败';
        emit({ type: 'error', message: errMsg });
      }
    } finally {
      if (!res.writableEnded) {
        res.write('data: [DONE]\n\n');
        res.end();
      }
    }
  });

  return router;
}
