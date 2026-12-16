export const EXTERNAL_MCP_SCOPES = ['mintcli:read', 'mintcli:write', 'mintcli:approve'] as const;

export type ExternalMcpScope = (typeof EXTERNAL_MCP_SCOPES)[number];

export const PERMISSION_CEILINGS = [
  'plan',
  'default',
  'acceptEdits',
  'dontAsk',
  'bypassPermissions',
] as const;

export type PermissionCeiling = (typeof PERMISSION_CEILINGS)[number];

const PERMISSION_RANK: Record<PermissionCeiling, number> = {
  plan: 0,
  default: 1,
  acceptEdits: 2,
  dontAsk: 3,
  bypassPermissions: 4,
};

export type DotsConfig = {
  enabled: boolean;
  allowedScopes: ExternalMcpScope[];
  maxPermissionMode: PermissionCeiling;
  allowArbitraryRedirectUris: boolean;
  preferredChatgptAccountId: string | null;
};

export const DEFAULT_DOTS_CONFIG: DotsConfig = {
  enabled: true,
  allowedScopes: ['mintcli:read', 'mintcli:write', 'mintcli:approve'],
  maxPermissionMode: 'default',
  allowArbitraryRedirectUris: false,
  preferredChatgptAccountId: null,
};

export type OAuthClientRecord = {
  clientId: string;
  clientSecretHash: string | null;
  clientName: string;
  redirectUris: string[];
  grantTypes: string[];
  tokenEndpointAuthMethod: 'none' | 'client_secret_post' | 'client_secret_basic' | 'private_key_jwt';
  registrationSource: 'dcr' | 'cimd';
  metadataJson: string | null;
  createdAt: string;
  updatedAt: string;
};

export type OAuthCodeRecord = {
  codeHash: string;
  clientId: string;
  userId: number;
  redirectUri: string;
  scope: string;
  resource: string | null;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
  expiresAt: string;
  consumedAt: string | null;
  createdAt: string;
};

export type OAuthTokenRecord = {
  id: string;
  tokenHash: string;
  refreshTokenHash: string | null;
  clientId: string;
  clientName: string;
  userId: number;
  scope: string;
  resource: string | null;
  expiresAt: string;
  refreshExpiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
};

export type PublicOAuthTokenSummary = {
  id: string;
  clientId: string;
  clientName: string;
  userId: number;
  scopes: ExternalMcpScope[];
  resource: string | null;
  expiresAt: string;
  refreshExpiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  active: boolean;
};

export type ValidatedOAuthAccess = {
  tokenId: string;
  userId: number;
  clientId: string;
  clientName: string;
  scopes: Set<ExternalMcpScope>;
  resource: string | null;
};

export type LocalChatgptAccountSummary = {
  id: string;
  name: string;
  email: string;
  subscriptionTier: string | null;
  authorized: boolean;
  active: boolean;
};

export function isPermissionCeiling(value: unknown): value is PermissionCeiling {
  return typeof value === 'string' && (PERMISSION_CEILINGS as readonly string[]).includes(value);
}

export function isExternalMcpScope(value: unknown): value is ExternalMcpScope {
  return typeof value === 'string' && (EXTERNAL_MCP_SCOPES as readonly string[]).includes(value);
}

/**
 * Clamps an optional requested permission mode to the configured ceiling so
 * remote OAuth callers can never escalate beyond the operator's limit.
 */
export function clampPermissionMode(
  requested: string | undefined | null,
  ceiling: PermissionCeiling,
): PermissionCeiling {
  const safeCeiling: PermissionCeiling = isPermissionCeiling(ceiling) ? ceiling : 'default';
  if (!requested || !isPermissionCeiling(requested)) {
    return safeCeiling;
  }
  return PERMISSION_RANK[requested] <= PERMISSION_RANK[safeCeiling] ? requested : safeCeiling;
}
