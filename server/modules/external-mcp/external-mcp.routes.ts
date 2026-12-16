import { randomUUID } from 'node:crypto';

import express, { type NextFunction, type Request, type Response } from 'express';

import { authenticateToken } from '@/modules/auth/index.js';
import { apiKeysDb, userDb } from '@/modules/database/index.js';
import { AppError, asyncHandler, createApiSuccessResponse, IS_PLATFORM } from '@/shared/utils.js';

import {
  externalMcpService,
  negotiateMcpProtocolVersion,
  type ExternalMcpCallContext,
} from './external-mcp.service.js';
import {
  buildWwwAuthenticateHeader,
  resolveCanonicalOrigin,
} from './oauth/oauth.routes.js';
import { oauthStore } from './oauth/oauth.store.js';
import type { ExternalMcpScope, PermissionCeiling } from './oauth/oauth.types.js';
import { opsMonitorService } from './ops-monitor.service.js';

const MAX_TRACKED_MCP_SESSIONS = 1000;
const activeMcpSessions = new Map<string, { createdAt: number; protocolVersion: string }>();

type AuthReq = Request & {
  user?: { id?: number | string; userId?: number | string };
  mcpAuthKind?: 'oauth' | 'api_key' | 'jwt';
  mcpScopes?: Set<ExternalMcpScope>;
  mcpPermissionCeiling?: PermissionCeiling;
};

type JsonRpcRequestMessage = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
};

function setMcpCorsHeaders(req: Request, res: Response): void {
  const origin = req.header('origin');
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  } else {
    res.setHeader('Access-Control-Allow-Origin', '*');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Authorization, Content-Type, Accept, X-API-Key, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID',
  );
  res.setHeader(
    'Access-Control-Expose-Headers',
    'Mcp-Session-Id, Mcp-Protocol-Version, WWW-Authenticate, X-Refreshed-Token, X-Auth-Error',
  );
}

function trackMcpSession(sessionId: string, protocolVersion: string): void {
  if (activeMcpSessions.size >= MAX_TRACKED_MCP_SESSIONS && !activeMcpSessions.has(sessionId)) {
    const oldestKey = activeMcpSessions.keys().next().value;
    if (oldestKey) activeMcpSessions.delete(oldestKey);
  }
  activeMcpSessions.set(sessionId, { createdAt: Date.now(), protocolVersion });
}

function sendUnauthorizedWithChallenge(
  req: Request,
  res: Response,
  options?: { error?: string; errorDescription?: string; metadataPath?: string },
): void {
  const origin = resolveCanonicalOrigin(req);
  res.setHeader('WWW-Authenticate', buildWwwAuthenticateHeader(origin, options));
  res.status(401).json({
    error: options?.errorDescription || 'Authentication required.',
    code: 'UNAUTHORIZED',
  });
}

function sendInsufficientScope(
  req: Request,
  res: Response,
  requiredScope: string,
  rpcId?: string | number | null,
  metadataPath?: string,
): void {
  const origin = resolveCanonicalOrigin(req);
  res.setHeader(
    'WWW-Authenticate',
    buildWwwAuthenticateHeader(origin, {
      error: 'insufficient_scope',
      errorDescription: `Requires scope ${requiredScope}`,
      scope: requiredScope,
      metadataPath,
    }),
  );
  if (rpcId !== undefined) {
    res.status(403).json({
      jsonrpc: '2.0',
      id: rpcId,
      error: {
        code: -32003,
        message: `Insufficient OAuth scope; requires "${requiredScope}".`,
      },
    });
    return;
  }
  res.status(403).json({
    error: `Insufficient OAuth scope; requires "${requiredScope}".`,
    code: 'INSUFFICIENT_SCOPE',
    requiredScope,
  });
}

function requireScope(scope: ExternalMcpScope, metadataPath?: string) {
  return (req: AuthReq, res: Response, next: NextFunction): void => {
    if (req.mcpScopes && !req.mcpScopes.has(scope)) {
      sendInsufficientScope(req, res, scope, undefined, metadataPath);
      return;
    }
    next();
  };
}

