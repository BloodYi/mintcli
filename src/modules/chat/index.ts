import { lazy } from 'react';

// The AGY workspace imports transcript helpers from this entry. Load the chat
// screen separately so its AGY imports do not form a static cycle back here.
export const ChatInterface = lazy(() => import('@/modules/chat/ChatInterface'));
export { ScheduleMessagePopover } from '@/modules/chat/composer/ScheduleMessagePopover';
export { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
export { formatTransAmMarkdown } from '@/modules/chat/transcript/Markdown';
export { MarkdownImage } from '@/modules/chat/transcript/MarkdownImage';
export { MarkdownVideo } from '@/modules/chat/transcript/MarkdownVideo';
export { createRehypeDeduplicateMediaPreviews, isImagePath, isVideoPath } from '@/modules/chat/transcript/markdownMedia';
export { ThinkingTranslateBlock } from '@/modules/chat/transcript/ThinkingTranslateBlock';
export { getClaudeSettings } from '@/modules/chat/utils/chatStorage';
export { default as GuestSessionView } from '@/modules/chat/guest/GuestSessionView';
export { default as GuestShareModal } from '@/modules/chat/guest/GuestShareModal';
export { default as ProviderHandoffModal } from '@/modules/chat/handoff/ProviderHandoffModal';
export type { SessionTreeRelation } from '@/modules/chat/orchestrator/types';
