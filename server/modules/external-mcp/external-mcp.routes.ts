import express, { type NextFunction, type Request, type Response } from 'express';

import { authenticateToken } from '@/modules/auth/index.js';
import { apiKeysDb, userDb } from '@/modules/database/index.js';
import { AppError, asyncHandler, createApiSuccessResponse, IS_PLATFORM } from '@/shared/utils.js';

import { externalMcpService } from './external-mcp.service.js';

const router = express.Router();

type AuthReq = Request & { user?: { id?: number | string; userId?: number | string } };

/**
 * Authenticates external MCP / `mintcli thread` CLI calls via either:
 * 1) `X-API-Key` / `Authorization: Bearer <mintcli-api-key>` (validated against `apiKeysDb`)
 * 2) Standard JWT `Authorization: Bearer <jwt>`
 */
function authenticateExternalClient(req: AuthReq, res: Response, next: NextFunction): void {
  if (IS_PLATFORM) {
    const first = userDb.getFirstUser();
    if (first) {
      req.user = first as { id?: number };
      next();
      return;
    }
  }

  const headerKey = typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'].trim() : '';
  const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : '';
  const bearer = /^Bearer\s+(\S+)$/i.exec(authHeader)?.[1] || '';

  const candidateKey = headerKey || bearer;
  if (candidateKey) {
    try {
      const apiKeyUser = apiKeysDb.validateApiKey(candidateKey) as { id?: number; userId?: number } | null;
      if (apiKeyUser) {
        req.user = { id: apiKeyUser.userId ?? apiKeyUser.id };
        next();
        return;
      }
    } catch {
      // fall through to JWT verification
    }
  }

  authenticateToken(req, res, next);
}

router.use(authenticateExternalClient);

/** Streamable HTTP JSON-RPC 2.0 MCP endpoint (`POST /mcp` or `POST /api/external-mcp`). */
router.post('/', async (req: AuthReq, res) => {
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
    jsonrpc?: string;
    id?: string | number | null;
    method?: string;
    params?: Record<string, unknown>;
  };
  const userId = req.user?.id ?? req.user?.userId ?? null;
  try {
    const result = await externalMcpService.handleJsonRpc(
      {
        jsonrpc: body.jsonrpc,
        id: body.id,
        method: String(body.method || ''),
        params: body.params,
      },
      userId,
    );
    res.json({
      jsonrpc: '2.0',
      id: body.id ?? null,
      result,
    });
  } catch (error) {
    const code = error instanceof AppError ? -32001 : -32000;
    res.status(200).json({
      jsonrpc: '2.0',
      id: body.id ?? null,
      error: {
        code,
        message: error instanceof Error ? error.message : 'External MCP error',
      },
    });
  }
});

// Convenience REST surface used by `mintcli thread` host CLI
router.get('/threads', asyncHandler(async (req, res) => {
  const projectPath = typeof req.query.projectPath === 'string' ? req.query.projectPath.trim() : undefined;
  const limit = req.query.limit !== undefined ? Number(req.query.limit) : undefined;
  res.json(createApiSuccessResponse({ threads: externalMcpService.listThreads({ projectPath, limit }) }));
}));

router.post('/threads/start', asyncHandler(async (req: AuthReq, res) => {
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const data = await externalMcpService.startThread({
    projectPath: typeof body.projectPath === 'string' ? body.projectPath : '',
    prompt: typeof body.prompt === 'string' ? body.prompt : undefined,
    provider: typeof body.provider === 'string' ? body.provider : undefined,
    model: typeof body.model === 'string' ? body.model : undefined,
    title: typeof body.title === 'string' ? body.title : undefined,
    wait: body.wait === true,
    timeoutSec: body.timeoutSec !== undefined ? Number(body.timeoutSec) : undefined,
    userId: req.user?.id ?? req.user?.userId ?? null,
  });
  res.status(201).json(createApiSuccessResponse(data));
}));

router.post('/threads/:sessionId/send', asyncHandler(async (req: AuthReq, res) => {
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const data = await externalMcpService.sendMessage({
    sessionId: String(req.params.sessionId || ''),
    prompt: typeof body.prompt === 'string' ? body.prompt : '',
    wait: body.wait === true,
    timeoutSec: body.timeoutSec !== undefined ? Number(body.timeoutSec) : undefined,
    userId: req.user?.id ?? req.user?.userId ?? null,
  });
  res.json(createApiSuccessResponse(data));
}));

router.get('/threads/:sessionId/status', asyncHandler(async (req, res) => {
  const data = await externalMcpService.getThreadStatus(String(req.params.sessionId || ''));
  res.json(createApiSuccessResponse(data));
}));

router.get('/webhooks', asyncHandler(async (_req, res) => {
  res.json(createApiSuccessResponse({ webhooks: externalMcpService.listWebhooks() }));
}));

router.post('/webhooks', asyncHandler(async (req, res) => {
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const webhook = externalMcpService.registerWebhook({
    url: typeof body.url === 'string' ? body.url : '',
    events: Array.isArray(body.events) ? body.events.map(String) : undefined,
    secret: typeof body.secret === 'string' ? body.secret : undefined,
  });
  res.status(201).json(createApiSuccessResponse({ webhook }));
}));

router.delete('/webhooks/:id', asyncHandler(async (req, res) => {
  const deleted = externalMcpService.deleteWebhook(String(req.params.id || ''));
  res.json(createApiSuccessResponse({ deleted }));
}));

export default router;
