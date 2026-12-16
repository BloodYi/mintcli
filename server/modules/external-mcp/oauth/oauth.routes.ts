import express, { type Request, type Response } from 'express';

import { authenticateToken } from '@/modules/auth/index.js';
import { AppError, asyncHandler, createApiSuccessResponse, IS_PLATFORM } from '@/shared/utils.js';

import { opsMonitorService } from '../ops-monitor.service.js';
import {
  EXTERNAL_MCP_SCOPES,
  getKnownPublicOrigins,
  isValidResourceForOrigin,
  listLocalChatgptAccounts,
  matchesRegisteredRedirectUri,
  normalizeResourceUri,
  oauthStore,
  resolveScopesForGrant,
} from './oauth.store.js';
import {
  isExternalMcpScope,
  isPermissionCeiling,
  type DotsConfig,
  type ExternalMcpScope,
} from './oauth.types.js';

type AuthReq = Request & { user?: { id?: number | string; userId?: number | string; username?: string } };

/**
 * Resolves the canonical public origin (`https://host`) of an incoming request,
 * accounting for Cloudflare Tunnel / reverse-proxy headers (`X-Forwarded-Proto`,
 * `X-Forwarded-Host`, `CF-Visitor`) and configured mintcli HTTPS access routes.
 */
export function resolveCanonicalOrigin(req: Request): string {
  const forwardedHost = req.header('x-forwarded-host')?.split(',')[0]?.trim();
  const hostHeader = forwardedHost || req.header('host')?.trim() || `127.0.0.1:${process.env.SERVER_PORT || '3122'}`;

  let proto = req.header('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase() || '';
  if (!proto) {
    const cfVisitor = req.header('cf-visitor');
    if (cfVisitor) {
      try {
        const parsed = JSON.parse(cfVisitor) as { scheme?: string };
        if (parsed.scheme === 'https' || parsed.scheme === 'http') {
          proto = parsed.scheme;
        }
      } catch {
        // ignore malformed cf-visitor
      }
    }
  }
  if (!proto) {
    const knownHttpsHosts = new Set(
      getKnownPublicOrigins().map((origin) => {
        try {
          return new URL(origin).host.toLowerCase();
        } catch {
          return '';
        }
      }),
    );
    if (knownHttpsHosts.has(hostHeader.toLowerCase())) {
      proto = 'https';
    } else {
      proto = req.secure ? 'https' : (req.protocol || 'http');
    }
  }

  let normalizedHost = hostHeader;
  if (proto === 'https' && normalizedHost.endsWith(':443')) {
    normalizedHost = normalizedHost.slice(0, -4);
  } else if (proto === 'http' && normalizedHost.endsWith(':80')) {
    normalizedHost = normalizedHost.slice(0, -3);
  }

  return `${proto}://${normalizedHost}`;
}

export function buildProtectedResourceMetadata(origin: string, resourcePath: '/mcp' | '/mcp/vps' = '/mcp') {
  const config = oauthStore.getConfig();
  return {
    resource: `${origin}${resourcePath}`,
    authorization_servers: [origin],
    scopes_supported: [...config.allowedScopes],
    bearer_methods_supported: ['header'],
    resource_name: resourcePath === '/mcp/vps' ? 'mintcli-vps-control' : 'mintcli',
  };
}

export function buildAuthorizationServerMetadata(origin: string) {
  const config = oauthStore.getConfig();
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    revocation_endpoint: `${origin}/oauth/revoke`,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic', 'private_key_jwt'],
    token_endpoint_auth_signing_alg_values_supported: ['RS256', 'PS256', 'ES256', 'RS384', 'RS512', 'ES384'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: [...config.allowedScopes],
    authorization_response_iss_parameter_supported: true,
    client_id_metadata_document_supported: true,
  };
}

export function buildWwwAuthenticateHeader(
  origin: string,
  options?: { error?: string; errorDescription?: string; scope?: string; metadataPath?: string },
): string {
  const metadataPath = options?.metadataPath || '/.well-known/oauth-protected-resource';
  const parts = [
    `realm="mintcli"`,
    `resource_metadata="${origin}${metadataPath}"`,
  ];
  if (options?.error) {
    parts.push(`error="${options.error.replace(/"/g, '')}"`);
  }
  if (options?.errorDescription) {
    parts.push(`error_description="${options.errorDescription.replace(/"/g, '')}"`);
  }
  if (options?.scope) {
    parts.push(`scope="${options.scope.replace(/"/g, '')}"`);
  } else {
    parts.push(`scope="${oauthStore.getConfig().allowedScopes.join(' ')}"`);
  }
  return `Bearer ${parts.join(', ')}`;
}

function setOAuthCorsHeaders(req: Request, res: Response): void {
  const origin = req.header('origin');
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  } else {
    res.setHeader('Access-Control-Allow-Origin', '*');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept, Mcp-Protocol-Version');
  res.setHeader('Access-Control-Expose-Headers', 'WWW-Authenticate, Mcp-Session-Id, Mcp-Protocol-Version');
}

function parseBasicAuth(header: string | undefined): { clientId: string; clientSecret: string } | null {
  if (!header || !/^Basic\s+/i.test(header)) return null;
  try {
    const decoded = Buffer.from(header.replace(/^Basic\s+/i, '').trim(), 'base64').toString('utf8');
    const idx = decoded.indexOf(':');
    if (idx <= 0) return null;
    return {
      clientId: decodeURIComponent(decoded.slice(0, idx)),
      clientSecret: decodeURIComponent(decoded.slice(idx + 1)),
    };
  } catch {
    return null;
  }
}

function sendOAuthError(res: Response, status: number, error: string, errorDescription: string): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
  res.status(status).json({ error, error_description: errorDescription });
}

