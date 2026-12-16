export { default as ChatgptDotsSection } from '@/modules/chatgpt-dots/ChatgptDotsSection';
export { default as DotAssistantDrawer } from '@/modules/chatgpt-dots/DotAssistantDrawer';
export { default as OAuthAuthorizePage } from '@/modules/chatgpt-dots/OAuthAuthorizePage';
export { detectWebMcpContext, registerMintcliWebMcp } from '@/modules/chatgpt-dots/registerMintcliWebMcp';
export type {
  DotAssistantConfig,
  DotAssistantStatePayload,
  DotChatMessage,
  DotConnectionSummary,
  DotProtocol,
  DotStreamEvent,
  DotToolStep,
  DotToolSummary,
  DotsConfig,
  DotsOAuthStatusPayload,
  DotsSelfCheckItem,
  DotsSelfCheckPayload,
  ExternalMcpScope,
  LocalChatgptAccountSummary,
  OAuthAuthorizePreviewPayload,
  OAuthClientSummary,
  OAuthTokenSummary,
  PermissionCeiling,
} from '@/modules/chatgpt-dots/types';