/**
 * Authenticates external MCP / ChatGPT Dots / `mintcli thread` CLI calls via:
 * 1) OAuth 2.1 Bearer access token (`mcpoa_...`) with scope + permission ceiling enforcement
 * 2) `X-API-Key` / `Authorization: Bearer <mintcli-api-key>` (validated against `apiKeysDb`)
 * 3) Standard mintcli JWT `Authorization: Bearer <jwt>`
 *
 * Returns RFC 9728 `WWW-Authenticate: Bearer resource_metadata="..."` on 401 so
 * ChatGPT Dots and MCP clients can automatically discover OAuth 2.1 endpoints.
 */
function createAuthenticateExternalClient(surface: 'all' | 'vps') {
  const metadataPath = surface === 'vps'
    ? '/.well-known/oauth-protected-resource/mcp/vps'
    : '/.well-known/oauth-protected-resource';

  return function authenticateExternalClient(req: AuthReq, res: Response, next: NextFunction): void {
    setMcpCorsHeaders(req, res);
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }

    const origin = resolveCanonicalOrigin(req);
    const headerKey = typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'].trim() : '';
    const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : '';
    const bearer = /^Bearer\s+(\S+)$/i.exec(authHeader)?.[1] || '';

    // 1) OAuth 2.1 access token (`mcpoa_...`)
    if (bearer.startsWith('mcpoa_')) {
      try {
        const validated = oauthStore.validateAccessToken(bearer, origin);
        if (!validated) {
          sendUnauthorizedWithChallenge(req, res, {
            error: 'invalid_token',
            errorDescription: 'OAuth access token is invalid, expired, or revoked.',
            metadataPath,
          });
          return;
        }
        req.user = { id: validated.userId };
        req.mcpAuthKind = 'oauth';
        req.mcpScopes = validated.scopes;
        req.mcpPermissionCeiling = oauthStore.getConfig().maxPermissionMode;
        next();
        return;
      } catch (err) {
        if (err instanceof AppError && err.statusCode === 403) {
          res.status(403).json({ error: err.message, code: err.code });
          return;
        }
        sendUnauthorizedWithChallenge(req, res, {
          error: 'invalid_token',
          errorDescription: 'OAuth access token verification failed.',
          metadataPath,
        });
        return;
      }
    }

    // 2) mintcli API key (`X-API-Key` or `Bearer ck_...`)
    const candidateKey = headerKey || bearer;
    if (candidateKey) {
      try {
        const apiKeyUser = apiKeysDb.validateApiKey(candidateKey) as { id?: number; userId?: number } | null;
        if (apiKeyUser) {
          req.user = { id: apiKeyUser.userId ?? apiKeyUser.id };
          req.mcpAuthKind = 'api_key';
          next();
          return;
        }
      } catch {
        // fall through if DB is unavailable or key is a JWT
      }
      if (headerKey || candidateKey.startsWith('ck_')) {
        sendUnauthorizedWithChallenge(req, res, {
          error: 'invalid_token',
          errorDescription: 'Invalid mintcli API key.',
          metadataPath,
        });
        return;
      }
    }

    // 3) Platform single-user mode (non-/mcp REST convenience when no token was presented)
    const isStrictMcpPath =
      surface === 'vps'
      || req.baseUrl === '/mcp'
      || req.baseUrl === '/mcp/vps'
      || req.baseUrl === '';
    if (IS_PLATFORM && !isStrictMcpPath) {
      const first = userDb.getFirstUser();
      if (first) {
        req.user = first as { id?: number };
        req.mcpAuthKind = 'jwt';
        next();
        return;
      }
    }

    // 4) Unauthenticated `/mcp` & `/mcp/vps` requests always receive RFC 9728 OAuth challenge
    if (!bearer && isStrictMcpPath) {
      sendUnauthorizedWithChallenge(req, res, {
        errorDescription: 'Bearer token required. Discover OAuth 2.1 metadata via resource_metadata.',
        metadataPath,
      });
      return;
    }

    // 5) Standard mintcli JWT (attach WWW-Authenticate challenge in case authenticateToken returns 401)
    res.setHeader(
      'WWW-Authenticate',
      buildWwwAuthenticateHeader(origin, bearer ? { error: 'invalid_token', metadataPath } : { metadataPath }),
    );
    authenticateToken(req, res, () => {
      res.removeHeader('WWW-Authenticate');
      req.mcpAuthKind = 'jwt';
      next();
    });
  };
}