async function validateAuthorizeParams(params: Record<string, unknown>, origin: string) {
  const config = oauthStore.getConfig();
  if (!config.enabled) {
    throw new AppError('ChatGPT Dots OAuth entry is disabled in mintcli settings.', {
      code: 'OAUTH_DISABLED',
      statusCode: 403,
    });
  }

  const responseType = typeof params.response_type === 'string' ? params.response_type.trim() : '';
  if (responseType !== 'code') {
    throw new AppError('Only response_type="code" is supported.', {
      code: 'UNSUPPORTED_RESPONSE_TYPE',
      statusCode: 400,
    });
  }

  const clientId = typeof params.client_id === 'string' ? params.client_id.trim() : '';
  const redirectUri = typeof params.redirect_uri === 'string' ? params.redirect_uri.trim() : '';
  const state = typeof params.state === 'string' ? params.state : '';
  const codeChallenge = typeof params.code_challenge === 'string' ? params.code_challenge.trim() : '';
  const codeChallengeMethod = typeof params.code_challenge_method === 'string'
    ? params.code_challenge_method.trim()
    : '';
  const rawScope = typeof params.scope === 'string' ? params.scope.trim() : '';
  const rawResource = typeof params.resource === 'string' ? params.resource.trim() : '';

  if (!clientId) {
    throw new AppError('client_id is required.', { code: 'INVALID_REQUEST', statusCode: 400 });
  }
  const client = await oauthStore.resolveClient(clientId);

  if (!redirectUri || !matchesRegisteredRedirectUri(client.redirectUris, redirectUri)) {
    throw new AppError('redirect_uri is missing or does not match registered client redirect_uris.', {
      code: 'INVALID_REDIRECT_URI',
      statusCode: 400,
    });
  }

  if (codeChallengeMethod !== 'S256' || codeChallenge.length < 43 || codeChallenge.length > 128) {
    throw new AppError('PKCE S256 code_challenge is required (code_challenge_method=S256).', {
      code: 'INVALID_REQUEST',
      statusCode: 400,
    });
  }

  let resource: string | null = `${origin}/mcp`;
  if (rawResource) {
    if (!isValidResourceForOrigin(rawResource, origin)) {
      throw new AppError(`Invalid resource "${rawResource}" for this mintcli server.`, {
        code: 'INVALID_TARGET',
        statusCode: 400,
      });
    }
    resource = normalizeResourceUri(rawResource);
  }

  const resolvedScopes = resolveScopesForGrant(rawScope, config.allowedScopes);

  return {
    client,
    redirectUri,
    state,
    codeChallenge,
    codeChallengeMethod: 'S256' as const,
    resource,
    resolvedScopes,
    config,
  };
}

/**
 * Public RFC 9728 / RFC 8414 / OAuth 2.1 endpoints mounted at server root:
 * - `/.well-known/oauth-protected-resource` (+ `/mcp` suffix)
 * - `/.well-known/oauth-authorization-server` (+ `/openid-configuration`)
 * - `POST /oauth/register` (DCR)
 * - `POST /oauth/token` (PKCE S256 + refresh token rotation)
 * - `POST /oauth/revoke` (RFC 7009)
 */
