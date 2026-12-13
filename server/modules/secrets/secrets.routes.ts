import express from 'express';

import { AppError, asyncHandler, createApiSuccessResponse } from '@/shared/utils.js';

import { secretRequestsService } from './secret-requests.service.js';

const router = express.Router();

router.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

router.get('/pending/:sessionId', asyncHandler(async (req, res) => {
  const sessionId = String(req.params.sessionId || '').trim();
  const requests = secretRequestsService.listPendingForSession(sessionId);
  res.json(createApiSuccessResponse({ requests }));
}));

router.post('/:requestId/submit', asyncHandler(async (req, res) => {
  const requestId = String(req.params.requestId || '').trim();
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const value = typeof body.value === 'string' ? body.value : '';
  if (!value) {
    throw new AppError('Secret value is required.', { code: 'SECRET_VALUE_REQUIRED', statusCode: 400 });
  }
  const result = secretRequestsService.submitSecret(requestId, value);
  res.json(createApiSuccessResponse(result));
}));

router.post('/:requestId/cancel', asyncHandler(async (req, res) => {
  const requestId = String(req.params.requestId || '').trim();
  const cancelled = secretRequestsService.cancelSecret(requestId, 'Cancelled by user.');
  res.json(createApiSuccessResponse({ cancelled }));
}));

export default router;
