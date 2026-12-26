import { useTranslation } from 'react-i18next';
import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { MessageSquareDashed, Quote } from 'lucide-react';
import type { Dispatch, ReactNode, RefObject, SetStateAction } from 'react';

import type { BackgroundTaskSummary,
  ChatMessage,
  Project,
  ProjectSession,
  LLMProvider,
  ProviderModelActions,
  ProviderModelsDefinition } from '@/shared/types';
import { getIntrinsicMessageKey } from '@/modules/chat/utils/messageKeys';
import { groupConsecutiveTools, isToolGroupItem } from '@/modules/chat/utils/toolGrouping';
import { useLazyRowObserver } from '@/modules/chat/hooks/useLazyRowObserver';
import LazyMessageRow from '@/modules/chat/transcript/LazyMessageRow';
import MessageComponent from '@/modules/chat/transcript/MessageComponent';
import ProviderSelectionEmptyState from '@/modules/chat/transcript/ProviderSelectionEmptyState';
import ToolGroupContainer from '@/modules/chat/transcript/ToolGroupContainer';
import LoadAllMessagesOverlay from '@/modules/chat/transcript/LoadAllMessagesOverlay';
import ChatExportMenu from '@/modules/chat/transcript/ChatExportMenu';
import { BackgroundTasksStrip } from '@/modules/chat/transcript/BackgroundTasksStrip';
import ThreadFindBar from '@/modules/chat/transcript/ThreadFindBar';
import TimelineMinimap from '@/modules/chat/transcript/TimelineMinimap';
import { addReviewComment } from '@/shared/reviewComments';
import { useUiAppearance } from '@/shared/hooks/useUiAppearance';

/**
 * How many of the newest rows mount with real content on the first commit,
 * before the lazy-row observer has had a chance to report what is actually
 * near the viewport. Covers a bit more than one screen of typical rows.
 */
const INITIAL_MOUNTED_TAIL_ROWS = 30;

type ChatMessagesPaneProps = {
  isMobile?: boolean;
  exportSlot?: HTMLElement | null;
  scrollContainerRef: RefObject<HTMLDivElement>;
  onWheel: () => void;
  onTouchMove: () => void;
  isLoadingSessionMessages: boolean;
  sessionLoadFailed: boolean;
  retrySessionMessages: () => void;
  /** True while the viewed session has an active provider run in flight. */
  isProcessing?: boolean;
  /** True while ChatComposer's floating activity/stop tab is rendered above the input. */
  hasActivityIndicator?: boolean;
  chatMessages: ChatMessage[];
  selectedSession: ProjectSession | null;
  currentSessionId: string | null;
  provider: LLMProvider;
  setProvider: (provider: LLMProvider) => void;
  textareaRef: RefObject<HTMLTextAreaElement>;
  providerModels: Record<LLMProvider, string>;
  setProviderModel: (provider: LLMProvider, model: string) => void;
  providerEfforts?: Partial<Record<LLMProvider, string>>;
  setProviderEffort?: (provider: LLMProvider, effort: string) => void;
  allowOptionEffort?: boolean;
  providerModelCatalog: Partial<Record<LLMProvider, ProviderModelsDefinition>>;
  providerModelActions: ProviderModelActions;
  providerModelsLoading: boolean;
  tasksEnabled: boolean;
  isTaskMasterInstalled: boolean | null;
  onShowAllTasks?: (() => void) | null;
  setInput: Dispatch<SetStateAction<string>>;
  /** Shown on the new-chat page to name and switch the chat's project. */
  projectPicker?: ReactNode;
  isLoadingMoreMessages: boolean;
  hasMoreMessages: boolean;
  totalMessages: number;
  sessionMessagesCount: number;
  visibleMessageCount: number;
  visibleMessages: ChatMessage[];
  loadEarlierMessages: () => void;
  revealMessage: (message: ChatMessage) => void;
  /** The session's running background tasks from the activity map, for the strip to list ones whose rows are not loaded. */
  backgroundTasks?: BackgroundTaskSummary[];
  /** The chat websocket's send, which the background-tasks strip stops a task over. */
  sendMessage: (message: unknown) => void;
  loadAllMessages: () => void;
  allMessagesLoaded: boolean;
  isLoadingAllMessages: boolean;
  loadAllJustFinished: boolean;
  showLoadAllOverlay: boolean;
  createDiff: any;
  onFileOpen?: (filePath: string, diffInfo?: unknown) => void;
  onShowSettings?: () => void;
  onGrantToolPermission: (suggestion: { entry: string; toolName: string }) => { success: boolean };
  showRawParameters?: boolean;
  showThinking?: boolean;
  selectedProject: Project;
  /** Loads an already-sent message back into the composer; absent when the provider cannot re-run from a point. */
  onEditMessage?: (message: ChatMessage) => void;
  /** Branches the conversation into a new session ending at a message. */
  onForkFromMessage?: (message: ChatMessage) => void;
  /** Recalls a user message (and any subsequent turns) back into the composer. */
  onRecallMessage?: (message: ChatMessage) => void;
  /** Fetches the whole transcript for an export, which otherwise only sees the loaded page. */
  onLoadFullTranscript?: () => Promise<ChatMessage[]>;
  /** Opens the ephemeral side-chat drawer pre-filled with a user-highlighted text quote. */
  onAskInSideChat?: (quotedText: string) => void;
};

