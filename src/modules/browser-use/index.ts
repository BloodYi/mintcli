import { lazyPanel } from '@/shared/ui/lazyPanel';

// The Browser tab's own screen. Most page loads never open it, so its code is fetched when it first renders.
export const BrowserUsePanel = lazyPanel(() => import('@/modules/browser-use/BrowserUsePanel'));
export { default as FloatingBrowserPreview } from '@/modules/browser-use/FloatingBrowserPreview';
export { default as ChatBrowserWidget } from '@/modules/browser-use/ChatBrowserWidget';
export { BrowserToolCard } from '@/modules/browser-use/BrowserToolCard';
export { formatBrowserActionLabel, isBrowserToolName } from '@/modules/browser-use/browserToolUtils';
export { useBrowserUseEnabled } from '@/modules/browser-use/hooks/useBrowserUseEnabled';
export { useChatBrowserSession } from '@/modules/browser-use/hooks/useChatBrowserSession';
export type { UseChatBrowserSessionResult } from '@/modules/browser-use/hooks/useChatBrowserSession';
export type {
  BrowserInteractPayload,
  BrowserUseActivityEntry,
  BrowserUseSession,
  BrowserUseTabInfo,
  BrowserUseWsEvent,
  ChatBrowserWidgetMode,
} from '@/modules/browser-use/types';
