import express from 'express';

import { AppError, asyncHandler, createApiSuccessResponse } from '@/shared/utils.js';

import { acpClientService } from './acp-client.service.js';
import { acpRegistryService } from './acp-registry.service.js';

const router = express.Router();

router.get('/agents', asyncHandler(async (req, res) => {
  const probe = req.query.probe !== '0';
  const agents = acpRegistryService.listAgents({ probe });
  const runs = acpClientService.listRuns();
  const pendingPermissions = acpClientService.listPendingPermissions();
  res.json(createApiSuccessResponse({ agents, runs, pendingPermissions }));
}));

router.post('/agents', asyncHandler(async (req, res) => {
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const agent = acpRegistryService.upsertAgent({
    id: typeof body.id === 'string' ? body.id : undefined,
    name: typeof body.name === 'string' ? body.name : '',
    command: typeof body.command === 'string' ? body.command : '',
    args: Array.isArray(body.args) ? body.args.map(String) : undefined,
    env: body.env && typeof body.env === 'object' && !Array.isArray(body.env)
      ? (body.env as Record<string, string>)
      : undefined,
    description: typeof body.description === 'string' ? body.description : undefined,
    enabled: typeof body.enabled === 'boolean' ? body.enabled : true,
  });
  res.status(201).json(createApiSuccessResponse({ agent }));
}));

router.delete('/agents/:agentId', asyncHandler(async (req, res) => {
  const removed = acpRegistryService.removeAgent(String(req.params.agentId || ''));
  res.json(createApiSuccessResponse({ removed }));
}));

router.post('/run', asyncHandler(async (req, res) => {
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const agentId = typeof body.agentId === 'string' ? body.agentId.trim() : '';
  const cwd = typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : process.cwd();
  const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
  if (!agentId || !prompt) {
    throw new AppError('agentId and prompt are required.', { code: 'ACP_RUN_INVALID', statusCode: 400 });
  }
  const run = await acpClientService.runAgent({
    agentId,
    cwd,
    prompt,
    autoApprovePermissions: body.autoApprovePermissions === true,
    timeoutSec: body.timeoutSec !== undefined ? Number(body.timeoutSec) : undefined,
  });
  res.json(createApiSuccessResponse({ run }));
}));

router.post('/runs/:runId/cancel', asyncHandler(async (req, res) => {
  const cancelled = acpClientService.cancelRun(String(req.params.runId || ''));
  res.json(createApiSuccessResponse({ cancelled }));
}));

router.post('/permissions/:requestId', asyncHandler(async (req, res) => {
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const resolved = acpClientService.resolvePermission(String(req.params.requestId || ''), {
    allow: body.allow !== false,
    optionId: typeof body.optionId === 'string' ? body.optionId : undefined,
  });
  res.json(createApiSuccessResponse({ resolved }));
}));

export default router;