function mountVpsRestEndpoints(targetRouter: express.Router, prefix: string, metadataPath?: string): void {
  const p = prefix.replace(/\/+$/, '');
  const readGuard = requireScope('mintcli:read', metadataPath);
  const writeGuard = requireScope('mintcli:write', metadataPath);

  targetRouter.get(`${p}/hosts`, readGuard, asyncHandler(async (_req, res) => {
    res.json(createApiSuccessResponse(opsMonitorService.listControllableVpsHosts()));
  }));

  targetRouter.get(`${p}/overview`, readGuard, asyncHandler(async (_req, res) => {
    const data = await opsMonitorService.getVpsOverview();
    res.json(createApiSuccessResponse(data));
  }));

  targetRouter.get(`${p}/detail/:query`, readGuard, asyncHandler(async (req, res) => {
    const data = await opsMonitorService.getVpsDetail(String(req.params.query || ''));
    res.json(createApiSuccessResponse(data));
  }));

  targetRouter.get(`${p}/local-services`, readGuard, asyncHandler(async (req, res) => {
    const data = await opsMonitorService.getLocalServices({
      includeDocker: req.query.includeDocker !== 'false',
      includePorts: req.query.includePorts !== 'false',
    });
    res.json(createApiSuccessResponse(data));
  }));

  targetRouter.post(`${p}/exec`, writeGuard, asyncHandler(async (req: AuthReq, res) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const data = await opsMonitorService.vpsExec({
      vps: typeof body.vps === 'string' ? body.vps : 'local',
      command: String(body.command || ''),
      cwd: typeof body.cwd === 'string' ? body.cwd : undefined,
      timeoutSec: body.timeoutSec !== undefined ? Number(body.timeoutSec) : undefined,
      sudo: typeof body.sudo === 'boolean' ? body.sudo : undefined,
      redact: typeof body.redact === 'boolean' ? body.redact : undefined,
      permissionCeiling: req.mcpPermissionCeiling,
    });
    res.json(createApiSuccessResponse(data));
  }));

  targetRouter.post(`${p}/batch-exec`, writeGuard, asyncHandler(async (req: AuthReq, res) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const data = await opsMonitorService.vpsBatchExec({
      targets: body.targets === 'all' || body.targets === 'remote'
        ? body.targets
        : Array.isArray(body.targets)
          ? body.targets.map(String)
          : [],
      command: String(body.command || ''),
      cwd: typeof body.cwd === 'string' ? body.cwd : undefined,
      timeoutSec: body.timeoutSec !== undefined ? Number(body.timeoutSec) : undefined,
      concurrency: body.concurrency !== undefined ? Number(body.concurrency) : undefined,
      sudo: typeof body.sudo === 'boolean' ? body.sudo : undefined,
      redact: typeof body.redact === 'boolean' ? body.redact : undefined,
      permissionCeiling: req.mcpPermissionCeiling,
    });
    res.json(createApiSuccessResponse(data));
  }));

  targetRouter.post(`${p}/service`, writeGuard, asyncHandler(async (req: AuthReq, res) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const data = await opsMonitorService.vpsServiceAction({
      vps: typeof body.vps === 'string' ? body.vps : 'local',
      target: String(body.target || ''),
      action: String(body.action || 'status') as 'status' | 'start' | 'stop' | 'restart' | 'reload' | 'enable' | 'disable',
      source: body.source === 'docker' || body.source === 'systemd' ? body.source : 'auto',
      permissionCeiling: req.mcpPermissionCeiling,
    });
    res.json(createApiSuccessResponse(data));
  }));

  targetRouter.post(`${p}/logs`, readGuard, asyncHandler(async (req, res) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const data = await opsMonitorService.vpsLogs({
      vps: typeof body.vps === 'string' ? body.vps : 'local',
      target: String(body.target || ''),
      source: body.source === 'docker' || body.source === 'systemd' || body.source === 'file' ? body.source : 'auto',
      lines: body.lines !== undefined ? Number(body.lines) : undefined,
      since: typeof body.since === 'string' ? body.since : undefined,
      grep: typeof body.grep === 'string' ? body.grep : undefined,
    });
    res.json(createApiSuccessResponse(data));
  }));

  targetRouter.post(`${p}/file/read`, readGuard, asyncHandler(async (req, res) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const data = await opsMonitorService.vpsReadFile({
      vps: typeof body.vps === 'string' ? body.vps : 'local',
      path: String(body.path || ''),
      startLine: body.startLine !== undefined ? Number(body.startLine) : undefined,
      maxLines: body.maxLines !== undefined ? Number(body.maxLines) : undefined,
      maxBytes: body.maxBytes !== undefined ? Number(body.maxBytes) : undefined,
      sudo: typeof body.sudo === 'boolean' ? body.sudo : undefined,
      redact: body.redact === true,
    });
    res.json(createApiSuccessResponse(data));
  }));

  targetRouter.post(`${p}/file/write`, writeGuard, asyncHandler(async (req: AuthReq, res) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const data = await opsMonitorService.vpsWriteFile({
      vps: typeof body.vps === 'string' ? body.vps : 'local',
      path: String(body.path || ''),
      content: typeof body.content === 'string' ? body.content : '',
      append: body.append === true,
      backup: body.backup !== false,
      mode: typeof body.mode === 'string' ? body.mode : undefined,
      sudo: typeof body.sudo === 'boolean' ? body.sudo : undefined,
      permissionCeiling: req.mcpPermissionCeiling,
    });
    res.json(createApiSuccessResponse(data));
  }));

  targetRouter.post(`${p}/file/transfer`, writeGuard, asyncHandler(async (req: AuthReq, res) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const data = await opsMonitorService.vpsTransferFile({
      direction: body.direction === 'pull' ? 'pull' : 'push',
      vps: String(body.vps || ''),
      localPath: String(body.localPath || ''),
      remotePath: String(body.remotePath || ''),
      mode: typeof body.mode === 'string' ? body.mode : undefined,
      sudo: typeof body.sudo === 'boolean' ? body.sudo : undefined,
      permissionCeiling: req.mcpPermissionCeiling,
    });
    res.json(createApiSuccessResponse(data));
  }));
}

