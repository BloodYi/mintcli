import express from 'express';
import type { Request, Response } from 'express';

import type { LLMProvider } from '@/shared/types.js';
import { AppError, asyncHandler, createApiSuccessResponse } from '@/shared/utils.js';

import { webhooksService, type WebhookFilterRule } from './webhooks.service.js';

type AuthedRequest = Request & { user?: { id?: number | string }; rawBody?: Buffer };

function requireUserId(req: Request): number {
  const id = Number((req as AuthedRequest).user?.id);
  if (!Number.isSafeInteger(id) || id < 1) {
    throw new AppError('Authentication required.', { code: 'AUTH_REQUIRED', statusCode: 401 });
  }
  return id;
}

/** Public webhook ingest router mounted at `/api/webhooks/ingest` (verified via HMAC secret). */
export const webhooksPublicRoutes = express.Router();

webhooksPublicRoutes.post(
  '/:webhookId',
  asyncHandler(async (req: Request, res: Response) => {
    const webhookId = String(req.params.webhookId || '').trim();
    const payload = req.body ?? {};
    const capturedRaw = (req as AuthedRequest).rawBody;
    const rawBody = capturedRaw ?? (typeof req.body === 'string' ? req.body : JSON.stringify(payload));
    const delivery = await webhooksService.ingest({
      webhookId,
      rawBody,
      payload,
      headers: req.headers,
    });
    res.status(delivery.status === 'triggered' ? 202 : 200).json(createApiSuccessResponse({ delivery }));
  }),
);

/** Authenticated owner router mounted at `/api/webhooks`. */
export const webhooksOwnerRoutes = express.Router();

webhooksOwnerRoutes.get(
  '/',
  asyncHandler(async (req: Request, res: Response) => {
    const userId = requireUserId(req);
    res.json(createApiSuccessResponse({
      webhooks: webhooksService.list(userId),
      deliveries: webhooksService.listDeliveries(userId, undefined, 25),
    }));
  }),
);

webhooksOwnerRoutes.post(
  '/',
  asyncHandler(async (req: Request, res: Response) => {
    const userId = requireUserId(req);
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const webhook = webhooksService.create({
      userId,
      name: String(body.name || ''),
      projectId: String(body.projectId || ''),
      provider: (typeof body.provider === 'string' ? body.provider : 'claude') as LLMProvider,
      model: typeof body.model === 'string' ? body.model : null,
      connectionId: typeof body.connectionId === 'string' ? body.connectionId : null,
      useWorktree: Boolean(body.useWorktree),
      worktreePrefix: typeof body.worktreePrefix === 'string' ? body.worktreePrefix : undefined,
      promptTemplate: String(body.promptTemplate || ''),
      dedupeKeyTemplate: typeof body.dedupeKeyTemplate === 'string' ? body.dedupeKeyTemplate : undefined,
      dedupeWindowSec: body.dedupeWindowSec !== undefined ? Number(body.dedupeWindowSec) : undefined,
      signatureHeader: typeof body.signatureHeader === 'string' ? body.signatureHeader : undefined,
      filters: Array.isArray(body.filters) ? (body.filters as WebhookFilterRule[]) : [],
      enabled: body.enabled !== false,
    });
    res.status(201).json(createApiSuccessResponse({ webhook }));
  }),
);

webhooksOwnerRoutes.put(
  '/:id',
  asyncHandler(async (req: Request, res: Response) => {
    const userId = requireUserId(req);
    const webhook = webhooksService.update(
      userId,
      String(req.params.id || ''),
      (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>,
    );
    res.json(createApiSuccessResponse({ webhook }));
  }),
);

webhooksOwnerRoutes.delete(
  '/:id',
  asyncHandler(async (req: Request, res: Response) => {
    const userId = requireUserId(req);
    const deleted = webhooksService.delete(userId, String(req.params.id || ''));
    res.json(createApiSuccessResponse({ deleted }));
  }),
);

webhooksOwnerRoutes.get(
  '/:id/deliveries',
  asyncHandler(async (req: Request, res: Response) => {
    const userId = requireUserId(req);
    res.json(createApiSuccessResponse({
      deliveries: webhooksService.listDeliveries(userId, String(req.params.id || ''), 30),
    }));
  }),
);

webhooksOwnerRoutes.post(
  '/:id/test',
  asyncHandler(async (req: Request, res: Response) => {
    const userId = requireUserId(req);
    const webhookId = String(req.params.id || '');
    const existing = webhooksService.getById(webhookId);
    if (!existing || existing.userId !== userId) {
      throw new AppError('Webhook not found.', { code: 'WEBHOOK_NOT_FOUND', statusCode: 404 });
    }
    const payload = (req.body && typeof req.body === 'object' && Object.keys(req.body).length > 0)
      ? req.body
      : { event: 'test', action: 'opened', message: 'Manual test event from mintcli UI', timestamp: new Date().toISOString() };
    const delivery = await webhooksService.ingest({
      webhookId,
      rawBody: JSON.stringify(payload),
      payload,
      headers: { 'x-mintcli-event': 'test', 'x-mintcli-delivery': `test-${Date.now()}` },
      skipSignatureCheck: true,
    });
    res.json(createApiSuccessResponse({ delivery }));
  }),
);
