import { constants, createHash, createPublicKey, randomBytes, randomUUID, timingSafeEqual, verify as cryptoVerify } from 'node:crypto';
import net from 'node:net';

import type Database from 'better-sqlite3';

import { accessRouteStatus } from '@/modules/access-routes/index.js';
import { connectionService } from '@/modules/codex-connections/index.js';
import { appConfigDb, getConnection } from '@/modules/database/index.js';
import { AppError } from '@/shared/utils.js';

import {
  DEFAULT_DOTS_CONFIG,
  EXTERNAL_MCP_SCOPES,
  isExternalMcpScope,
  isPermissionCeiling,
  type DotsConfig,
  type ExternalMcpScope,
  type LocalChatgptAccountSummary,
  type OAuthClientRecord,
  type OAuthCodeRecord,
  type OAuthTokenRecord,
  type PublicOAuthTokenSummary,
  type ValidatedOAuthAccess,
} from './oauth.types.js';

const DOTS_CONFIG_KEY = 'external_mcp_dots_config_v1';
const CODE_TTL_MS = 5 * 60_000;
const ACCESS_TOKEN_TTL_SEC = 24 * 60 * 60;
const REFRESH_TOKEN_TTL_SEC = 30 * 24 * 60 * 60;
const MAX_CIMD_BYTES = 64 * 1024;
const JWKS_CACHE_TTL_MS = 5 * 60_000;
const JWT_ASSERTION_TYPE = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';
const jwksCache = new Map<string, { keys: Record<string, unknown>[]; expiresAt: number }>();

