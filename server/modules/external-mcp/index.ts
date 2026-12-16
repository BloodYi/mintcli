export { createExternalMcpRouter, default as externalMcpRoutes } from './external-mcp.routes.js';
export {
  EXTERNAL_MCP_TOOLS,
  MCP_SERVER_INSTRUCTIONS,
  MCP_VPS_INSTRUCTIONS,
  TOOL_REQUIRED_SCOPE,
  VPS_MCP_TOOLS,
  VPS_MCP_TOOL_NAMES,
  externalMcpService,
  negotiateMcpProtocolVersion,
  type ExternalMcpCallContext,
  type ExternalMcpToolAnnotations,
  type ExternalMcpToolDef,
  type ExternalWebhookRecord,
  type PendingApprovalSummary,
} from './external-mcp.service.js';
export {
  buildAuthorizationServerMetadata,
  buildProtectedResourceMetadata,
  buildWwwAuthenticateHeader,
  createOAuthOwnerRouter,
  createOAuthPublicRouter,
  resolveCanonicalOrigin,
} from './oauth/oauth.routes.js';
export { createDotAssistantRouter } from './dot-assistant/dot-assistant.routes.js';
export { dotAssistantService } from './dot-assistant/dot-assistant.service.js';
export {
  DEFAULT_DOT_ASSISTANT_CONFIG,
  DEFAULT_DOT_SYSTEM_PROMPT,
  type DotAssistantConfig,
  type DotChatMessage,
  type DotConnectionSummary,
  type DotProtocol,
  type DotStreamEvent,
  type DotToolStep,
  type DotToolSummary,
  type DotWorkspaceContext,
  type PublicDotAssistantConfig,
} from './dot-assistant/dot-assistant.types.js';
export {
  opsMonitorService,
  redactSecrets,
  type ManagedSshHost,
  type OpsMonitorConfig,
  type PatrolAlert,
  type PatrolSnapshot,
  type RemoteProjectCheckResult,
  type RemoteProjectTarget,
  type VpsNodeStatus,
} from './ops-monitor.service.js';
export { oauthStore } from './oauth/oauth.store.js';
export {
  clampPermissionMode,
  DEFAULT_DOTS_CONFIG,
  EXTERNAL_MCP_SCOPES,
  PERMISSION_CEILINGS,
  type DotsConfig,
  type ExternalMcpScope,
  type LocalChatgptAccountSummary,
  type PermissionCeiling,
  type PublicOAuthTokenSummary,
} from './oauth/oauth.types.js';
