import express from 'express';

import { asyncHandler, createApiSuccessResponse } from '@/shared/utils.js';

import { buildSandboxedHtmlDocument } from './html-render.service.js';

const router = express.Router();

router.post('/html-render', asyncHandler(async (req, res) => {
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const artifact = buildSandboxedHtmlDocument({
    title: typeof body.title === 'string' ? body.title : undefined,
    html: typeof body.html === 'string' ? body.html : '',
    height: body.height !== undefined ? Number(body.height) : undefined,
    projectPath: typeof body.projectPath === 'string' ? body.projectPath : null,
    localImages:
      body.localImages && typeof body.localImages === 'object' && !Array.isArray(body.localImages)
        ? (body.localImages as Record<string, string>)
        : undefined,
  });
  res.json(createApiSuccessResponse(artifact));
}));

export default router;
