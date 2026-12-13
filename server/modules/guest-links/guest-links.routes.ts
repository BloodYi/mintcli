import express from 'express';

import { asyncHandler, createApiSuccessResponse } from '@/shared/utils.js';

import { guestLinksService } from './guest-links.service.js';

type AuthReq = express.Request & { user?: { id?: number | string; userId?: number | string } };

/** Authenticated owner routes mounted at `/api/guest-links`. */
export const guestLinksOwnerRoutes = (() => {
  const router = express.Router();

  router.get('/session/:sessionId', asyncHandler(async (req, res) => {
    const sessionId = String(req.params.sessionId || '').trim();
    res.json(createApiSuccessResponse({
      links: guestLinksService.listLinksForSession(sessionId),
      proposals: guestLinksService.listProposalsForSession(sessionId),
    }));
  }));

  router.post('/', asyncHandler(async (req, res) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const link = guestLinksService.createLink({
      sessionId: typeof body.sessionId === 'string' ? body.sessionId : '',
      ttlHours: body.ttlHours !== undefined ? Number(body.ttlHours) : 24,
      allowProposals: body.allowProposals !== false,
    });
    res.status(201).json(createApiSuccessResponse({ link }));
  }));

  router.delete('/:token', asyncHandler(async (req, res) => {
    const revoked = guestLinksService.revokeLink(String(req.params.token || ''));
    res.json(createApiSuccessResponse({ revoked }));
  }));

  router.post('/proposals/:proposalId/approve', asyncHandler(async (req: AuthReq, res) => {
    const proposal = await guestLinksService.resolveProposal(
      String(req.params.proposalId || ''),
      'approved',
      req.user?.id ?? req.user?.userId ?? null,
    );
    res.json(createApiSuccessResponse({ proposal }));
  }));

  router.post('/proposals/:proposalId/reject', asyncHandler(async (req: AuthReq, res) => {
    const proposal = await guestLinksService.resolveProposal(
      String(req.params.proposalId || ''),
      'rejected',
      req.user?.id ?? req.user?.userId ?? null,
    );
    res.json(createApiSuccessResponse({ proposal }));
  }));

  return router;
})();

/** Public unauthenticated guest viewer routes mounted at `/api/guest`. */
export const guestPublicRoutes = (() => {
  const router = express.Router();

  router.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  router.get('/:token', asyncHandler(async (req, res) => {
    const data = await guestLinksService.getGuestViewPayload(String(req.params.token || ''));
    res.json(createApiSuccessResponse(data));
  }));

  router.post('/:token/propose', asyncHandler(async (req, res) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const proposal = guestLinksService.submitProposal(String(req.params.token || ''), {
      guestName: typeof body.guestName === 'string' ? body.guestName : 'Guest',
      message: typeof body.message === 'string' ? body.message : '',
    });
    res.status(201).json(createApiSuccessResponse({ proposal }));
  }));

  return router;
})();