/**
 * Keys for the rows inside a collapsed tool group. They only have to be unique
 * among that group's own rows (ToolGroupContainer disambiguates repeats), so
 * they do not depend on the pane's per-render key map — and being a module
 * function, the prop keeps its identity, which is what lets
 * memo(ToolGroupContainer) skip a group on a stream tick that did not touch it.
 */
const getGroupedMessageKey = (message: ChatMessage): string =>
  getIntrinsicMessageKey(message) ?? 'message-generated';

/**
 * Rendered by chat's ChatInterface as the scrolling transcript: the message
 * list and tool groups, the export menu, the provider empty state and the
 * load-all-history overlay.
 */
function ChatMessagesPane({
  isMobile = false,
  exportSlot = null,
  scrollContainerRef,
  onWheel,
  onTouchMove,
  isLoadingSessionMessages,
  sessionLoadFailed,
  retrySessionMessages,
  isProcessing = false,
  hasActivityIndicator = false,
  chatMessages,
  selectedSession,
  currentSessionId,
  provider,
  setProvider,
  textareaRef,
  providerModels,
  setProviderModel,
  providerEfforts,
  setProviderEffort,
  allowOptionEffort = true,
  providerModelCatalog,
  providerModelActions,
  providerModelsLoading,
  tasksEnabled,
  isTaskMasterInstalled,
  onShowAllTasks,
  setInput,
  projectPicker,
  isLoadingMoreMessages,
  hasMoreMessages,
  totalMessages,
  sessionMessagesCount,
  visibleMessageCount,
  visibleMessages,
  loadEarlierMessages,
  revealMessage,
  backgroundTasks,
  sendMessage,
  loadAllMessages,
  allMessagesLoaded,
  isLoadingAllMessages,
  loadAllJustFinished,
  showLoadAllOverlay,
  createDiff,
  onEditMessage,
  onForkFromMessage,
  onRecallMessage,
  onLoadFullTranscript,
  onAskInSideChat,
  onFileOpen,
  onShowSettings,
  onGrantToolPermission,
  showRawParameters,
  showThinking,
  selectedProject,
}: ChatMessagesPaneProps) {
  const { t } = useTranslation('chat');
  const lazyRows = useLazyRowObserver(scrollContainerRef);
  const groupedVisibleMessages = useMemo(
    () => groupConsecutiveTools(visibleMessages, Boolean(showThinking)),
    [visibleMessages, showThinking],
  );

  // Stable, deterministic keys for the messages rendered this pass.
  //
  // A server refresh can replace source records with equivalent new objects, so
  // object identity is not a durable React key across pagination or hydration.
  // Deriving keys from this render's ordered messages (intrinsic key,
  // disambiguated by occurrence index on collision) preserves existing DOM
  // nodes and component state when older history is prepended.
  const messageKeyMap = useMemo(() => {
    const keys = new WeakMap<ChatMessage, string>();
    const occurrences = new Map<string, number>();
    const assign = (message: ChatMessage) => {
      const intrinsicKey = getIntrinsicMessageKey(message) ?? 'message-generated';
      const seen = occurrences.get(intrinsicKey) ?? 0;
      occurrences.set(intrinsicKey, seen + 1);
      keys.set(message, seen === 0 ? intrinsicKey : `${intrinsicKey}__${seen}`);
    };
    for (const item of groupedVisibleMessages) {
      if (isToolGroupItem(item)) {
        item.messages.forEach(assign);
      } else {
        assign(item);
      }
    }
    return keys;
  }, [groupedVisibleMessages]);

  const getMessageKey = useCallback(
    (message: ChatMessage) =>
      messageKeyMap.get(message) ?? getIntrinsicMessageKey(message) ?? 'message-generated',
    [messageKeyMap],
  );

  const exportMenuNode = (
    <ChatExportMenu
      messages={chatMessages}
      sessionTitle={selectedSession?.summary || selectedSession?.title}
      provider={provider}
      selectedProject={selectedProject}
      createDiff={createDiff}
      onLoadFullTranscript={onLoadFullTranscript}
      triggerClassName={isMobile
        ? 'h-10 w-10 rounded-xl border border-border/55 bg-muted/35 text-muted-foreground hover:bg-muted/60 hover:text-foreground'
        : 'h-6 w-6 rounded-md border-0 bg-transparent p-0 text-muted-foreground shadow-none hover:bg-accent hover:text-foreground'}
    />
  );

  const { settings: uiAppearance } = useUiAppearance();
  const [isFindOpen, setIsFindOpen] = useState(false);
  const [selectionQuote, setSelectionQuote] = useState<{ text: string; top: number; left: number } | null>(null);
  const [citationDraftOpen, setCitationDraftOpen] = useState(false);
  const [citationNote, setCitationNote] = useState('');

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'f') {
        const active = document.activeElement as HTMLElement | null;
        if (active && (active.closest('.cm-editor') || active.closest('[role="dialog"]') || active.closest('[data-testid="diff-viewer"]'))) {
          return;
        }
        if (chatMessages.length === 0) return;
        event.preventDefault();
        setIsFindOpen(true);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [chatMessages.length]);

  const jumpToMessageIndex = useCallback(
    (index: number) => {
      const target = chatMessages[index];
      if (!target) return;
      revealMessage(target);
    },
    [chatMessages, revealMessage],
  );

  useEffect(() => {
    const updateSelection = () => {
      if (citationDraftOpen) return;
      const container = scrollContainerRef.current;
      const sel = window.getSelection();
      if (!container || !sel || sel.isCollapsed || sel.rangeCount === 0) {
        setSelectionQuote(null);
        return;
      }
      const text = sel.toString().trim();
      if (text.length < 4 || text.length > 4000) {
        setSelectionQuote(null);
        return;
      }
      const range = sel.getRangeAt(0);
      if (!container.contains(range.commonAncestorContainer)) {
        setSelectionQuote(null);
        return;
      }
      const rect = range.getBoundingClientRect();
      if (!rect || (rect.width === 0 && rect.height === 0)) {
        setSelectionQuote(null);
        return;
      }
      const top = Math.max(12, rect.top - 42);
      const left = Math.min(window.innerWidth - 230, Math.max(16, rect.left + rect.width / 2 - 96));
      setSelectionQuote({ text, top, left });
    };

    const clearOnScroll = () => {
      if (!citationDraftOpen) setSelectionQuote(null);
    };
    document.addEventListener('mouseup', updateSelection);
    document.addEventListener('keyup', updateSelection);
    window.addEventListener('scroll', clearOnScroll, true);
    return () => {
      document.removeEventListener('mouseup', updateSelection);
      document.removeEventListener('keyup', updateSelection);
      window.removeEventListener('scroll', clearOnScroll, true);
    };
  }, [citationDraftOpen, scrollContainerRef]);

  return (
    <div
      ref={scrollContainerRef}
      onWheel={onWheel}
      onTouchMove={onTouchMove}
      className={`chat-messages-pane relative min-h-0 flex-1 overflow-y-auto overflow-x-hidden ${
        chatMessages.length === 0 ? 'flex flex-col ' : ''
      }${
        isMobile ? 'chat-messages-pane-under-header pt-[calc(3.75rem+env(safe-area-inset-top))]' : 'pt-2'
      } ${
        hasActivityIndicator ? 'pb-12 sm:pb-14' : 'pb-3 sm:pb-4'
      }`}
    >
      {chatMessages.length > 0 && exportSlot && createPortal(exportMenuNode, exportSlot)}
      {selectionQuote && createPortal(
        <div
          style={{ top: selectionQuote.top, left: selectionQuote.left }}
          className="fixed z-50 flex flex-col gap-1.5 rounded-2xl border border-primary/35 bg-popover p-1 text-xs text-popover-foreground shadow-xl"
        >
          <div className="flex items-center gap-1">
            {selectedProject?.projectId && (
              <button
                type="button"
                onMouseDown={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                }}
                onClick={() => setCitationDraftOpen((prev) => !prev)}
                className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 font-medium text-popover-foreground transition-colors hover:bg-primary hover:text-primary-foreground"
              >
                <Quote className="h-3.5 w-3.5" />
                <span>引用批注</span>
              </button>
            )}
            {onAskInSideChat && (
              <button
                type="button"
                onMouseDown={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                }}
                onClick={() => {
                  const quote = selectionQuote.text;
                  setSelectionQuote(null);
                  setCitationDraftOpen(false);
                  setCitationNote('');
                  window.getSelection()?.removeAllRanges();
                  onAskInSideChat(quote);
                }}
                className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 font-medium text-popover-foreground transition-colors hover:bg-primary hover:text-primary-foreground"
              >
                <MessageSquareDashed className="h-3.5 w-3.5" />
                <span>侧聊追问</span>
              </button>
            )}
          </div>
          {citationDraftOpen && selectedProject?.projectId && (
            <form
              className="flex items-center gap-1 px-1 pb-1"
              onSubmit={(event) => {
                event.preventDefault();
                addReviewComment({
                  projectId: selectedProject.projectId,
                  source: 'assistant',
                  filePath: 'assistant',
                  rangeLabel: 'quote',
                  startLine: 1,
                  endLine: 1,
                  excerpt: selectionQuote.text.slice(0, 1200),
                  fenceLanguage: '',
                  comment: citationNote.trim() || '请针对此段进一步说明或修正。',
                });
                setSelectionQuote(null);
                setCitationDraftOpen(false);
                setCitationNote('');
                window.getSelection()?.removeAllRanges();
              }}
            >
              <input
                type="text"
                autoFocus
                value={citationNote}
                onChange={(e) => setCitationNote(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    setCitationDraftOpen(false);
                    setSelectionQuote(null);
                  }
                }}
                placeholder="输入对此段的批注意见…"
                className="w-48 rounded-lg border border-border bg-background px-2 py-1 text-xs focus:border-primary focus:outline-none"
              />
              <button
                type="submit"
                className="rounded-lg bg-primary px-2 py-1 text-[11px] font-medium text-primary-foreground hover:bg-primary/90"
              >
                添加
              </button>
            </form>
          )}
        </div>,
        document.body,
      )}
      <ThreadFindBar
        isOpen={isFindOpen}
        messages={chatMessages}
        onClose={() => setIsFindOpen(false)}
        onJumpToMessageIndex={jumpToMessageIndex}
        onLoadAllMessages={hasMoreMessages ? loadAllMessages : undefined}
        hasMoreMessages={hasMoreMessages}
      />
      {!isMobile && uiAppearance.showTimelineMinimap && chatMessages.length >= 4 && (
        <TimelineMinimap
          messages={chatMessages}
          onJumpToIndex={jumpToMessageIndex}
        />
      )}
      {chatMessages.length > 0 && (
        <div
          className={
            isMobile
              ? 'pointer-events-none sticky top-[calc(3.75rem+env(safe-area-inset-top))] z-10 flex items-start justify-between gap-2 px-4 [&:has(>:empty)]:mb-0'
              : 'pointer-events-none sticky right-4 top-3 z-10 mb-2 flex items-start gap-2 sm:px-4 [&:has(>:empty)]:mb-0'
          }
        >
          {/* Running background work stays in view while the transcript scrolls under it. */}
          <div className={isMobile ? 'pointer-events-auto min-w-0 empty:hidden' : 'pointer-events-auto min-w-0 pl-4 sm:pl-0'}>
            <BackgroundTasksStrip
              messages={chatMessages}
              tasks={backgroundTasks}
              sessionId={selectedSession?.id || currentSessionId}
              sendMessage={sendMessage}
              onReveal={revealMessage}
              onLoadAll={loadAllMessages}
            />
          </div>
        </div>
      )}
      <div
        className={`chat-transcript-stack mx-auto w-full max-w-[var(--mint-chat-max-width,54.25rem)] space-y-3 px-4 sm:space-y-4${
          chatMessages.length === 0 ? ' flex min-h-full flex-1 flex-col' : ''
        }`}
      >
      {(isLoadingSessionMessages || (isProcessing && !sessionLoadFailed)) && chatMessages.length === 0 ? (
        <div className="mt-8 text-center text-gray-500 dark:text-gray-400">
          <div className="flex items-center justify-center space-x-2">
            <div className="h-4 w-4 animate-spin rounded-full border-b-2 border-gray-400" />
            <p>{t('session.loading.sessionMessages')}</p>
          </div>
        </div>
      ) : sessionLoadFailed && chatMessages.length === 0 ? (
        <div role="alert" className="mt-8 text-center">
          <p>{t('session.loading.failed')}</p>
          <button type="button" className="mt-2 text-blue-600 underline" onClick={retrySessionMessages}>
            {t('common:buttons.retry')}
          </button>
        </div>
      ) : chatMessages.length === 0 ? (
        <ProviderSelectionEmptyState
          selectedSession={selectedSession}
          currentSessionId={currentSessionId}
          provider={provider}
          setProvider={setProvider}
          textareaRef={textareaRef}
          providerModels={providerModels}
          setProviderModel={setProviderModel}
          providerEfforts={providerEfforts}
          setProviderEffort={setProviderEffort}
          allowOptionEffort={allowOptionEffort}
          providerModelCatalog={providerModelCatalog}
          providerModelActions={providerModelActions}
          providerModelsLoading={providerModelsLoading}
          tasksEnabled={tasksEnabled}
          isTaskMasterInstalled={isTaskMasterInstalled}
          onShowAllTasks={onShowAllTasks}
          setInput={setInput}
          projectPicker={projectPicker}
        />
      ) : (
        <>
          {/* Loading indicator for older messages (hide when load-all is active) */}
          {isLoadingMoreMessages && !isLoadingAllMessages && !allMessagesLoaded && (
            <div className="py-3 text-center text-gray-500 dark:text-gray-400">
              <div className="flex items-center justify-center space-x-2">
                <div className="h-4 w-4 animate-spin rounded-full border-b-2 border-gray-400" />
                <p className="text-sm">{t('session.loading.olderMessages')}</p>
              </div>
            </div>
          )}

          {/* Indicator showing there are more messages to load (hide when all loaded) */}
          {hasMoreMessages && !isLoadingMoreMessages && !allMessagesLoaded && (
            <div className="border-b border-gray-200 py-2 text-center text-sm text-gray-500 dark:border-gray-700 dark:text-gray-400">
              {totalMessages > 0 && (
                <span>
                  {t('session.messages.showingOf', { shown: sessionMessagesCount, total: totalMessages })}{' '}
                  <span className="text-xs">{t('session.messages.scrollToLoad')}</span>
                </span>
              )}
            </div>
          )}

          <LoadAllMessagesOverlay
            showLoadAllOverlay={showLoadAllOverlay}
            isLoadingAllMessages={isLoadingAllMessages}
            loadAllJustFinished={loadAllJustFinished}
            totalMessages={totalMessages}
            onLoadAllMessages={loadAllMessages}
          />

          {/* Legacy message count indicator (for non-paginated view) */}
          {!hasMoreMessages && chatMessages.length > visibleMessageCount && (
            <div className="border-b border-gray-200 py-2 text-center text-sm text-gray-500 dark:border-gray-700 dark:text-gray-400">
              {t('session.messages.showingLast', { count: visibleMessageCount, total: chatMessages.length })} |
              <button className="ml-1 text-blue-600 underline hover:text-blue-700" onClick={loadEarlierMessages}>
                {t('session.messages.loadEarlier')}
              </button>
              {' | '}
              <button
                className="text-blue-600 underline hover:text-blue-700 dark:text-blue-400 dark:hover:text-blue-300"
                onClick={loadAllMessages}
              >
                {t('session.messages.loadAll')}
              </button>
            </div>
          )}

          {(() => {
            let prevMessage: ChatMessage | null = null;
            const rowCount = groupedVisibleMessages.length;

            return groupedVisibleMessages.map((item, index) => {
              // Rows near the tail mount their content on first commit so the
              // initial scroll-to-bottom measures real heights; older rows
              // start as placeholders and mount when scrolled toward.
              const initiallyNearViewport = index >= rowCount - INITIAL_MOUNTED_TAIL_ROWS;

              if (isToolGroupItem(item)) {
                const groupPrevMessage = prevMessage;
                prevMessage = item.messages[item.messages.length - 1] || prevMessage;

                return (
                  <LazyMessageRow
                    key={`tool-group-${getMessageKey(item.messages[0])}`}
                    lazyRows={lazyRows}
                    timestamp={item.timestamp}
                    initiallyNearViewport={initiallyNearViewport}
                  >
                    <ToolGroupContainer
                      group={item}
                      prevMessage={groupPrevMessage}
                      createDiff={createDiff}
                      getMessageKey={getGroupedMessageKey}
                      onFileOpen={onFileOpen}
                      onShowSettings={onShowSettings}
                      onGrantToolPermission={onGrantToolPermission}
                      showRawParameters={showRawParameters}
                      showThinking={showThinking}
                      selectedProject={selectedProject}
                      provider={provider}
                    />
                  </LazyMessageRow>
                );
              }

              const messagePrevMessage = prevMessage;
              prevMessage = item;

              return (
                <LazyMessageRow
                  key={getMessageKey(item)}
                  lazyRows={lazyRows}
                  timestamp={item.timestamp}
                  initiallyNearViewport={initiallyNearViewport}
                >
                  <MessageComponent
                    message={item}
                    prevMessage={messagePrevMessage}
                    createDiff={createDiff}
                    onFileOpen={onFileOpen}
                    onShowSettings={onShowSettings}
                    onGrantToolPermission={onGrantToolPermission}
                    showRawParameters={showRawParameters}
                    showThinking={showThinking}
                    selectedProject={selectedProject}
                    provider={provider}
                    onEditMessage={onEditMessage}
                    onForkFromMessage={onForkFromMessage}
                    onRecallMessage={onRecallMessage}
                  />
                </LazyMessageRow>
              );
            });
          })()}
        </>
      )}
      </div>
    </div>
  );
}

export default memo(ChatMessagesPane);
