export type ExternalMcpScope = 'mintcli:read' | 'mintcli:write' | 'mintcli:approve';

export type PermissionCeiling =
  | 'plan'
  | 'default'
  | 'acceptEdits'
  | 'dontAsk'
  | 'bypassPermissions';

export type DotsConfig = {
  enabled: boolean;
  allowedScopes: ExternalMcpScope[];
  maxPermissionMode: PermissionCeiling;
  allowArbitraryRedirectUris: boolean;
  preferredChatgptAccountId: string | null;
};

export type LocalChatgptAccountSummary = {
  id: string;
  name: string;
  email: string;
  subscriptionTier: string | null;
  authorized: boolean;
  active: boolean;
};

export type OAuthTokenSummary = {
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

export type OAuthClientSummary = {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  registrationSource: 'dcr' | 'cimd';
  createdAt: string;
};

export type DotsOAuthStatusPayload = {
  config: DotsConfig;
  endpoints: {
    canonicalOrigin: string;
    requestOrigin: string;
    publicOrigins: string[];
    mcpUrl: string;
    vpsMcpUrl?: string;
    vpsRestBaseUrl?: string;
    vpsControlPort?: number;
    protectedResourceMetadataUrl: string;
    vpsProtectedResourceMetadataUrl?: string;
    authorizationServerMetadataUrl: string;
    authorizeUrl: string;
    tokenUrl: string;
    registrationUrl: string;
  };
  availableScopes: ExternalMcpScope[];
  localChatgpt: {
    activeAccountId: string | null;
    accounts: LocalChatgptAccountSummary[];
  };
  clients: OAuthClientSummary[];
  tokens: OAuthTokenSummary[];
};

export type DotsSelfCheckItem = {
  id: string;
  label: string;
  ok: boolean;
  detail: string;
};

export type DotsSelfCheckPayload = {
  ok: boolean;
  canonicalOrigin: string;
  mcpUrl: string;
  vpsMcpUrl?: string;
  checks: DotsSelfCheckItem[];
};

export type OAuthAuthorizePreviewPayload = {
  client: {
    clientId: string;
    clientName: string;
    registrationSource: 'dcr' | 'cimd';
  };
  redirectUri: string;
  redirectHost: string;
  resource: string | null;
  state: string;
  scopes: ExternalMcpScope[];
  allowedScopes: ExternalMcpScope[];
  maxPermissionMode: PermissionCeiling;
  localChatgptAccount: LocalChatgptAccountSummary | null;
  user: {
    id: number | string | null;
    username: string;
  };
};

export type DotProtocol = 'responses' | 'chat_completions';

export type DotAssistantConfig = {
  name: string;
  connectionId: string;
  model: string;
  systemPrompt: string;
  maxPermissionMode: PermissionCeiling;
  allowWriteTools: boolean;
  allowApproveTools: boolean;
  customBaseUrl: string;
  customProtocol: DotProtocol;
  hasCustomApiKey: boolean;
};

export type DotToolStep = {
  callId: string;
  name: string;
  arguments: Record<string, unknown>;
  ok: boolean;
  summary: string;
  sessionId?: string;
  data?: unknown;
};

export type DotChatMessage = {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  model?: string;
  connectionName?: string;
  toolSteps?: DotToolStep[];
  createdAt: string;
};

export type DotConnectionSummary = {
  id: string;
  name: string;
  kind: 'chatgpt' | 'api';
  protocol: string;
  model: string;
  authorized: boolean;
  email: string;
  subscriptionTier?: string;
};

export type DotToolSummary = {
  name: string;
  title: string;
  description: string;
  scope: ExternalMcpScope;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  enabled: boolean;
};

export type DotAssistantStatePayload = {
  config: DotAssistantConfig;
  connections: DotConnectionSummary[];
  activeConnectionId: string;
  models: Array<{ value: string; label: string }>;
  defaultModel: string;
  tools: DotToolSummary[];
  messages: DotChatMessage[];
  oauthSummary: {
    enabled: boolean;
    mcpUrl: string;
    activeTokenCount: number;
  };
};

export type DotStreamEvent =
  | { type: 'start'; turnId: string; model: string; connectionName: string; protocol: DotProtocol }
  | { type: 'delta'; text: string }
  | { type: 'tool_call'; callId: string; name: string; arguments: Record<string, unknown> }
  | { type: 'tool_result'; step: DotToolStep }
  | { type: 'done'; message: DotChatMessage }
  | { type: 'error'; message: string };