export function createExternalMcpRouter(options?: { surface?: 'all' | 'vps' }): express.Router {
  const surface = options?.surface === 'vps' ? 'vps' : 'all';
  const metadataPath = surface === 'vps'
    ? '/.well-known/oauth-protected-resource/mcp/vps'
    : '/.well-known/oauth-protected-resource';
  const router = express.Router();

  router.options('*', (req, res) => {
    setMcpCorsHeaders(req, res);
    res.status(204).end();
  });

  router.use(createAuthenticateExternalClient(surface));

function wantsSseOnly(req: Request): boolean {
  const accept = (req.header('accept') || '').toLowerCase();
  return accept.includes('text/event-stream') && !accept.includes('application/json') && !accept.includes('*/*');
}

function writeMcpResponse(req: Request, res: Response, payload: unknown): void {
  if (wantsSseOnly(req)) {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
    res.end();
    return;
  }
  res.json(payload);
}

/** Streamable HTTP SSE stream (`GET /mcp`) for server-initiated notifications / keepalive. */
router.get('/', (req, res) => {
  const accept = (req.header('accept') || '').toLowerCase();
  if (!accept.includes('text/event-stream')) {
    res.setHeader('Allow', 'POST, GET, DELETE, OPTIONS');
    res.status(405).json({ error: 'Use POST for JSON-RPC or Accept: text/event-stream for SSE.' });
    return;
  }

  const sessionId = req.header('mcp-session-id')?.trim();
  if (sessionId) {
    res.setHeader('Mcp-Session-Id', sessionId);
  }
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();
  res.write(': connected\n\n');

  const keepalive = setInterval(() => {
    if (!res.writableEnded) {
      res.write(': keepalive\n\n');
    }
  }, 25_000);
  keepalive.unref?.();

  req.on('close', () => {
    clearInterval(keepalive);
    if (!res.writableEnded) {
      res.end();
    }
  });
});

/** Streamable HTTP session termination (`DELETE /mcp`). */
router.delete('/', (req, res) => {
  const sessionId = req.header('mcp-session-id')?.trim();
  if (sessionId) {
    activeMcpSessions.delete(sessionId);
  }
  res.status(204).end();
});

/** Streamable HTTP JSON-RPC 2.0 MCP endpoint (`POST /mcp`, `POST /mcp/vps`, or `POST /api/external-mcp`). */
router.post('/', async (req: AuthReq, res) => {
  const userId = req.user?.id ?? req.user?.userId ?? null;
  const callContext: ExternalMcpCallContext = {
    authKind: req.mcpAuthKind,
    scopes: req.mcpScopes,
    permissionCeiling: req.mcpPermissionCeiling,
    surface,
  };

  const incomingMessages: JsonRpcRequestMessage[] = Array.isArray(req.body)
    ? (req.body as JsonRpcRequestMessage[])
    : [((req.body && typeof req.body === 'object' ? req.body : {}) as JsonRpcRequestMessage)];
  const isBatch = Array.isArray(req.body);

  if (incomingMessages.length === 0) {
    res.status(400).json({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid JSON-RPC request batch.' },
    });
    return;
  }

  const existingSessionId = req.header('mcp-session-id')?.trim();
  const responses: Record<string, unknown>[] = [];

  for (const item of incomingMessages) {
    const body = (item && typeof item === 'object' ? item : {}) as JsonRpcRequestMessage;
    const method = String(body.method || '');
    const isNotification = body.id === undefined || method.startsWith('notifications/');

    if (isNotification) {
      try {
        await externalMcpService.handleJsonRpc(
          { jsonrpc: body.jsonrpc, id: body.id, method, params: body.params },
          userId,
          callContext,
        );
      } catch {
        // JSON-RPC notifications do not produce responses.
      }
      continue;
    }

    try {
      const result = await externalMcpService.handleJsonRpc(
        {
          jsonrpc: body.jsonrpc,
          id: body.id,
          method,
          params: body.params,
        },
        userId,
        callContext,
      );

      if (method === 'initialize') {
        const negotiated = negotiateMcpProtocolVersion(body.params?.protocolVersion);
        const sessionId = existingSessionId || randomUUID();
        trackMcpSession(sessionId, negotiated);
        res.setHeader('Mcp-Session-Id', sessionId);
        res.setHeader('Mcp-Protocol-Version', negotiated);
      } else if (existingSessionId) {
        res.setHeader('Mcp-Session-Id', existingSessionId);
      }

      responses.push({
        jsonrpc: '2.0',
        id: body.id ?? null,
        result,
      });
    } catch (error) {
      if (error instanceof AppError && error.code === 'INSUFFICIENT_SCOPE' && !isBatch) {
        const requiredScope =
          typeof (error.details as { requiredScope?: unknown } | undefined)?.requiredScope === 'string'
            ? (error.details as { requiredScope: string }).requiredScope
            : 'mintcli:write';
        sendInsufficientScope(req, res, requiredScope, body.id ?? null, metadataPath);
        return;
      }
      const code = error instanceof AppError
        ? (error.code === 'METHOD_NOT_FOUND' ? -32601 : error.code === 'INSUFFICIENT_SCOPE' ? -32003 : -32001)
        : -32000;
      responses.push({
        jsonrpc: '2.0',
        id: body.id ?? null,
        error: {
          code,
          message: error instanceof Error ? error.message : 'External MCP error',
        },
      });
    }
  }

  if (responses.length === 0) {
    res.status(202).end();
    return;
  }

  writeMcpResponse(req, res, isBatch ? responses : responses[0]);
});

// Direct VPS Control REST API (mounted at `/api/external-mcp/vps/*`, `/mcp/vps/api/*`, and standalone VPS port `/api/vps/*`)
mountVpsRestEndpoints(router, surface === 'vps' ? '/api' : '/vps', metadataPath);
if (surface === 'vps') {
  mountVpsRestEndpoints(router, '', metadataPath);
  return router;
}

// Convenience REST surface used by `mintcli thread` host CLI & WebMCP site tools
router.get('/projects', requireScope('mintcli:read', metadataPath), asyncHandler(async (_req, res) => {
  res.json(createApiSuccessResponse({ projects: externalMcpService.listProjects() }));
}));

router.get('/providers', requireScope('mintcli:read'), asyncHandler(async (_req, res) => {
  const data = await externalMcpService.listProvidersAndModels();
  res.json(createApiSuccessResponse(data));
}));

router.get('/threads', requireScope('mintcli:read'), asyncHandler(async (req, res) => {
  const projectPath = typeof req.query.projectPath === 'string' ? req.query.projectPath.trim() : undefined;
  const limit = req.query.limit !== undefined ? Number(req.query.limit) : undefined;
  res.json(createApiSuccessResponse({ threads: externalMcpService.listThreads({ projectPath, limit }) }));
}));

router.post('/threads/start', requireScope('mintcli:write'), asyncHandler(async (req: AuthReq, res) => {
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const data = await externalMcpService.startThread({
    projectPath: typeof body.projectPath === 'string' ? body.projectPath : '',
    prompt: typeof body.prompt === 'string' ? body.prompt : undefined,
    provider: typeof body.provider === 'string' ? body.provider : undefined,
    model: typeof body.model === 'string' ? body.model : undefined,
    title: typeof body.title === 'string' ? body.title : undefined,
    permissionMode: typeof body.permissionMode === 'string' ? body.permissionMode : undefined,
    permissionCeiling: req.mcpPermissionCeiling,
    wait: body.wait === true,
    timeoutSec: body.timeoutSec !== undefined ? Number(body.timeoutSec) : undefined,
    userId: req.user?.id ?? req.user?.userId ?? null,
  });
  res.status(201).json(createApiSuccessResponse(data));
}));

router.post('/threads/:sessionId/send', requireScope('mintcli:write'), asyncHandler(async (req: AuthReq, res) => {
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const data = await externalMcpService.sendMessage({
    sessionId: String(req.params.sessionId || ''),
    prompt: typeof body.prompt === 'string' ? body.prompt : '',
    permissionMode: typeof body.permissionMode === 'string' ? body.permissionMode : undefined,
    permissionCeiling: req.mcpPermissionCeiling,
    wait: body.wait === true,
    timeoutSec: body.timeoutSec !== undefined ? Number(body.timeoutSec) : undefined,
    userId: req.user?.id ?? req.user?.userId ?? null,
  });
  res.json(createApiSuccessResponse(data));
}));

router.get('/threads/:sessionId/status', requireScope('mintcli:read'), asyncHandler(async (req, res) => {
  const data = await externalMcpService.getThreadStatus(String(req.params.sessionId || ''));
  res.json(createApiSuccessResponse(data));
}));

router.get('/threads/:sessionId/messages', requireScope('mintcli:read'), asyncHandler(async (req, res) => {
  const limit = req.query.limit !== undefined ? Number(req.query.limit) : undefined;
  const offset = req.query.offset !== undefined ? Number(req.query.offset) : undefined;
  const data = await externalMcpService.getThreadMessages(String(req.params.sessionId || ''), { limit, offset });
  res.json(createApiSuccessResponse(data));
}));

router.post('/threads/:sessionId/abort', requireScope('mintcli:write'), asyncHandler(async (req, res) => {
  const data = await externalMcpService.abortThread(String(req.params.sessionId || ''));
  res.json(createApiSuccessResponse(data));
}));

router.get('/approvals', requireScope('mintcli:read'), asyncHandler(async (req, res) => {
  const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId.trim() : undefined;
  const data = await externalMcpService.listPendingApprovals(sessionId);
  res.json(createApiSuccessResponse(data));
}));

router.get('/threads/:sessionId/approvals', requireScope('mintcli:read'), asyncHandler(async (req, res) => {
  const data = await externalMcpService.listPendingApprovals(String(req.params.sessionId || ''));
  res.json(createApiSuccessResponse(data));
}));

router.post('/approvals/:requestId/resolve', requireScope('mintcli:approve'), asyncHandler(async (req, res) => {
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const data = await externalMcpService.resolveApproval({
    sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
    requestId: String(req.params.requestId || ''),
    allow: body.allow !== false,
    message: typeof body.message === 'string' ? body.message : undefined,
    answers: body.answers && typeof body.answers === 'object' && !Array.isArray(body.answers)
      ? (body.answers as Record<string, string>)
      : undefined,
    answerText: typeof body.answerText === 'string' ? body.answerText : undefined,
  });
  res.json(createApiSuccessResponse(data));
}));

router.get('/webhooks', requireScope('mintcli:read'), asyncHandler(async (_req, res) => {
  res.json(createApiSuccessResponse({ webhooks: externalMcpService.listWebhooks() }));
}));

router.post('/webhooks', requireScope('mintcli:write'), asyncHandler(async (req, res) => {
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const webhook = externalMcpService.registerWebhook({
    url: typeof body.url === 'string' ? body.url : '',
    events: Array.isArray(body.events) ? body.events.map(String) : undefined,
    secret: typeof body.secret === 'string' ? body.secret : undefined,
  });
  res.status(201).json(createApiSuccessResponse({ webhook }));
}));

router.delete('/webhooks/:id', requireScope('mintcli:write', metadataPath), asyncHandler(async (req, res) => {
  const deleted = externalMcpService.deleteWebhook(String(req.params.id || ''));
  res.json(createApiSuccessResponse({ deleted }));
}));

  return router;
}

const defaultRouter = createExternalMcpRouter({ surface: 'all' });
export default defaultRouter;
