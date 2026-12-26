import { lazyPanel } from '@/shared/ui/lazyPanel';

// Most page loads never show these, so their code is fetched when they first render.
export const ChatgptDotsSection = lazyPanel(() => import('@/modules/chatgpt-dots/ChatgptDotsSection'));
export const DotAssistantDrawer = lazyPanel(() => import('@/modules/chatgpt-dots/DotAssistantDrawer'));
export const OAuthAuthorizePage = lazyPanel(() => import('@/modules/chatgpt-dots/OAuthAuthorizePage'));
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