export function createOAuthPublicRouter() {
  const router = express.Router();

  const handleWellKnownOptions = (req: Request, res: Response) => {
    setOAuthCorsHeaders(req, res);
    res.status(204).end();
  };

  router.options(
    [
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/*',
      '/.well-known/oauth-authorization-server',
      '/.well-known/oauth-authorization-server/*',
      '/.well-known/openid-configuration',
      '/oauth/register',
      '/oauth/token',
      '/oauth/revoke',
    ],
    handleWellKnownOptions,
  );

  const serveProtectedResource = (req: Request, res: Response) => {
    setOAuthCorsHeaders(req, res);
    res.setHeader('Cache-Control', 'no-cache');
    const origin = resolveCanonicalOrigin(req);
    const isVps = req.path.endsWith('/mcp/vps');
    res.json(buildProtectedResourceMetadata(origin, isVps ? '/mcp/vps' : '/mcp'));
  };

  router.get('/.well-known/oauth-protected-resource', serveProtectedResource);
  router.get('/.well-known/oauth-protected-resource/mcp', serveProtectedResource);
  router.get('/.well-known/oauth-protected-resource/mcp/vps', serveProtectedResource);
  router.get('/.well-known/oauth-protected-resource/api/external-mcp', serveProtectedResource);

  const serveAuthServerMetadata = (req: Request, res: Response) => {
    setOAuthCorsHeaders(req, res);
    res.setHeader('Cache-Control', 'no-cache');
    const origin = resolveCanonicalOrigin(req);
    res.json(buildAuthorizationServerMetadata(origin));
  };

  router.get('/.well-known/oauth-authorization-server', serveAuthServerMetadata);
  router.get('/.well-known/oauth-authorization-server/mcp', serveAuthServerMetadata);
  router.get('/.well-known/oauth-authorization-server/mcp/vps', serveAuthServerMetadata);
  router.get('/.well-known/openid-configuration', serveAuthServerMetadata);

  router.post('/oauth/register', (req, res) => {
    setOAuthCorsHeaders(req, res);
    try {
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
      const { client, clientSecret } = oauthStore.registerDynamicClient({
        client_name: body.client_name,
        redirect_uris: body.redirect_uris,
        grant_types: body.grant_types,
        token_endpoint_auth_method: body.token_endpoint_auth_method,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.status(201).json({
        client_id: client.clientId,
        ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
        client_id_issued_at: Math.floor(Date.parse(client.createdAt) / 1000),
        client_name: client.clientName,
        redirect_uris: client.redirectUris,
        grant_types: client.grantTypes,
        response_types: ['code'],
        token_endpoint_auth_method: client.tokenEndpointAuthMethod,
      });
    } catch (err) {
      const status = err instanceof AppError ? err.statusCode : 400;
      const code = err instanceof AppError && err.code === 'INVALID_REDIRECT_URI'
        ? 'invalid_redirect_uri'
        : 'invalid_client_metadata';
      sendOAuthError(res, status, code, err instanceof Error ? err.message : 'Dynamic client registration failed');
    }
  });

  router.post('/oauth/token', async (req, res) => {
    setOAuthCorsHeaders(req, res);
    const config = oauthStore.getConfig();
    if (!config.enabled) {
      sendOAuthError(res, 403, 'access_denied', 'ChatGPT Dots OAuth entry is disabled.');
      return;
    }

    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const basic = parseBasicAuth(req.header('authorization'));
    const grantType = typeof body.grant_type === 'string' ? body.grant_type.trim() : '';
    const clientAssertionType = typeof body.client_assertion_type === 'string' ? body.client_assertion_type.trim() : null;
    const clientAssertion = typeof body.client_assertion === 'string' ? body.client_assertion.trim() : null;
    let clientId = basic?.clientId || (typeof body.client_id === 'string' ? body.client_id.trim() : '');
    if (!clientId && clientAssertion) {
      try {
        const parts = clientAssertion.split('.');
        if (parts.length === 3) {
          const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as Record<string, unknown>;
          if (typeof payload.sub === 'string' && payload.sub.trim()) {
            clientId = payload.sub.trim();
          } else if (typeof payload.iss === 'string' && payload.iss.trim()) {
            clientId = payload.iss.trim();
          }
        }
      } catch {
        // invalid assertion will fail verification below
      }
    }
    const clientSecret = basic?.clientSecret || (typeof body.client_secret === 'string' ? body.client_secret : null);
    const origin = resolveCanonicalOrigin(req);

    if (!clientId) {
      sendOAuthError(res, 400, 'invalid_request', 'client_id is required.');
      return;
    }

    let client;
    try {
      client = await oauthStore.resolveClient(clientId);
    } catch (err) {
      sendOAuthError(res, 401, 'invalid_client', err instanceof Error ? err.message : 'Unknown client');
      return;
    }

    const clientAuthenticated = await oauthStore.verifyClientAuthentication({
      client,
      providedSecret: clientSecret,
      clientAssertionType,
      clientAssertion,
      canonicalOrigin: origin,
    });
    if (!clientAuthenticated) {
      sendOAuthError(res, 401, 'invalid_client', 'Client authentication failed.');
      return;
    }

    try {
      if (grantType === 'authorization_code') {
        const code = typeof body.code === 'string' ? body.code : '';
        const redirectUri = typeof body.redirect_uri === 'string' ? body.redirect_uri : '';
        const codeVerifier = typeof body.code_verifier === 'string' ? body.code_verifier : '';
        const resource = typeof body.resource === 'string' ? body.resource : null;
        if (!code || !redirectUri || !codeVerifier) {
          sendOAuthError(res, 400, 'invalid_request', 'code, redirect_uri, and code_verifier are required.');
          return;
        }
        const issued = oauthStore.exchangeAuthorizationCode({
          code,
          client,
          redirectUri,
          codeVerifier,
          resource,
          canonicalOrigin: origin,
        });
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Pragma', 'no-cache');
        res.json({
          access_token: issued.accessToken,
          token_type: 'Bearer',
          expires_in: issued.expiresIn,
          refresh_token: issued.refreshToken,
          scope: issued.scope,
        });
        return;
      }

      if (grantType === 'refresh_token') {
        const refreshToken = typeof body.refresh_token === 'string' ? body.refresh_token : '';
        const scope = typeof body.scope === 'string' ? body.scope : undefined;
        const resource = typeof body.resource === 'string' ? body.resource : null;
        if (!refreshToken) {
          sendOAuthError(res, 400, 'invalid_request', 'refresh_token is required.');
          return;
        }
        const rotated = oauthStore.rotateRefreshToken({
          refreshToken,
          client,
          requestedScope: scope,
          resource,
          canonicalOrigin: origin,
        });
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Pragma', 'no-cache');
        res.json({
          access_token: rotated.accessToken,
          token_type: 'Bearer',
          expires_in: rotated.expiresIn,
          refresh_token: rotated.refreshToken,
          scope: rotated.scope,
        });
        return;
      }

      sendOAuthError(res, 400, 'unsupported_grant_type', `Unsupported grant_type "${grantType}".`);
    } catch (err) {
      const oauthErr = err instanceof AppError && err.code === 'INVALID_TARGET'
        ? 'invalid_target'
        : err instanceof AppError && err.code === 'INVALID_SCOPE'
          ? 'invalid_scope'
          : 'invalid_grant';
      sendOAuthError(res, 400, oauthErr, err instanceof Error ? err.message : 'Token exchange failed');
    }
  });

  router.post('/oauth/revoke', (req, res) => {
    setOAuthCorsHeaders(req, res);
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const token = typeof body.token === 'string' ? body.token : '';
    if (token) {
      oauthStore.revokeRawToken(token);
    }
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({ revoked: true });
  });

  return router;
}

/**
 * Owner-authenticated management & consent routes mounted under `/api/external-mcp/oauth`.
 * Strictly requires mintcli web session JWT (never accepts OAuth access tokens).
 */
export function createOAuthOwnerRouter() {
  const router = express.Router();
  router.use(authenticateToken);

  router.get('/status', asyncHandler(async (req: AuthReq, res) => {
    const requestOrigin = resolveCanonicalOrigin(req);
    const publicOrigins = getKnownPublicOrigins();
    const preferredOrigin = publicOrigins[0] || requestOrigin;
    const config = oauthStore.getConfig();
    const chatgpt = listLocalChatgptAccounts();
    const preferredAccountId = config.preferredChatgptAccountId || chatgpt.activeAccountId;

    res.json(createApiSuccessResponse({
      config: {
        ...config,
        preferredChatgptAccountId: preferredAccountId,
      },
      endpoints: {
        canonicalOrigin: preferredOrigin,
        requestOrigin,
        publicOrigins,
        mcpUrl: `${preferredOrigin}/mcp`,
        vpsMcpUrl: `${preferredOrigin}/mcp/vps`,
        vpsRestBaseUrl: `${preferredOrigin}/api/external-mcp/vps`,
        vpsControlPort: Number(process.env.VPS_CONTROL_PORT ?? 3129) || 0,
        protectedResourceMetadataUrl: `${preferredOrigin}/.well-known/oauth-protected-resource`,
        vpsProtectedResourceMetadataUrl: `${preferredOrigin}/.well-known/oauth-protected-resource/mcp/vps`,
        authorizationServerMetadataUrl: `${preferredOrigin}/.well-known/oauth-authorization-server`,
        authorizeUrl: `${preferredOrigin}/oauth/authorize`,
        tokenUrl: `${preferredOrigin}/oauth/token`,
        registrationUrl: `${preferredOrigin}/oauth/register`,
      },
      availableScopes: [...EXTERNAL_MCP_SCOPES],
      localChatgpt: chatgpt,
      clients: oauthStore.listClients(),
      tokens: oauthStore.listTokens(),
    }));
  }));

  router.put('/config', asyncHandler(async (req, res) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const patch: Partial<DotsConfig> = {};
    if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
    if (Array.isArray(body.allowedScopes)) {
      patch.allowedScopes = body.allowedScopes.filter((s): s is ExternalMcpScope => isExternalMcpScope(s));
    }
    if (isPermissionCeiling(body.maxPermissionMode)) {
      patch.maxPermissionMode = body.maxPermissionMode;
    }
    if (typeof body.allowArbitraryRedirectUris === 'boolean') {
      patch.allowArbitraryRedirectUris = body.allowArbitraryRedirectUris;
    }
    if (body.preferredChatgptAccountId === null || typeof body.preferredChatgptAccountId === 'string') {
      patch.preferredChatgptAccountId = body.preferredChatgptAccountId;
    }
    const updated = oauthStore.updateConfig(patch);
    res.json(createApiSuccessResponse({ config: updated }));
  }));

  router.get('/authorize-preview', asyncHandler(async (req: AuthReq, res) => {
    const origin = resolveCanonicalOrigin(req);
    const validated = await validateAuthorizeParams(req.query as Record<string, unknown>, origin);
    const chatgpt = listLocalChatgptAccounts();
    const activeAccount = chatgpt.accounts.find(
      (a) => a.id === (validated.config.preferredChatgptAccountId || chatgpt.activeAccountId),
    ) ?? null;

    res.json(createApiSuccessResponse({
      client: {
        clientId: validated.client.clientId,
        clientName: validated.client.clientName,
        registrationSource: validated.client.registrationSource,
      },
      redirectUri: validated.redirectUri,
      redirectHost: new URL(validated.redirectUri).host,
      resource: validated.resource,
      state: validated.state,
      scopes: validated.resolvedScopes,
      allowedScopes: validated.config.allowedScopes,
      maxPermissionMode: validated.config.maxPermissionMode,
      localChatgptAccount: activeAccount,
      user: {
        id: req.user?.id ?? req.user?.userId ?? null,
        username: req.user?.username ?? (IS_PLATFORM ? 'owner' : 'user'),
      },
    }));
  }));

  router.post('/authorize-decision', asyncHandler(async (req: AuthReq, res) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const decision = body.decision === 'approve' ? 'approve' : 'deny';
    const origin = resolveCanonicalOrigin(req);
    const validated = await validateAuthorizeParams(body, origin);
    const redirect = new URL(validated.redirectUri);

    if (decision === 'deny') {
      redirect.searchParams.set('error', 'access_denied');
      redirect.searchParams.set('error_description', 'Authorization denied by mintcli user.');
      if (validated.state) redirect.searchParams.set('state', validated.state);
      redirect.searchParams.set('iss', origin);
      res.json(createApiSuccessResponse({ decision: 'deny', redirectUrl: redirect.toString() }));
      return;
    }

    const requestedGrantScopes = Array.isArray(body.scopes)
      ? body.scopes.filter((s): s is ExternalMcpScope =>
          isExternalMcpScope(s) && validated.config.allowedScopes.includes(s),
        )
      : validated.resolvedScopes;
    const finalScopes = requestedGrantScopes.length > 0 ? requestedGrantScopes : ['mintcli:read' as ExternalMcpScope];

    const numericUserId = Number(req.user?.id ?? req.user?.userId ?? 1);
    const { code, expiresAt } = oauthStore.createAuthorizationCode({
      clientId: validated.client.clientId,
      userId: Number.isFinite(numericUserId) ? numericUserId : 1,
      redirectUri: validated.redirectUri,
      scopes: finalScopes,
      resource: validated.resource,
      codeChallenge: validated.codeChallenge,
    });

    redirect.searchParams.set('code', code);
    if (validated.state) redirect.searchParams.set('state', validated.state);
    // RFC 9207: required so ChatGPT uses its stable connector_platform_oauth_redirect URI.
    redirect.searchParams.set('iss', origin);

    res.json(createApiSuccessResponse({
      decision: 'approve',
      redirectUrl: redirect.toString(),
      scopes: finalScopes,
      expiresAt,
    }));
  }));

  router.delete('/tokens/:id', asyncHandler(async (req, res) => {
    const revoked = oauthStore.revokeTokenById(String(req.params.id || ''));
    res.json(createApiSuccessResponse({ revoked }));
  }));

  router.post('/tokens/revoke-all', asyncHandler(async (_req, res) => {
    const count = oauthStore.revokeAllTokens();
    res.json(createApiSuccessResponse({ revokedCount: count }));
  }));

  router.post('/self-check', asyncHandler(async (req, res) => {
    const requestOrigin = resolveCanonicalOrigin(req);
    const publicOrigins = getKnownPublicOrigins();
    const canonicalOrigin = publicOrigins[0] || requestOrigin;
    const config = oauthStore.getConfig();
    const protectedMeta = buildProtectedResourceMetadata(canonicalOrigin);
    const vpsProtectedMeta = buildProtectedResourceMetadata(canonicalOrigin, '/mcp/vps');
    const authServerMeta = buildAuthorizationServerMetadata(canonicalOrigin);
    const chatgpt = listLocalChatgptAccounts();
    const authorizedChatgpt = chatgpt.accounts.find((a) => a.authorized);
    const vpsFleet = opsMonitorService.listControllableVpsHosts();

    const checks = [
      {
        id: 'dots_enabled',
        label: 'ChatGPT Dots OAuth 2.1 入口已启用',
        ok: config.enabled,
        detail: config.enabled ? `允许 scopes: ${config.allowedScopes.join(', ')}` : '当前处于关闭状态',
      },
      {
        id: 'https_origin',
        label: '公网 HTTPS 域名就绪',
        ok: canonicalOrigin.startsWith('https://'),
        detail: `${canonicalOrigin}/mcp`,
      },
      {
        id: 'vps_control_endpoint',
        label: 'VPS 直控专用端口就绪 (/mcp/vps)',
        ok: vpsProtectedMeta.resource === `${canonicalOrigin}/mcp/vps`,
        detail: `${canonicalOrigin}/mcp/vps · 本机 ${vpsFleet.local.hostname} + ${vpsFleet.activeRemoteCount} 台活跃远端 VPS`,
      },
      {
        id: 'protected_resource_metadata',
        label: 'Protected Resource Metadata (RFC 9728)',
        ok: protectedMeta.resource === `${canonicalOrigin}/mcp` && protectedMeta.authorization_servers[0] === canonicalOrigin,
        detail: `${canonicalOrigin}/.well-known/oauth-protected-resource`,
      },
      {
        id: 'oauth_as_metadata',
        label: 'OAuth 2.1 AS Metadata (PKCE S256 / RFC 9207 / CIMD / DCR)',
        ok:
          authServerMeta.code_challenge_methods_supported.includes('S256')
          && authServerMeta.authorization_response_iss_parameter_supported === true
          && authServerMeta.client_id_metadata_document_supported === true
          && Boolean(authServerMeta.registration_endpoint),
        detail: `${canonicalOrigin}/.well-known/oauth-authorization-server`,
      },
      {
        id: 'local_chatgpt_account',
        label: '本机 ChatGPT 账号已就绪',
        ok: Boolean(authorizedChatgpt),
        detail: authorizedChatgpt
          ? `${authorizedChatgpt.name}${authorizedChatgpt.email ? ` (${authorizedChatgpt.email})` : ''}${authorizedChatgpt.subscriptionTier ? ` · ${authorizedChatgpt.subscriptionTier}` : ''}`
          : '未检测到已授权的本机 ChatGPT 账号',
      },
    ];

    res.json(createApiSuccessResponse({
      ok: checks.every((c) => c.ok),
      canonicalOrigin,
      mcpUrl: `${canonicalOrigin}/mcp`,
      vpsMcpUrl: `${canonicalOrigin}/mcp/vps`,
      checks,
    }));
  }));

  return router;
}