const TRUSTED_OAUTH_DOMAINS = ['chatgpt.com', 'openai.com'] as const;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS mcp_oauth_clients (
  client_id TEXT PRIMARY KEY,
  client_secret_hash TEXT,
  client_name TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,
  grant_types TEXT NOT NULL,
  token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none',
  registration_source TEXT NOT NULL DEFAULT 'dcr',
  metadata_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mcp_oauth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  user_id INTEGER NOT NULL,
  redirect_uri TEXT NOT NULL,
  scope TEXT NOT NULL,
  resource TEXT,
  code_challenge TEXT NOT NULL,
  code_challenge_method TEXT NOT NULL DEFAULT 'S256',
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mcp_oauth_codes_client ON mcp_oauth_codes(client_id, expires_at);

CREATE TABLE IF NOT EXISTS mcp_oauth_tokens (
  id TEXT PRIMARY KEY,
  token_hash TEXT UNIQUE NOT NULL,
  refresh_token_hash TEXT UNIQUE,
  client_id TEXT NOT NULL,
  client_name TEXT NOT NULL,
  user_id INTEGER NOT NULL,
  scope TEXT NOT NULL,
  resource TEXT,
  expires_at TEXT NOT NULL,
  refresh_expires_at TEXT,
  last_used_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mcp_oauth_tokens_user ON mcp_oauth_tokens(user_id, created_at DESC);
`;

const initializedDbs = new WeakSet<Database.Database>();
const memoryClients = new Map<string, OAuthClientRecord>();
const memoryCodes = new Map<string, OAuthCodeRecord>();
const memoryTokens = new Map<string, OAuthTokenRecord>();
let memoryDotsConfig: DotsConfig | null = null;
let customCimdFetch: typeof fetch | null = null;

function shouldUseMemoryOnly(): boolean {
  const isNodeTest =
    process.env.NODE_ENV === 'test'
    || Boolean(process.env.NODE_TEST_CONTEXT)
    || process.execArgv.includes('--test')
    || process.argv.includes('--test');
  return isNodeTest && !process.env.DATABASE_PATH;
}

function openDb(): Database.Database | null {
  if (shouldUseMemoryOnly()) return null;
  try {
    const db = getConnection();
    if (!db.open) return null;
    if (!initializedDbs.has(db)) {
      db.exec(SCHEMA_SQL);
      initializedDbs.add(db);
    }
    return db;
  } catch {
    return null;
  }
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function sha256Base64Url(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('base64url');
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.byteLength !== bufB.byteLength) return false;
  return timingSafeEqual(bufA, bufB);
}

export function isTrustedOAuthHost(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase();
  return TRUSTED_OAUTH_DOMAINS.some((domain) => lower === domain || lower.endsWith(`.${domain}`));
}

export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.trim().toLowerCase());
}

function isPrivateOrLocalAddress(hostname: string): boolean {
  const clean = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!clean) return true;
  if (clean === 'localhost' || clean.endsWith('.local') || clean.endsWith('.internal')) return true;
  const ipKind = net.isIP(clean);
  if (ipKind === 4) {
    const [a, b] = clean.split('.').map(Number);
    return (
      a === 0
      || a === 10
      || a === 127
      || a >= 224
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 100 && b >= 64 && b <= 127)
    );
  }
  if (ipKind === 6) {
    return clean === '::1' || clean.startsWith('fc') || clean.startsWith('fd') || clean.startsWith('fe80');
  }
  return false;
}

export function validateRedirectUri(rawUri: string, allowArbitraryRedirectUris: boolean): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUri.trim());
  } catch {
    throw new AppError(`Invalid redirect_uri: "${rawUri}".`, { code: 'INVALID_REDIRECT_URI', statusCode: 400 });
  }
  if (parsed.username || parsed.password || parsed.hash) {
    throw new AppError('redirect_uri must not contain credentials or fragment.', {
      code: 'INVALID_REDIRECT_URI',
      statusCode: 400,
    });
  }
  const loopback = isLoopbackHost(parsed.hostname);
  if (parsed.protocol === 'http:') {
    if (!loopback) {
      throw new AppError('Non-loopback redirect_uri must use https.', {
        code: 'INVALID_REDIRECT_URI',
        statusCode: 400,
      });
    }
    return parsed.toString();
  }
  if (parsed.protocol !== 'https:') {
    throw new AppError('redirect_uri must use https (or http for localhost).', {
      code: 'INVALID_REDIRECT_URI',
      statusCode: 400,
    });
  }
  if (!allowArbitraryRedirectUris && !loopback && !isTrustedOAuthHost(parsed.hostname)) {
    throw new AppError(
      `redirect_uri host "${parsed.hostname}" is not in the trusted ChatGPT/OpenAI allowlist.`,
      { code: 'REDIRECT_URI_NOT_ALLOWED', statusCode: 400 },
    );
  }
  return parsed.toString();
}

export function matchesRegisteredRedirectUri(registeredUris: string[], candidate: string): boolean {
  if (registeredUris.includes(candidate)) return true;
  // RFC 8252 Section 7.3: loopback redirect URIs may vary by ephemeral port.
  let candUrl: URL;
  try {
    candUrl = new URL(candidate);
  } catch {
    return false;
  }
  if (!isLoopbackHost(candUrl.hostname)) return false;
  return registeredUris.some((reg) => {
    try {
      const regUrl = new URL(reg);
      return (
        regUrl.protocol === candUrl.protocol
        && regUrl.hostname === candUrl.hostname
        && regUrl.pathname === candUrl.pathname
        && regUrl.search === candUrl.search
      );
    } catch {
      return false;
    }
  });
}

export function normalizeResourceUri(raw: string): string {
  const parsed = new URL(raw.trim());
  parsed.hash = '';
  const path = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin.toLowerCase()}${path}`;
}

export function getKnownPublicOrigins(): string[] {
  try {
    const status = accessRouteStatus();
    return status.routes.map((route) => route.origin.replace(/\/+$/, ''));
  } catch {
    return [];
  }
}

export function isValidResourceForOrigin(resource: string, canonicalOrigin: string): boolean {
  let normalized: string;
  try {
    normalized = normalizeResourceUri(resource);
  } catch {
    return false;
  }
  const origins = new Set<string>([
    canonicalOrigin.replace(/\/+$/, '').toLowerCase(),
    ...getKnownPublicOrigins().map((o) => o.toLowerCase()),
  ]);
  for (const origin of origins) {
    if (
      normalized === origin
      || normalized === `${origin}/mcp`
      || normalized === `${origin}/mcp/vps`
      || normalized === `${origin}/api/external-mcp`
      || normalized === `${origin}/api/external-mcp/vps`
    ) {
      return true;
    }
  }
  return false;
}

export function normalizeDotsConfig(raw: Partial<DotsConfig> | null | undefined): DotsConfig {
  const allowedScopesRaw = Array.isArray(raw?.allowedScopes)
    ? raw.allowedScopes.filter((s): s is ExternalMcpScope => isExternalMcpScope(s))
    : DEFAULT_DOTS_CONFIG.allowedScopes;
  const dedupedScopes = Array.from(new Set(allowedScopesRaw));
  return {
    enabled: typeof raw?.enabled === 'boolean' ? raw.enabled : DEFAULT_DOTS_CONFIG.enabled,
    allowedScopes: dedupedScopes.length > 0 ? dedupedScopes : ['mintcli:read'],
    maxPermissionMode: isPermissionCeiling(raw?.maxPermissionMode)
      ? raw.maxPermissionMode
      : DEFAULT_DOTS_CONFIG.maxPermissionMode,
    allowArbitraryRedirectUris:
      typeof raw?.allowArbitraryRedirectUris === 'boolean'
        ? raw.allowArbitraryRedirectUris
        : DEFAULT_DOTS_CONFIG.allowArbitraryRedirectUris,
    preferredChatgptAccountId:
      typeof raw?.preferredChatgptAccountId === 'string' && raw.preferredChatgptAccountId.trim()
        ? raw.preferredChatgptAccountId.trim()
        : null,
  };
}

export function resolveScopesForGrant(
  requestedScopeStr: string | undefined,
  allowedScopes: ExternalMcpScope[],
): ExternalMcpScope[] {
  const allowedSet = new Set<ExternalMcpScope>(allowedScopes);
  const tokens = (requestedScopeStr || '')
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  if (tokens.length === 0) {
    return [...allowedScopes];
  }

  const requestedMintcliScopes = tokens.filter((t) => t.startsWith('mintcli:'));
  if (requestedMintcliScopes.length === 0) {
    // Client requested generic OAuth scopes (e.g., `openid`, `offline_access`, `mcp:tools`)
    // without mintcli-specific scopes: grant configured allowed scopes.
    return [...allowedScopes];
  }

  const permitted = Array.from(
    new Set(requestedMintcliScopes.filter((s): s is ExternalMcpScope => isExternalMcpScope(s) && allowedSet.has(s))),
  );
  if (permitted.length === 0) {
    throw new AppError(
      `Requested scope(s) "${requestedMintcliScopes.join(' ')}" are not permitted by this mintcli instance.`,
      { code: 'INVALID_SCOPE', statusCode: 400 },
    );
  }
  return permitted;
}

export function listLocalChatgptAccounts(): {
  activeAccountId: string | null;
  accounts: LocalChatgptAccountSummary[];
} {
  try {
    const listed = connectionService.list();
    const chatgptConnections = listed.connections.filter((item) => item.kind === 'chatgpt');
    const accounts: LocalChatgptAccountSummary[] = chatgptConnections.map((item) => ({
      id: item.id,
      name: item.name,
      email: item.email || '',
      subscriptionTier: item.subscriptionTier || null,
      authorized: Boolean(item.authorized),
      active: item.id === listed.activeId,
    }));
    const active = accounts.find((a) => a.active) ?? accounts[0] ?? null;
    return {
      activeAccountId: active?.id ?? null,
      accounts,
    };
  } catch {
    return { activeAccountId: null, accounts: [] };
  }
}

function rowToClient(row: Record<string, unknown>): OAuthClientRecord {
  return {
    clientId: String(row.client_id),
    clientSecretHash: row.client_secret_hash ? String(row.client_secret_hash) : null,
    clientName: String(row.client_name),
    redirectUris: JSON.parse(String(row.redirect_uris)) as string[],
    grantTypes: JSON.parse(String(row.grant_types)) as string[],
    tokenEndpointAuthMethod: String(row.token_endpoint_auth_method) as OAuthClientRecord['tokenEndpointAuthMethod'],
    registrationSource: String(row.registration_source) as 'dcr' | 'cimd',
    metadataJson: row.metadata_json ? String(row.metadata_json) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function rowToCode(row: Record<string, unknown>): OAuthCodeRecord {
  return {
    codeHash: String(row.code_hash),
    clientId: String(row.client_id),
    userId: Number(row.user_id),
    redirectUri: String(row.redirect_uri),
    scope: String(row.scope),
    resource: row.resource ? String(row.resource) : null,
    codeChallenge: String(row.code_challenge),
    codeChallengeMethod: 'S256',
    expiresAt: String(row.expires_at),
    consumedAt: row.consumed_at ? String(row.consumed_at) : null,
    createdAt: String(row.created_at),
  };
}

function rowToToken(row: Record<string, unknown>): OAuthTokenRecord {
  return {
    id: String(row.id),
    tokenHash: String(row.token_hash),
    refreshTokenHash: row.refresh_token_hash ? String(row.refresh_token_hash) : null,
    clientId: String(row.client_id),
    clientName: String(row.client_name),
    userId: Number(row.user_id),
    scope: String(row.scope),
    resource: row.resource ? String(row.resource) : null,
    expiresAt: String(row.expires_at),
    refreshExpiresAt: row.refresh_expires_at ? String(row.refresh_expires_at) : null,
    lastUsedAt: row.last_used_at ? String(row.last_used_at) : null,
    revokedAt: row.revoked_at ? String(row.revoked_at) : null,
    createdAt: String(row.created_at),
  };
}

function toPublicTokenSummary(record: OAuthTokenRecord): PublicOAuthTokenSummary {
  const now = Date.now();
  const expiresMs = Date.parse(record.expiresAt);
  const refreshExpiresMs = record.refreshExpiresAt ? Date.parse(record.refreshExpiresAt) : 0;
  const active = !record.revokedAt && (expiresMs > now || refreshExpiresMs > now);
  const scopes = record.scope
    .split(/\s+/)
    .filter((s): s is ExternalMcpScope => isExternalMcpScope(s));
  return {
    id: record.id,
    clientId: record.clientId,
    clientName: record.clientName,
    userId: record.userId,
    scopes,
    resource: record.resource,
    expiresAt: record.expiresAt,
    refreshExpiresAt: record.refreshExpiresAt,
    lastUsedAt: record.lastUsedAt,
    revokedAt: record.revokedAt,
    createdAt: record.createdAt,
    active,
  };
}

function saveClient(record: OAuthClientRecord): OAuthClientRecord {
  const db = openDb();
  if (!db) {
    memoryClients.set(record.clientId, { ...record });
    return record;
  }
  db.prepare(
    `INSERT INTO mcp_oauth_clients (
      client_id, client_secret_hash, client_name, redirect_uris, grant_types,
      token_endpoint_auth_method, registration_source, metadata_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(client_id) DO UPDATE SET
      client_secret_hash = excluded.client_secret_hash,
      client_name = excluded.client_name,
      redirect_uris = excluded.redirect_uris,
      grant_types = excluded.grant_types,
      token_endpoint_auth_method = excluded.token_endpoint_auth_method,
      registration_source = excluded.registration_source,
      metadata_json = excluded.metadata_json,
      updated_at = excluded.updated_at`,
  ).run(
    record.clientId,
    record.clientSecretHash,
    record.clientName,
    JSON.stringify(record.redirectUris),
    JSON.stringify(record.grantTypes),
    record.tokenEndpointAuthMethod,
    record.registrationSource,
    record.metadataJson,
    record.createdAt,
    record.updatedAt,
  );
  return record;
}

export const oauthStore = {
  getConfig(): DotsConfig {
    if (shouldUseMemoryOnly()) {
      return memoryDotsConfig ? { ...memoryDotsConfig } : { ...DEFAULT_DOTS_CONFIG };
    }
    try {
      const raw = appConfigDb.get(DOTS_CONFIG_KEY);
      if (!raw) return { ...DEFAULT_DOTS_CONFIG };
      return normalizeDotsConfig(JSON.parse(raw) as Partial<DotsConfig>);
    } catch {
      return { ...DEFAULT_DOTS_CONFIG };
    }
  },

  updateConfig(patch: Partial<DotsConfig>): DotsConfig {
    const current = this.getConfig();
    const merged = normalizeDotsConfig({ ...current, ...patch });
    if (shouldUseMemoryOnly()) {
      memoryDotsConfig = merged;
      return { ...merged };
    }
    appConfigDb.set(DOTS_CONFIG_KEY, JSON.stringify(merged));
    return merged;
  },

  getClient(clientId: string): OAuthClientRecord | null {
    const normalized = clientId.trim();
    if (!normalized) return null;
    const db = openDb();
    if (!db) {
      const found = memoryClients.get(normalized);
      return found ? { ...found } : null;
    }
    const row = db
      .prepare('SELECT * FROM mcp_oauth_clients WHERE client_id = ?')
      .get(normalized) as Record<string, unknown> | undefined;
    return row ? rowToClient(row) : null;
  },

  /**
   * Resolves an OAuth client from either local DCR storage or a Client ID
   * Metadata Document (CIMD) HTTPS URL per draft-ietf-oauth-client-id-metadata-document.
   */
  async resolveClient(clientId: string): Promise<OAuthClientRecord> {
    const trimmed = clientId.trim();
    if (!trimmed) {
      throw new AppError('client_id is required.', { code: 'INVALID_CLIENT', statusCode: 400 });
    }
    const existing = this.getClient(trimmed);
    if (existing && existing.registrationSource === 'dcr') {
      return existing;
    }

    if (trimmed.startsWith('https://')) {
      const config = this.getConfig();
      let cimdUrl: URL;
      try {
        cimdUrl = new URL(trimmed);
      } catch {
        throw new AppError('Invalid CIMD client_id URL.', { code: 'INVALID_CLIENT', statusCode: 400 });
      }
      if (cimdUrl.protocol !== 'https:' || !cimdUrl.pathname || cimdUrl.pathname === '/' || cimdUrl.username || cimdUrl.password) {
        throw new AppError('CIMD client_id must be an https URL with a path.', {
          code: 'INVALID_CLIENT',
          statusCode: 400,
        });
      }
      if (!config.allowArbitraryRedirectUris && !isTrustedOAuthHost(cimdUrl.hostname)) {
        throw new AppError(`CIMD host "${cimdUrl.hostname}" is not in the trusted ChatGPT/OpenAI allowlist.`, {
          code: 'INVALID_CLIENT',
          statusCode: 400,
        });
      }
      if (!customCimdFetch && isPrivateOrLocalAddress(cimdUrl.hostname)) {
        throw new AppError('CIMD URL cannot target a private or loopback address.', {
          code: 'INVALID_CLIENT',
          statusCode: 400,
        });
      }

      const fetchFn = customCimdFetch ?? fetch;
      let docText: string;
      try {
        const resp = await fetchFn(cimdUrl.toString(), {
          method: 'GET',
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(5000),
        });
        if (!resp.ok) {
          throw new Error(`HTTP ${resp.status}`);
        }
        docText = await resp.text();
      } catch (err) {
        if (existing) {
          return existing;
        }
        throw new AppError(
          `Failed to fetch client metadata document "${trimmed}": ${err instanceof Error ? err.message : String(err)}`,
          { code: 'INVALID_CLIENT', statusCode: 400 },
        );
      }

      if (Buffer.byteLength(docText, 'utf8') > MAX_CIMD_BYTES) {
        throw new AppError('Client metadata document exceeds maximum size.', {
          code: 'INVALID_CLIENT',
          statusCode: 400,
        });
      }

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(docText) as Record<string, unknown>;
      } catch {
        throw new AppError('Client metadata document is not valid JSON.', {
          code: 'INVALID_CLIENT',
          statusCode: 400,
        });
      }

      if (parsed.client_id !== trimmed) {
        throw new AppError('CIMD document client_id does not match the document URL.', {
          code: 'INVALID_CLIENT',
          statusCode: 400,
        });
      }
      const rawUris = Array.isArray(parsed.redirect_uris) ? parsed.redirect_uris : [];
      if (rawUris.length === 0 || rawUris.length > 20) {
        throw new AppError('CIMD document must provide between 1 and 20 redirect_uris.', {
          code: 'INVALID_CLIENT',
          statusCode: 400,
        });
      }
      const validatedUris = rawUris.map((uri) =>
        validateRedirectUri(String(uri), config.allowArbitraryRedirectUris),
      );
      const authMethod = parsed.token_endpoint_auth_method;
      const supportedMethods = Array.isArray(parsed.token_endpoint_auth_methods_supported)
        ? parsed.token_endpoint_auth_methods_supported.map((item) => String(item).trim())
        : [];
      let resolvedAuthMethod: OAuthClientRecord['tokenEndpointAuthMethod'] = 'none';
      if (authMethod === undefined || authMethod === 'none') {
        resolvedAuthMethod = 'none';
      } else if (authMethod === 'private_key_jwt') {
        const hasInlineJwks = Boolean(
          parsed.jwks
          && typeof parsed.jwks === 'object'
          && Array.isArray((parsed.jwks as { keys?: unknown }).keys)
          && (parsed.jwks as { keys: unknown[] }).keys.length > 0,
        );
        const rawJwksUri = typeof parsed.jwks_uri === 'string' ? parsed.jwks_uri.trim() : '';
        if (rawJwksUri) {
          let jwksUrl: URL;
          try {
            jwksUrl = new URL(rawJwksUri);
          } catch {
            throw new AppError('CIMD document contains an invalid jwks_uri.', {
              code: 'INVALID_CLIENT',
              statusCode: 400,
            });
          }
          if (jwksUrl.protocol !== 'https:' || (!customCimdFetch && isPrivateOrLocalAddress(jwksUrl.hostname))) {
            throw new AppError('CIMD jwks_uri must be a public https URL.', {
              code: 'INVALID_CLIENT',
              statusCode: 400,
            });
          }
        }
        if (!hasInlineJwks && !rawJwksUri && !supportedMethods.includes('none')) {
          throw new AppError('CIMD private_key_jwt clients must provide jwks_uri or jwks.', {
            code: 'INVALID_CLIENT',
            statusCode: 400,
          });
        }
        resolvedAuthMethod = hasInlineJwks || rawJwksUri ? 'private_key_jwt' : 'none';
      } else if (supportedMethods.includes('none')) {
        resolvedAuthMethod = 'none';
      } else {
        throw new AppError(
          `CIMD clients must use token_endpoint_auth_method "none" or "private_key_jwt" (got "${String(authMethod)}").`,
          {
            code: 'INVALID_CLIENT',
            statusCode: 400,
          },
        );
      }
      const nowIso = new Date().toISOString();
      const record: OAuthClientRecord = {
        clientId: trimmed,
        clientSecretHash: null,
        clientName: typeof parsed.client_name === 'string' && parsed.client_name.trim()
          ? parsed.client_name.trim().slice(0, 120)
          : cimdUrl.hostname,
        redirectUris: validatedUris,
        grantTypes: ['authorization_code', 'refresh_token'],
        tokenEndpointAuthMethod: resolvedAuthMethod,
        registrationSource: 'cimd',
        metadataJson: JSON.stringify(parsed),
        createdAt: existing?.createdAt ?? nowIso,
        updatedAt: nowIso,
      };
      return saveClient(record);
    }

    if (existing) return existing;
    throw new AppError(`Unknown OAuth client "${trimmed}".`, { code: 'INVALID_CLIENT', statusCode: 400 });
  },

  registerDynamicClient(input: {
    client_name?: unknown;
    redirect_uris?: unknown;
    grant_types?: unknown;
    token_endpoint_auth_method?: unknown;
  }): {
    client: OAuthClientRecord;
    clientSecret: string | null;
  } {
    const config = this.getConfig();
    if (!config.enabled) {
      throw new AppError('ChatGPT Dots OAuth entry is currently disabled.', {
        code: 'OAUTH_DISABLED',
        statusCode: 403,
      });
    }

    const rawUris = Array.isArray(input.redirect_uris) ? input.redirect_uris : [];
    if (rawUris.length === 0 || rawUris.length > 20) {
      throw new AppError('redirect_uris must be a non-empty array of up to 20 URIs.', {
        code: 'INVALID_CLIENT_METADATA',
        statusCode: 400,
      });
    }
    const redirectUris = Array.from(
      new Set(rawUris.map((uri) => validateRedirectUri(String(uri), config.allowArbitraryRedirectUris))),
    );

    const rawAuthMethod = typeof input.token_endpoint_auth_method === 'string'
      ? input.token_endpoint_auth_method.trim()
      : 'none';
    const tokenEndpointAuthMethod =
      rawAuthMethod === 'client_secret_post' || rawAuthMethod === 'client_secret_basic'
        ? rawAuthMethod
        : 'none';

    const rawGrants = Array.isArray(input.grant_types) && input.grant_types.length > 0
      ? input.grant_types.map(String)
      : ['authorization_code', 'refresh_token'];
    const grantTypes = rawGrants.filter((g) => g === 'authorization_code' || g === 'refresh_token');
    if (!grantTypes.includes('authorization_code')) {
      grantTypes.unshift('authorization_code');
    }

    const clientId = `mcp_client_${randomBytes(16).toString('hex')}`;
    const clientSecret = tokenEndpointAuthMethod === 'none'
      ? null
      : `mcp_sec_${randomBytes(24).toString('hex')}`;
    const nowIso = new Date().toISOString();
    const record: OAuthClientRecord = {
      clientId,
      clientSecretHash: clientSecret ? sha256Hex(clientSecret) : null,
      clientName: typeof input.client_name === 'string' && input.client_name.trim()
        ? input.client_name.trim().slice(0, 120)
        : 'ChatGPT Dots Client',
      redirectUris,
      grantTypes,
      tokenEndpointAuthMethod,
      registrationSource: 'dcr',
      metadataJson: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    saveClient(record);
    return { client: record, clientSecret };
  },

  verifyClientCredentials(
    client: OAuthClientRecord,
    providedSecret: string | null,
  ): boolean {
    if (client.tokenEndpointAuthMethod === 'none') {
      return true;
    }
    if (client.tokenEndpointAuthMethod === 'private_key_jwt') {
      return false;
    }
    if (!client.clientSecretHash || !providedSecret) {
      return false;
    }
    return timingSafeStringEqual(sha256Hex(providedSecret), client.clientSecretHash);
  },

  async verifyClientAuthentication(input: {
    client: OAuthClientRecord;
    providedSecret: string | null;
    clientAssertionType?: string | null;
    clientAssertion?: string | null;
    canonicalOrigin: string;
  }): Promise<boolean> {
    const { client, providedSecret, clientAssertionType, clientAssertion, canonicalOrigin } = input;
    if (client.tokenEndpointAuthMethod === 'none') {
      return true;
    }
    if (client.tokenEndpointAuthMethod !== 'private_key_jwt') {
      return this.verifyClientCredentials(client, providedSecret);
    }

    let metadata: Record<string, unknown> = {};
    if (client.metadataJson) {
      try {
        metadata = JSON.parse(client.metadataJson) as Record<string, unknown>;
      } catch {
        metadata = {};
      }
    }

    // If the client omitted client_assertion, allow fallback only when its CIMD
    // explicitly declared "none" in token_endpoint_auth_methods_supported (PKCE S256 still enforced).
    if (!clientAssertion) {
      const supported = Array.isArray(metadata.token_endpoint_auth_methods_supported)
        ? metadata.token_endpoint_auth_methods_supported.map(String)
        : [];
      return supported.includes('none');
    }

    if (clientAssertionType && clientAssertionType !== JWT_ASSERTION_TYPE) {
      return false;
    }

    const segments = clientAssertion.trim().split('.');
    if (segments.length !== 3) return false;
    const [headerB64, payloadB64, sigB64] = segments;

    let header: Record<string, unknown>;
    let payload: Record<string, unknown>;
    try {
      header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8')) as Record<string, unknown>;
      payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as Record<string, unknown>;
    } catch {
      return false;
    }

    const alg = typeof header.alg === 'string' ? header.alg : '';
    const kid = typeof header.kid === 'string' ? header.kid : '';
    const algMap: Record<string, { digest: string; pss?: boolean; ecdsa?: boolean }> = {
      RS256: { digest: 'sha256' },
      RS384: { digest: 'sha384' },
      RS512: { digest: 'sha512' },
      PS256: { digest: 'sha256', pss: true },
      PS384: { digest: 'sha384', pss: true },
      PS512: { digest: 'sha512', pss: true },
      ES256: { digest: 'sha256', ecdsa: true },
      ES384: { digest: 'sha384', ecdsa: true },
      ES512: { digest: 'sha512', ecdsa: true },
    };
    const algSpec = algMap[alg];
    if (!algSpec) return false;

    if (payload.iss !== client.clientId || payload.sub !== client.clientId) {
      return false;
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const exp = typeof payload.exp === 'number' ? payload.exp : 0;
    if (!exp || exp < nowSec - 60) {
      return false;
    }
    if (typeof payload.nbf === 'number' && payload.nbf > nowSec + 60) {
      return false;
    }

    const origins = new Set<string>([
      canonicalOrigin.replace(/\/+$/, '').toLowerCase(),
      ...getKnownPublicOrigins().map((o) => o.replace(/\/+$/, '').toLowerCase()),
    ]);
    const validAudiences = new Set<string>();
    for (const orig of origins) {
      validAudiences.add(orig);
      validAudiences.add(`${orig}/oauth/token`);
      validAudiences.add(`${orig}/mcp`);
    }
    const rawAud = Array.isArray(payload.aud)
      ? payload.aud.map(String)
      : typeof payload.aud === 'string'
        ? [payload.aud]
        : [];
    const audOk = rawAud.some((aud) => validAudiences.has(aud.trim().replace(/\/+$/, '').toLowerCase()));
    if (!audOk) {
      return false;
    }

    // Resolve JWKS from inline jwks or jwks_uri
    let keys: Record<string, unknown>[] = [];
    if (metadata.jwks && typeof metadata.jwks === 'object' && Array.isArray((metadata.jwks as { keys?: unknown }).keys)) {
      keys = (metadata.jwks as { keys: Record<string, unknown>[] }).keys;
    } else if (typeof metadata.jwks_uri === 'string' && metadata.jwks_uri.trim()) {
      const jwksUri = metadata.jwks_uri.trim();
      const cached = jwksCache.get(jwksUri);
      if (cached && cached.expiresAt > Date.now()) {
        keys = cached.keys;
      } else {
        try {
          const jwksUrl = new URL(jwksUri);
          if (jwksUrl.protocol !== 'https:' || (!customCimdFetch && isPrivateOrLocalAddress(jwksUrl.hostname))) {
            return false;
          }
          const fetchFn = customCimdFetch ?? fetch;
          const resp = await fetchFn(jwksUri, {
            method: 'GET',
            headers: { Accept: 'application/json' },
            signal: AbortSignal.timeout(5000),
          });
          if (!resp.ok) return false;
          const jwksDoc = (await resp.json()) as { keys?: unknown };
          if (!Array.isArray(jwksDoc.keys)) return false;
          keys = jwksDoc.keys.filter((k): k is Record<string, unknown> => Boolean(k && typeof k === 'object'));
          jwksCache.set(jwksUri, { keys, expiresAt: Date.now() + JWKS_CACHE_TTL_MS });
        } catch {
          return false;
        }
      }
    }
    if (keys.length === 0) return false;

    const candidates = kid ? keys.filter((k) => k.kid === kid) : keys;
    const keysToTry = candidates.length > 0 ? candidates : keys;
    const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, 'utf8');
    const signature = Buffer.from(sigB64, 'base64url');

    for (const jwk of keysToTry) {
      try {
        const publicKey = createPublicKey({ key: jwk as unknown as import('node:crypto').JsonWebKey, format: 'jwk' });
        const ok = algSpec.pss
          ? cryptoVerify(
              algSpec.digest,
              signingInput,
              { key: publicKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST },
              signature,
            )
          : algSpec.ecdsa
            ? cryptoVerify(algSpec.digest, signingInput, { key: publicKey, dsaEncoding: 'ieee-p1363' }, signature)
            : cryptoVerify(algSpec.digest, signingInput, publicKey, signature);
        if (ok) return true;
      } catch {
        continue;
      }
    }
    return false;
  },

  createAuthorizationCode(input: {
    clientId: string;
    userId: number;
    redirectUri: string;
    scopes: ExternalMcpScope[];
    resource: string | null;
    codeChallenge: string;
  }): { code: string; expiresAt: string } {
    const code = `mcpa_${randomBytes(24).toString('hex')}`;
    const codeHash = sha256Hex(code);
    const now = Date.now();
    const createdAt = new Date(now).toISOString();
    const expiresAt = new Date(now + CODE_TTL_MS).toISOString();
    const record: OAuthCodeRecord = {
      codeHash,
      clientId: input.clientId,
      userId: input.userId,
      redirectUri: input.redirectUri,
      scope: input.scopes.join(' '),
      resource: input.resource,
      codeChallenge: input.codeChallenge,
      codeChallengeMethod: 'S256',
      expiresAt,
      consumedAt: null,
      createdAt,
    };

    const db = openDb();
    if (!db) {
      memoryCodes.set(codeHash, record);
      return { code, expiresAt };
    }
    db.prepare(
      `INSERT INTO mcp_oauth_codes (
        code_hash, client_id, user_id, redirect_uri, scope, resource,
        code_challenge, code_challenge_method, expires_at, consumed_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    ).run(
      record.codeHash,
      record.clientId,
      record.userId,
      record.redirectUri,
      record.scope,
      record.resource,
      record.codeChallenge,
      record.codeChallengeMethod,
      record.expiresAt,
      record.createdAt,
    );
    return { code, expiresAt };
  },

  exchangeAuthorizationCode(input: {
    code: string;
    client: OAuthClientRecord;
    redirectUri: string;
    codeVerifier: string;
    resource?: string | null;
    canonicalOrigin: string;
  }): {
    accessToken: string;
    refreshToken: string;
    expiresIn: number;
    scope: string;
    tokenRecord: OAuthTokenRecord;
  } {
    const codeHash = sha256Hex(input.code.trim());
    const db = openDb();
    const existing: OAuthCodeRecord | null = !db
      ? (memoryCodes.get(codeHash) ?? null)
      : (() => {
          const row = db
            .prepare('SELECT * FROM mcp_oauth_codes WHERE code_hash = ?')
            .get(codeHash) as Record<string, unknown> | undefined;
          return row ? rowToCode(row) : null;
        })();

    if (!existing) {
      throw new AppError('Invalid authorization code.', { code: 'INVALID_GRANT', statusCode: 400 });
    }
    if (existing.consumedAt) {
      throw new AppError('Authorization code has already been used.', { code: 'INVALID_GRANT', statusCode: 400 });
    }
    if (Date.parse(existing.expiresAt) <= Date.now()) {
      throw new AppError('Authorization code has expired.', { code: 'INVALID_GRANT', statusCode: 400 });
    }
    if (existing.clientId !== input.client.clientId) {
      throw new AppError('Authorization code does not belong to this client.', {
        code: 'INVALID_GRANT',
        statusCode: 400,
      });
    }
    if (existing.redirectUri !== input.redirectUri) {
      throw new AppError('redirect_uri mismatch.', { code: 'INVALID_GRANT', statusCode: 400 });
    }

    const verifier = input.codeVerifier.trim();
    if (verifier.length < 43 || verifier.length > 128) {
      throw new AppError('Invalid PKCE code_verifier.', { code: 'INVALID_GRANT', statusCode: 400 });
    }
    const computedChallenge = sha256Base64Url(verifier);
    if (!timingSafeStringEqual(computedChallenge, existing.codeChallenge)) {
      throw new AppError('PKCE code_verifier validation failed.', { code: 'INVALID_GRANT', statusCode: 400 });
    }

    let boundResource = existing.resource;
    if (input.resource) {
      if (!isValidResourceForOrigin(input.resource, input.canonicalOrigin)) {
        throw new AppError('Invalid target resource.', { code: 'INVALID_TARGET', statusCode: 400 });
      }
      const normRequested = normalizeResourceUri(input.resource);
      if (boundResource && normalizeResourceUri(boundResource) !== normRequested) {
        throw new AppError('Resource parameter does not match the authorization request.', {
          code: 'INVALID_TARGET',
          statusCode: 400,
        });
      }
      boundResource = normRequested;
    }

    const nowIso = new Date().toISOString();
    if (!db) {
      existing.consumedAt = nowIso;
    } else {
      const updated = db
        .prepare('UPDATE mcp_oauth_codes SET consumed_at = ? WHERE code_hash = ? AND consumed_at IS NULL')
        .run(nowIso, codeHash);
      if (updated.changes !== 1) {
        throw new AppError('Authorization code has already been used.', { code: 'INVALID_GRANT', statusCode: 400 });
      }
    }

    return this.mintTokenPair({
      clientId: input.client.clientId,
      clientName: input.client.clientName,
      userId: existing.userId,
      scope: existing.scope,
      resource: boundResource ?? `${input.canonicalOrigin}/mcp`,
    });
  },

  mintTokenPair(input: {
    clientId: string;
    clientName: string;
    userId: number;
    scope: string;
    resource: string | null;
  }): {
    accessToken: string;
    refreshToken: string;
    expiresIn: number;
    scope: string;
    tokenRecord: OAuthTokenRecord;
  } {
    const id = randomUUID();
    const accessToken = `mcpoa_${randomBytes(32).toString('hex')}`;
    const refreshToken = `mcpor_${randomBytes(32).toString('hex')}`;
    const now = Date.now();
    const createdAt = new Date(now).toISOString();
    const expiresAt = new Date(now + ACCESS_TOKEN_TTL_SEC * 1000).toISOString();
    const refreshExpiresAt = new Date(now + REFRESH_TOKEN_TTL_SEC * 1000).toISOString();
    const record: OAuthTokenRecord = {
      id,
      tokenHash: sha256Hex(accessToken),
      refreshTokenHash: sha256Hex(refreshToken),
      clientId: input.clientId,
      clientName: input.clientName,
      userId: input.userId,
      scope: input.scope,
      resource: input.resource,
      expiresAt,
      refreshExpiresAt,
      lastUsedAt: null,
      revokedAt: null,
      createdAt,
    };

    const db = openDb();
    if (!db) {
      memoryTokens.set(record.id, record);
    } else {
      db.prepare(
        `INSERT INTO mcp_oauth_tokens (
          id, token_hash, refresh_token_hash, client_id, client_name, user_id,
          scope, resource, expires_at, refresh_expires_at, last_used_at, revoked_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
      ).run(
        record.id,
        record.tokenHash,
        record.refreshTokenHash,
        record.clientId,
        record.clientName,
        record.userId,
        record.scope,
        record.resource,
        record.expiresAt,
        record.refreshExpiresAt,
        record.createdAt,
      );
    }

    return {
      accessToken,
      refreshToken,
      expiresIn: ACCESS_TOKEN_TTL_SEC,
      scope: record.scope,
      tokenRecord: record,
    };
  },

  rotateRefreshToken(input: {
    refreshToken: string;
    client: OAuthClientRecord;
    requestedScope?: string;
    resource?: string | null;
    canonicalOrigin: string;
  }): {
    accessToken: string;
    refreshToken: string;
    expiresIn: number;
    scope: string;
  } {
    const refreshHash = sha256Hex(input.refreshToken.trim());
    const db = openDb();
    const existing: OAuthTokenRecord | null = !db
      ? (Array.from(memoryTokens.values()).find((t) => t.refreshTokenHash === refreshHash) ?? null)
      : (() => {
          const row = db
            .prepare('SELECT * FROM mcp_oauth_tokens WHERE refresh_token_hash = ?')
            .get(refreshHash) as Record<string, unknown> | undefined;
          return row ? rowToToken(row) : null;
        })();

    if (!existing || existing.revokedAt) {
      throw new AppError('Invalid or revoked refresh token.', { code: 'INVALID_GRANT', statusCode: 400 });
    }
    if (existing.clientId !== input.client.clientId) {
      throw new AppError('Refresh token does not belong to this client.', {
        code: 'INVALID_GRANT',
        statusCode: 400,
      });
    }
    if (existing.refreshExpiresAt && Date.parse(existing.refreshExpiresAt) <= Date.now()) {
      throw new AppError('Refresh token has expired.', { code: 'INVALID_GRANT', statusCode: 400 });
    }

    const grantedScopes = existing.scope
      .split(/\s+/)
      .filter((s): s is ExternalMcpScope => isExternalMcpScope(s));
    const config = this.getConfig();
    const activeAllowed = new Set(config.allowedScopes);
    const effectiveAllowed = grantedScopes.filter((s) => activeAllowed.has(s));
    const nextScopes = input.requestedScope
      ? resolveScopesForGrant(input.requestedScope, effectiveAllowed.length > 0 ? effectiveAllowed : ['mintcli:read'])
      : (effectiveAllowed.length > 0 ? effectiveAllowed : ['mintcli:read']);

    let nextResource = existing.resource;
    if (input.resource) {
      if (!isValidResourceForOrigin(input.resource, input.canonicalOrigin)) {
        throw new AppError('Invalid target resource.', { code: 'INVALID_TARGET', statusCode: 400 });
      }
      const normReq = normalizeResourceUri(input.resource);
      if (nextResource && normalizeResourceUri(nextResource) !== normReq) {
        throw new AppError('Resource mismatch during token refresh.', { code: 'INVALID_TARGET', statusCode: 400 });
      }
      nextResource = normReq;
    }

    const nextAccess = `mcpoa_${randomBytes(32).toString('hex')}`;
    const nextRefresh = `mcpor_${randomBytes(32).toString('hex')}`;
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const nextExpiresAt = new Date(now + ACCESS_TOKEN_TTL_SEC * 1000).toISOString();
    const nextRefreshExpiresAt = new Date(now + REFRESH_TOKEN_TTL_SEC * 1000).toISOString();
    const nextScopeStr = nextScopes.join(' ');

    if (!db) {
      existing.tokenHash = sha256Hex(nextAccess);
      existing.refreshTokenHash = sha256Hex(nextRefresh);
      existing.scope = nextScopeStr;
      existing.resource = nextResource;
      existing.expiresAt = nextExpiresAt;
      existing.refreshExpiresAt = nextRefreshExpiresAt;
      existing.lastUsedAt = nowIso;
    } else {
      db.prepare(
        `UPDATE mcp_oauth_tokens
         SET token_hash = ?, refresh_token_hash = ?, scope = ?, resource = ?,
             expires_at = ?, refresh_expires_at = ?, last_used_at = ?
         WHERE id = ? AND revoked_at IS NULL`,
      ).run(
        sha256Hex(nextAccess),
        sha256Hex(nextRefresh),
        nextScopeStr,
        nextResource,
        nextExpiresAt,
        nextRefreshExpiresAt,
        nowIso,
        existing.id,
      );
    }

    return {
      accessToken: nextAccess,
      refreshToken: nextRefresh,
      expiresIn: ACCESS_TOKEN_TTL_SEC,
      scope: nextScopeStr,
    };
  },

  validateAccessToken(rawToken: string, canonicalOrigin: string): ValidatedOAuthAccess | null {
    const trimmed = rawToken.trim();
    if (!trimmed.startsWith('mcpoa_')) return null;

    const hash = sha256Hex(trimmed);
    const db = openDb();
    const record: OAuthTokenRecord | null = !db
      ? (Array.from(memoryTokens.values()).find((t) => t.tokenHash === hash) ?? null)
      : (() => {
          const row = db
            .prepare('SELECT * FROM mcp_oauth_tokens WHERE token_hash = ?')
            .get(hash) as Record<string, unknown> | undefined;
          return row ? rowToToken(row) : null;
        })();

    if (!record || record.revokedAt) return null;
    if (Date.parse(record.expiresAt) <= Date.now()) return null;
    if (record.resource && !isValidResourceForOrigin(record.resource, canonicalOrigin)) {
      return null;
    }

    const config = this.getConfig();
    if (!config.enabled) {
      throw new AppError('ChatGPT Dots OAuth entry is currently disabled by the server owner.', {
        code: 'OAUTH_DISABLED',
        statusCode: 403,
      });
    }

    const nowIso = new Date().toISOString();
    if (!db) {
      record.lastUsedAt = nowIso;
    } else {
      db.prepare('UPDATE mcp_oauth_tokens SET last_used_at = ? WHERE id = ?').run(nowIso, record.id);
    }

    const allowedSet = new Set<ExternalMcpScope>(config.allowedScopes);
    const scopes = new Set<ExternalMcpScope>(
      record.scope
        .split(/\s+/)
        .filter((s): s is ExternalMcpScope => isExternalMcpScope(s) && allowedSet.has(s)),
    );

    return {
      tokenId: record.id,
      userId: record.userId,
      clientId: record.clientId,
      clientName: record.clientName,
      scopes,
      resource: record.resource,
    };
  },

  revokeRawToken(rawToken: string): boolean {
    const trimmed = rawToken.trim();
    if (!trimmed) return false;
    const hash = sha256Hex(trimmed);
    const nowIso = new Date().toISOString();
    const db = openDb();
    if (!db) {
      let changed = false;
      for (const token of memoryTokens.values()) {
        if ((token.tokenHash === hash || token.refreshTokenHash === hash) && !token.revokedAt) {
          token.revokedAt = nowIso;
          changed = true;
        }
      }
      return changed;
    }
    const result = db
      .prepare(
        `UPDATE mcp_oauth_tokens
         SET revoked_at = ?
         WHERE (token_hash = ? OR refresh_token_hash = ?) AND revoked_at IS NULL`,
      )
      .run(nowIso, hash, hash);
    return result.changes > 0;
  },

  revokeTokenById(id: string): boolean {
    const nowIso = new Date().toISOString();
    const db = openDb();
    if (!db) {
      const token = memoryTokens.get(id);
      if (!token || token.revokedAt) return false;
      token.revokedAt = nowIso;
      return true;
    }
    const result = db
      .prepare('UPDATE mcp_oauth_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
      .run(nowIso, id);
    return result.changes > 0;
  },

  revokeAllTokens(): number {
    const nowIso = new Date().toISOString();
    const db = openDb();
    if (!db) {
      let count = 0;
      for (const token of memoryTokens.values()) {
        if (!token.revokedAt) {
          token.revokedAt = nowIso;
          count += 1;
        }
      }
      return count;
    }
    const result = db
      .prepare('UPDATE mcp_oauth_tokens SET revoked_at = ? WHERE revoked_at IS NULL')
      .run(nowIso);
    return result.changes;
  },

  listTokens(): PublicOAuthTokenSummary[] {
    const db = openDb();
    const records: OAuthTokenRecord[] = !db
      ? Array.from(memoryTokens.values()).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      : (db
          .prepare('SELECT * FROM mcp_oauth_tokens ORDER BY created_at DESC LIMIT 100')
          .all() as Record<string, unknown>[]).map(rowToToken);
    return records.map(toPublicTokenSummary);
  },

  listClients(): Array<{
    clientId: string;
    clientName: string;
    redirectUris: string[];
    registrationSource: 'dcr' | 'cimd';
    createdAt: string;
  }> {
    const db = openDb();
    const records: OAuthClientRecord[] = !db
      ? Array.from(memoryClients.values()).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      : (db
          .prepare('SELECT * FROM mcp_oauth_clients ORDER BY created_at DESC LIMIT 100')
          .all() as Record<string, unknown>[]).map(rowToClient);
    return records.map((c) => ({
      clientId: c.clientId,
      clientName: c.clientName,
      redirectUris: c.redirectUris,
      registrationSource: c.registrationSource,
      createdAt: c.createdAt,
    }));
  },

  _setCimdFetchForTests(fn: typeof fetch | null): void {
    customCimdFetch = fn;
  },

  _resetForTests(): void {
    memoryClients.clear();
    memoryCodes.clear();
    memoryTokens.clear();
    jwksCache.clear();
    memoryDotsConfig = null;
    customCimdFetch = null;
  },
};

export { EXTERNAL_MCP_SCOPES };
