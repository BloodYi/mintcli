import { useTranslation } from 'react-i18next';
import { useSyncExternalStore, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ChangeEvent,
  ClipboardEvent,
  FormEvent,
  KeyboardEvent,
  MouseEvent,
  ReactNode,
  RefObject,
  TouchEvent,
} from 'react';
import { AlertCircleIcon, Check, CheckCircle2Icon, Link2, PaperclipIcon, MessageSquareDashed, MessageSquareIcon, Network, RotateCwIcon, Sparkles, XIcon, Loader2, SendHorizonalIcon, PencilIcon, Zap } from 'lucide-react';

import { draftSyncStatus, resolveDraftConflict, subscribeToChatDrafts } from '@/shared/chatDrafts';
import { useIsTouchMobileOrTablet } from '@/shared/hooks/useDeviceSettings';
import { useVoiceInput } from '@/modules/chat/hooks/useVoiceInput';
import { useVoiceAvailable } from '@/modules/chat/hooks/useVoiceAvailable';
import { useComposerRowFit } from '@/modules/chat/hooks/useComposerRowFit';
import type { BackgroundSendChoice, BackgroundSendPrompt, QueuedDraft, ScheduledMessage, SlashCommand,SessionActivity,PendingPermissionRequest,PermissionMode,ProviderModelOption } from '@/shared/types';
import {
  PromptInput,
  PromptInputHeader,
  PromptInputBody,
  PromptInputTextarea,
  PromptInputFooter,
  PromptInputTools,
  PromptInputButton,
  PromptInputSubmit,
} from '@/modules/chat/composer/PromptInput';
import CommandMenu from '@/modules/chat/composer/CommandMenu';
import ActivityIndicator from '@/modules/chat/composer/ActivityIndicator';
import ComposerAttachment, { type AttachmentUploadState } from '@/modules/chat/composer/ComposerAttachment';
import VoiceInputButton from '@/modules/chat/composer/VoiceInputButton';
import PermissionRequestsBanner from '@/modules/chat/composer/PermissionRequestsBanner';
import TokenUsageSummary from '@/modules/chat/composer/TokenUsageSummary';
import DeskCompanion from '@/modules/chat/composer/DeskCompanion';
import QueuedMessageCard from '@/modules/chat/composer/QueuedMessageCard';
import BackgroundSendDialog from '@/modules/chat/composer/BackgroundSendDialog';
import { ScheduleMessagePopover } from '@/modules/chat/composer/ScheduleMessagePopover';
import { ScheduledMessageList } from '@/modules/chat/composer/ScheduledMessageList';
import ComposerModelMenu from '@/modules/chat/composer/ComposerModelMenu';
import { MonitorButton } from '@/modules/token-monitor';
import ComposerPermissionMenu from '@/modules/chat/composer/ComposerPermissionMenu';
import IdleCompactionChip from '@/modules/chat/composer/IdleCompactionChip';
import BackgroundCompactionBadge from '@/modules/chat/composer/BackgroundCompactionBadge';
import MultiModelLaunchPopover from '@/modules/chat/composer/MultiModelLaunchPopover';
import PromptStashControl from '@/modules/chat/composer/PromptStashControl';
import ReviewCommentsBar from '@/modules/chat/composer/ReviewCommentsBar';
import { buildPromptDeepLink } from '@/modules/chat/utils/promptDeepLink';
import { copyTextToClipboard } from '@/shared/utils';
import type { ReviewCommentItem } from '@/shared/reviewComments';

type MentionableFile = {
  name: string;
  path: string;
  kind?: 'file' | 'thread' | 'project';
  insertText?: string;
};

type ChatComposerProps = {
  pendingPermissionRequests: PendingPermissionRequest[];
  handlePermissionDecision: (
    requestIds: string | string[],
    decision: { allow?: boolean; message?: string; rememberEntry?: string | null; updatedInput?: unknown },
  ) => void;
  handleGrantToolPermission: (suggestion: { entry: string; toolName: string }) => { success: boolean };
  activity: SessionActivity | null;
  isLoading: boolean;
  onAbortSession: () => void;
  permissionMode: PermissionMode;
  availablePermissionModes: PermissionMode[];
  onSelectPermissionMode: (mode: PermissionMode) => void;
  providerLabel: string;
  provider?: string;
  activeConnectionId?: string | null;
  supportsFastMode?: boolean;
  fastMode?: boolean;
  fastModePending?: boolean;
  fastModeError?: boolean;
  onSelectFastMode?: (enabled: boolean) => void;
  effort: string;
  availableEffortOptions: NonNullable<ProviderModelOption['effort']>['values'];
  onSelectEffort: (effort: string) => void;
  model: string;
  availableModelOptions: ProviderModelOption[];
  onSelectModel: (model: string) => void;
  onSelectModelAndEffort?: (model: string, effort: string) => void;
  allowOptionEffort?: boolean;
  modelsLoading: boolean;
  tokenBudget: Record<string, unknown> | null;
  onShowTokenUsage: () => void;
  slashCommandsCount: number;
  onToggleCommandMenu: () => void;
  hasInput: boolean;
  onClearInput: () => void;
  onSubmit: (event: FormEvent<HTMLFormElement> | MouseEvent<HTMLButtonElement> | TouchEvent<HTMLButtonElement>) => void;
  isDragActive: boolean;
  queuedDraft: QueuedDraft | null;
  backgroundSendPrompt: BackgroundSendPrompt | null;
  onResolveBackgroundSendPrompt: (choice: BackgroundSendChoice) => void;
  /** Set while the composer is replacing an already-sent message. */
  isEditingSentMessage: boolean;
  onCancelEditMessage: () => void;
  /** Messages waiting to be sent to this session later. */
  scheduledMessages: ScheduledMessage[];
  onScheduleMessage: (scheduledFor: Date, busyPolicy?: string | number) => void;
  onCancelScheduledMessage: (id: string) => void;
  onEditQueuedDraft: () => void;
  onDeleteQueuedDraft: () => void;
  attachedFiles: File[];
  attachmentUploads?: Map<File, AttachmentUploadState>;
  isSubmittingUpload?: boolean;
  onRemoveAttachment: (index: number) => void;
  onRetryAttachmentUpload?: (index: number) => void;
  onRetryFailedAttachments?: () => void;
  fileErrors: Map<string, string>;
  showFileDropdown: boolean;
  filteredFiles: MentionableFile[];
  selectedFileIndex: number;
  onSelectFile: (file: MentionableFile) => void;
  filteredCommands: SlashCommand[];
  selectedCommandIndex: number;
  onCommandSelect: (command: SlashCommand, index: number, isHover: boolean) => void;
  onCloseCommandMenu: () => void;
  isCommandMenuOpen: boolean;
  frequentCommands: SlashCommand[];
  getRootProps: (...args: unknown[]) => Record<string, unknown>;
  getInputProps: (...args: unknown[]) => Record<string, unknown>;
  openAttachmentPicker: () => void;
  inputHighlightRef: RefObject<HTMLDivElement>;
  renderInputWithMentions: (text: string) => ReactNode;
  textareaRef: RefObject<HTMLTextAreaElement>;
  input: string;
  onVoiceTranscript?: (text: string, send?: boolean) => void;
  onInputChange: (event: ChangeEvent<HTMLTextAreaElement>) => void;
  onTextareaClick: (event: MouseEvent<HTMLTextAreaElement>) => void;
  onTextareaKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  onTextareaPaste: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
  onTextareaScrollSync: (target: HTMLTextAreaElement) => void;
  onTextareaInput: (event: FormEvent<HTMLTextAreaElement>) => void;
  isInputFocused?: boolean;
  onInputFocusChange?: (focused: boolean) => void;
  placeholder: string;
  isTextareaExpanded: boolean;
  sendByCtrlEnter?: boolean;
  /** P0 additions: all optional for full backward compatibility with existing callers/tests. */
  sessionId?: string | null;
  projectId?: string;
  projectPath?: string;
  projectName?: string;
  onNavigateToSession?: (sessionId: string) => void;
  reviewComments?: ReviewCommentItem[];
  onRemoveReviewComment?: (id: string) => void;
  onUpdateReviewComment?: (id: string, text: string) => void;
  onClearReviewComments?: () => void;
  pasteNotice?: string | null;
  onReplaceInputFromStash?: (nextText: string) => void;
  onTriggerIdleCompaction?: () => void;
  isSideChatOpen?: boolean;
  onToggleSideChat?: () => void;
  isSubagentsDrawerOpen?: boolean;
  delegatedRunningCount?: number;
  delegatedTotalCount?: number;
  onToggleSubagentsDrawer?: () => void;
  promptSuggestion?: string;
  onAcceptPromptSuggestion?: () => void;
  onDismissPromptSuggestion?: () => void;
};

/**
 * Rendered by chat's ChatInterface as the whole input area: textarea, pending
 * attachments, queued message, permission banner, voice input and the
 * model/permission popovers that drive the next turn.
 */
export default function ChatComposer({
  pendingPermissionRequests,
  handlePermissionDecision,
  handleGrantToolPermission,
  activity,
  isLoading,
  onAbortSession,
  permissionMode,
  availablePermissionModes,
  onSelectPermissionMode,
  providerLabel,
  provider,
  activeConnectionId,
  supportsFastMode,
  fastMode,
  fastModePending,
  fastModeError,
  onSelectFastMode,
  effort,
  availableEffortOptions,
  onSelectEffort,
  model,
  availableModelOptions,
  onSelectModel,
  onSelectModelAndEffort,
  allowOptionEffort = true,
  modelsLoading,
  tokenBudget,
  onShowTokenUsage,
  slashCommandsCount,
  onToggleCommandMenu,
  hasInput,
  onClearInput,
  onSubmit,
  isDragActive,
  queuedDraft,
  backgroundSendPrompt,
  onResolveBackgroundSendPrompt,
  isEditingSentMessage,
  onCancelEditMessage,
  scheduledMessages,
  onScheduleMessage,
  onCancelScheduledMessage,
  onEditQueuedDraft,
  onDeleteQueuedDraft,
  attachedFiles,
  attachmentUploads,
  isSubmittingUpload = false,
  onRemoveAttachment,
  onRetryAttachmentUpload,
  onRetryFailedAttachments,
  fileErrors,
  showFileDropdown,
  filteredFiles,
  selectedFileIndex,
  onSelectFile,
  filteredCommands,
  selectedCommandIndex,
  onCommandSelect,
  onCloseCommandMenu,
  isCommandMenuOpen,
  frequentCommands,
  getRootProps,
  getInputProps,
  openAttachmentPicker,
  inputHighlightRef,
  renderInputWithMentions,
  textareaRef,
  input,
  onVoiceTranscript,
  onInputChange,
  onTextareaClick,
  onTextareaKeyDown,
  onTextareaPaste,
  onTextareaScrollSync,
  onTextareaInput,
  isInputFocused = false,
  onInputFocusChange,
  placeholder,
  isTextareaExpanded,
  sessionId = null,
  projectId,
  projectPath,
  projectName,
  onNavigateToSession,
  reviewComments = [],
  onRemoveReviewComment,
  onUpdateReviewComment,
  onClearReviewComments,
  pasteNotice = null,
  onReplaceInputFromStash,
  onTriggerIdleCompaction,
  isSideChatOpen = false,
  onToggleSideChat,
  isSubagentsDrawerOpen = false,
  delegatedRunningCount = 0,
  delegatedTotalCount = 0,
  onToggleSubagentsDrawer,
  promptSuggestion = '',
  onAcceptPromptSuggestion,
  onDismissPromptSuggestion,
}: ChatComposerProps) {
  const { t } = useTranslation('chat');
  const [copiedDeepLink, setCopiedDeepLink] = useState(false);
  const syncStatus = useSyncExternalStore(subscribeToChatDrafts, draftSyncStatus, () => '');
  const fileDropdownRef = useRef<HTMLDivElement | null>(null);
  const selectedFileRef = useRef<HTMLDivElement | null>(null);
  const footerRef = useRef<HTMLDivElement | null>(null);
  const controlsRef = useRef<HTMLDivElement | null>(null);
  const commandMenuPosition = useMemo(() => {
    if (!isCommandMenuOpen) {
      return { top: 0, left: 16, bottom: 90 };
    }
    const textareaRect = textareaRef.current?.getBoundingClientRect();
    return {
      top: textareaRect ? Math.max(16, textareaRect.top - 316) : 0,
      left: textareaRect ? textareaRect.left : 16,
      bottom: textareaRect ? window.innerHeight - textareaRect.top + 8 : 90,
    };
  }, [isCommandMenuOpen, textareaRef]);

  useEffect(() => {
    const dropdown = fileDropdownRef.current;
    const selectedFile = selectedFileRef.current;
    if (!showFileDropdown || !dropdown || !selectedFile) {
      return;
    }

    const itemTop = selectedFile.offsetTop;
    const itemBottom = itemTop + selectedFile.offsetHeight;
    const visibleTop = dropdown.scrollTop;
    const visibleBottom = visibleTop + dropdown.clientHeight;

    if (itemTop < visibleTop) {
      dropdown.scrollTop = itemTop;
    } else if (itemBottom > visibleBottom) {
      dropdown.scrollTop = itemBottom - dropdown.clientHeight;
    }
  }, [selectedFileIndex, showFileDropdown]);

  // Voice state is hosted here (not in the mic button) so the main Send button can stop
  // recording and send the transcript in one tap, the way the mic button drops it in the box.
  const voiceAvailable = useVoiceAvailable();
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const voiceErrorTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const handleVoiceError = useCallback((msg: string) => {
    setVoiceError(msg);
    if (voiceErrorTimer.current) clearTimeout(voiceErrorTimer.current);
    voiceErrorTimer.current = setTimeout(() => setVoiceError(null), 4000);
  }, []);
  useEffect(() => () => {
    if (voiceErrorTimer.current) clearTimeout(voiceErrorTimer.current);
  }, []);
  const noopTranscript = useCallback(() => {}, []);
  const { state: voiceState, toggle: voiceToggle, stop: voiceStop } = useVoiceInput(
    onVoiceTranscript ?? noopTranscript,
    handleVoiceError,
  );
  const isRecording = voiceState === 'recording';
  const isTranscribing = voiceState === 'transcribing';

  // Detect if the AskUserQuestion interactive panel is active
  const hasQuestionPanel = pendingPermissionRequests.some(
    (r) => r.toolName === 'AskUserQuestion'
  );

  // Tools and controls share one row unless the composer is too narrow even
  // with the model labels shortened; then the controls get a row of their own.
  const footerLayout = useComposerRowFit(footerRef, controlsRef, !hasQuestionPanel);
  const isFooterOneRow = footerLayout === 'one-row';

  // Hide the thinking/status bar while any permission request is pending
  const hasPendingPermissions = pendingPermissionRequests.length > 0;
  const hasActivityIndicator = Boolean(activity && !hasPendingPermissions);

  const canSendWhileLoading = isLoading && Boolean(input.trim() || attachedFiles.length > 0);
  const attachmentUploadSummary = useMemo(() => {
    if (!attachmentUploads || attachedFiles.length === 0) {
      return null;
    }
    let uploadingCount = 0;
    let uploadedCount = 0;
    let errorCount = 0;
    let totalBytes = 0;
    let loadedBytes = 0;

    for (const file of attachedFiles) {
      const state = attachmentUploads.get(file);
      if (!state) {
        continue;
      }
      const fileTotal = Math.max(1, state.total || file.size);
      totalBytes += fileTotal;
      if (state.status === 'uploaded') {
        uploadedCount += 1;
        loadedBytes += fileTotal;
      } else if (state.status === 'uploading') {
        uploadingCount += 1;
        const estimatedLoaded = state.loaded > 0
          ? Math.min(fileTotal, state.loaded)
          : Math.round((state.progress / 100) * fileTotal);
        loadedBytes += estimatedLoaded;
      } else if (state.status === 'error') {
        errorCount += 1;
      }
    }

    const trackedCount = uploadingCount + uploadedCount + errorCount;
    if (trackedCount === 0) {
      return null;
    }

    const allUploaded = uploadingCount === 0 && errorCount === 0 && uploadedCount === attachedFiles.length;
    const percent = allUploaded
      ? 100
      : uploadingCount > 0
        ? Math.min(99, Math.max(0, Math.round((loadedBytes / Math.max(1, totalBytes)) * 100)))
        : Math.max(0, Math.round((loadedBytes / Math.max(1, totalBytes)) * 100));

    return {
      uploadingCount,
      uploadedCount,
      errorCount,
      totalCount: attachedFiles.length,
      allUploaded,
      percent,
    };
  }, [attachedFiles, attachmentUploads]);
  const isTouchMobileOrTablet = useIsTouchMobileOrTablet();
  const submitHint = isTouchMobileOrTablet
    ? t('input.hintText.touchEnter', {
        defaultValue: 'Enter 换行 • Ctrl+Enter 或点击按钮发送',
      })
    : t('input.hintText.enter');
  const submitAriaLabel = canSendWhileLoading
    ? t('input.send')
    : isLoading
      ? t('input.stop')
      : t('input.send');
  const submitTitle = !isLoading && attachmentUploadSummary && attachmentUploadSummary.uploadingCount > 0
    ? t('input.attachments.sendAfterUpload', {
        percent: attachmentUploadSummary.percent,
        defaultValue: 'Uploading attachments ({{percent}}%) — click to send once finished',
      })
    : submitAriaLabel;

  return (
    <div className="chat-composer-shell relative flex-shrink-0 bg-gradient-to-t from-background via-background/95 to-transparent px-3 pb-[max(0.625rem,env(safe-area-inset-bottom))] pt-1 sm:bg-none sm:px-4 sm:pb-4 sm:pt-0 md:px-4 md:pb-6">
      {!hasPendingPermissions && (
        <div className="pointer-events-none absolute bottom-full left-1/2 z-10 w-[calc(100%-1rem)] max-w-[var(--mint-chat-max-width,54.25rem)] -translate-x-1/2 translate-y-px bg-transparent sm:w-[calc(100%-2rem)]">
          <ActivityIndicator activity={activity} onAbort={onAbortSession} isInputFocused={isInputFocused} />
        </div>
      )}

      {pendingPermissionRequests.length > 0 && (
        <div className="mx-auto mb-3 max-w-[var(--mint-chat-max-width,54.25rem)]">
          <PermissionRequestsBanner
            pendingPermissionRequests={pendingPermissionRequests}
            handlePermissionDecision={handlePermissionDecision}
            handleGrantToolPermission={handleGrantToolPermission}
          />
        </div>
      )}

      {syncStatus && <button type="button" className="block text-right text-xs text-muted-foreground"
        onClick={() => void resolveDraftConflict().catch(() => window.alert('暂时无法读取草稿'))}>{syncStatus}</button>}
      <ScheduledMessageList
        scheduledMessages={scheduledMessages}
        onCancel={onCancelScheduledMessage}
      />

      {isEditingSentMessage && (
        <div className="mx-auto mb-2 flex max-w-[var(--mint-chat-max-width,54.25rem)] items-center gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-foreground">
          <PencilIcon className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
          <span className="min-w-0 flex-1">
            {t('composer.editing.title')}
            {' — '}
            <span className="text-muted-foreground">{t('composer.editing.filesNotReverted')}</span>
          </span>
          <button
            type="button"
            onClick={onCancelEditMessage}
            className="shrink-0 rounded-md px-2 py-1 font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            {t('composer.editing.cancel')}
          </button>
        </div>
      )}

      <BackgroundSendDialog
        prompt={backgroundSendPrompt}
        onResolve={onResolveBackgroundSendPrompt}
      />

      {queuedDraft && (
        <QueuedMessageCard
          content={queuedDraft.content}
          attachmentCount={
            queuedDraft.uploadedAttachments?.length ?? queuedDraft.attachments.length
          }
          onEdit={onEditQueuedDraft}
          onDelete={onDeleteQueuedDraft}
        />
      )}

      {!hasQuestionPanel && <div className="relative mx-auto max-w-[var(--mint-chat-max-width,54.25rem)]">
        {showFileDropdown && filteredFiles.length > 0 && (
          <div
            ref={fileDropdownRef}
            className="absolute bottom-full left-0 right-0 z-50 mb-2 max-h-48 overflow-y-auto rounded-xl border border-border/50 bg-card/95 shadow-lg backdrop-blur-md"
          >
            {filteredFiles.map((file, index) => (
              <div
                key={file.path}
                ref={index === selectedFileIndex ? selectedFileRef : undefined}
                className={`cursor-pointer touch-manipulation border-b border-border/30 px-4 py-3 last:border-b-0 ${
                  index === selectedFileIndex
                    ? 'bg-primary/8 text-primary'
                    : 'text-foreground hover:bg-accent/50'
                }`}
                onMouseDown={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                }}
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  onSelectFile(file);
                }}
              >
                <div className="flex items-center gap-2 text-sm font-medium">
                  <span className="truncate">{file.name}</span>
                  {file.kind === 'thread' && (
                    <span className="shrink-0 rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                      会话
                    </span>
                  )}
                  {file.kind === 'project' && (
                    <span className="shrink-0 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                      项目
                    </span>
                  )}
                </div>
                <div className="truncate font-mono text-xs text-muted-foreground">{file.path}</div>
              </div>
            ))}
          </div>
        )}

        <CommandMenu
          commands={filteredCommands}
          selectedIndex={selectedCommandIndex}
          onSelect={onCommandSelect}
          onClose={onCloseCommandMenu}
          position={commandMenuPosition}
          isOpen={isCommandMenuOpen}
          frequentCommands={frequentCommands}
        />

        <div className="mb-1 flex justify-end px-1">
          <DeskCompanion isLoading={isLoading} activity={activity} providerLabel={providerLabel} />
        </div>

        <PromptInput
          onSubmit={onSubmit as (event: FormEvent<HTMLFormElement>) => void}
          status={isLoading ? 'streaming' : 'ready'}
          className={[
            isTextareaExpanded ? 'chat-input-expanded' : '',
            hasActivityIndicator ? 'rounded-t-none' : '',
          ].filter(Boolean).join(' ')}
          {...getRootProps()}
        >
          {isDragActive && (
            <div className="absolute inset-0 z-50 flex items-center justify-center rounded-2xl border-2 border-dashed border-primary/50 bg-primary/15">
              <div className="rounded-xl border border-border/30 bg-card p-4 shadow-lg">
                <svg className="mx-auto mb-2 h-8 w-8 text-primary" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M15 13l-3-3m0 0l-3 3m3-3v12"
                  />
                </svg>
                <p className="text-sm font-medium">{t('input.attachments.dropFilesHere', { defaultValue: 'Drop files here' })}</p>
              </div>
            </div>
          )}

          {(attachedFiles.length > 0 || reviewComments.length > 0) && (
            <PromptInputHeader>
              {reviewComments.length > 0 && onRemoveReviewComment && onUpdateReviewComment && onClearReviewComments && (
                <ReviewCommentsBar
                  comments={reviewComments}
                  onRemove={onRemoveReviewComment}
                  onUpdate={onUpdateReviewComment}
                  onClearAll={onClearReviewComments}
                />
              )}
              {attachedFiles.length > 0 && (
              <div className="rounded-xl bg-muted/40 p-2">
                {attachmentUploadSummary && (
                  <div className="mb-2 px-1" aria-live="polite">
                    {attachmentUploadSummary.uploadingCount > 0 ? (
                      <>
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-primary">
                            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden />
                            <span className="truncate">
                              {attachmentUploadSummary.percent >= 99
                                ? t('input.attachments.finalizing', { defaultValue: 'Saving file on server…' })
                                : attachmentUploadSummary.totalCount > 1
                                  ? t('input.attachments.uploadingMultiple', {
                                      done: attachmentUploadSummary.uploadedCount,
                                      total: attachmentUploadSummary.totalCount,
                                      percent: attachmentUploadSummary.percent,
                                      defaultValue: 'Uploading files ({{done}}/{{total}}) · {{percent}}%',
                                    })
                                  : t('input.attachments.uploadingSingle', {
                                      percent: attachmentUploadSummary.percent,
                                      defaultValue: 'Uploading file · {{percent}}%',
                                    })}
                            </span>
                          </span>
                          <span className="shrink-0 font-mono text-[11px] font-medium text-muted-foreground tabular-nums">
                            {attachmentUploadSummary.percent}%
                          </span>
                        </div>
                        <div
                          role="progressbar"
                          aria-label={t('input.attachments.uploadProgress', { defaultValue: 'File upload progress' })}
                          aria-valuenow={attachmentUploadSummary.percent}
                          aria-valuemin={0}
                          aria-valuemax={100}
                          className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-border/60"
                        >
                          <div
                            className="h-full rounded-full bg-primary transition-[width] duration-150 ease-out"
                            style={{ width: `${Math.max(4, attachmentUploadSummary.percent)}%` }}
                          />
                        </div>
                      </>
                    ) : attachmentUploadSummary.allUploaded ? (
                      <>
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-emerald-600 dark:text-emerald-400">
                            <CheckCircle2Icon className="h-3.5 w-3.5 shrink-0" aria-hidden />
                            <span className="truncate">
                              {attachmentUploadSummary.uploadedCount > 1
                                ? t('input.attachments.readyMultiple', {
                                    count: attachmentUploadSummary.uploadedCount,
                                    defaultValue: '{{count}} files uploaded — ready to send',
                                  })
                                : t('input.attachments.readySingle', {
                                    defaultValue: 'Uploaded — ready to send',
                                  })}
                            </span>
                          </span>
                          <span className="shrink-0 font-mono text-[11px] font-medium text-emerald-600 dark:text-emerald-400 tabular-nums">
                            100%
                          </span>
                        </div>
                        <div
                          role="progressbar"
                          aria-label={t('input.attachments.uploadProgress', { defaultValue: 'File upload progress' })}
                          aria-valuenow={100}
                          aria-valuemin={0}
                          aria-valuemax={100}
                          className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-emerald-500/20"
                        >
                          <div className="h-full w-full rounded-full bg-emerald-500/80" />
                        </div>
                      </>
                    ) : attachmentUploadSummary.errorCount > 0 ? (
                      <div className="flex items-center justify-between gap-2 text-xs text-destructive">
                        <span className="inline-flex min-w-0 items-center gap-1.5 font-medium">
                          <AlertCircleIcon className="h-3.5 w-3.5 shrink-0" aria-hidden />
                          <span className="truncate">
                            {t('input.attachments.failedCount', {
                              count: attachmentUploadSummary.errorCount,
                              defaultValue: '{{count}} file upload failed',
                            })}
                          </span>
                        </span>
                        {onRetryFailedAttachments && (
                          <button
                            type="button"
                            onClick={onRetryFailedAttachments}
                            className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-0.5 font-medium text-primary transition-colors hover:bg-primary/10"
                          >
                            <RotateCwIcon className="h-3 w-3" aria-hidden />
                            <span>{t('input.attachments.retryAll', { defaultValue: 'Retry failed' })}</span>
                          </button>
                        )}
                      </div>
                    ) : null}
                  </div>
                )}
                <div className="flex flex-wrap gap-2">
                  {attachedFiles.map((file, index) => (
                    <ComposerAttachment
                      key={`${file.name}-${file.lastModified}-${index}`}
                      file={file}
                      onRemove={() => onRemoveAttachment(index)}
                      error={fileErrors.get(file.name)}
                      uploadState={attachmentUploads?.get(file)}
                      onRetry={onRetryAttachmentUpload ? () => onRetryAttachmentUpload(index) : undefined}
                    />
                  ))}
                </div>
              </div>
              )}
            </PromptInputHeader>
          )}

          {pasteNotice && (
            <div className="px-4 pt-1 text-[11px] text-primary">
              {pasteNotice}
            </div>
          )}

          {promptSuggestion && !input.trim() && onAcceptPromptSuggestion && (
            <div className="flex items-center justify-between gap-2 px-3 pt-1.5 text-xs">
              <button
                type="button"
                onClick={onAcceptPromptSuggestion}
                title="点击或按 Tab 采纳建议"
                className="inline-flex min-w-0 items-center gap-1.5 rounded-full border border-primary/25 bg-primary/[0.06] px-2.5 py-0.5 text-left text-[11px] text-foreground/85 transition-colors hover:border-primary/50 hover:bg-primary/10"
              >
                <Sparkles className="h-3 w-3 shrink-0 text-primary" />
                <span className="truncate">{promptSuggestion}</span>
                <kbd className="hidden shrink-0 rounded bg-muted px-1 py-0.5 font-mono text-[9px] text-muted-foreground sm:inline">Tab</kbd>
              </button>
              {onDismissPromptSuggestion && (
                <button
                  type="button"
                  onClick={onDismissPromptSuggestion}
                  aria-label="忽略建议"
                  className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  <XIcon className="h-3 w-3" />
                </button>
              )}
            </div>
          )}

          <input {...getInputProps()} />

          {fileErrors.size > 0 && (
            <div role="alert" className="px-4 py-2 text-sm text-destructive">
              {Array.from(fileErrors, ([name, message]) => (
                <p key={name}>{name}: {message}</p>
              ))}
            </div>
          )}

          <PromptInputBody>
            <div ref={inputHighlightRef} aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden rounded-[24px] sm:rounded-xl">
              <div className="chat-input-placeholder block w-full whitespace-pre-wrap break-words px-4 pb-1.5 pt-3 text-[max(16px,1rem)] leading-6 text-transparent sm:py-2 sm:text-sm">
                {renderInputWithMentions(input)}
              </div>
            </div>

            <PromptInputTextarea
              ref={textareaRef}
              dir="auto"
              enterKeyHint={isTouchMobileOrTablet ? 'enter' : 'send'}
              value={input}
              onChange={onInputChange}
              onClick={onTextareaClick}
              onKeyDown={(event) => {
                if (
                  event.key === 'Tab'
                  && !event.shiftKey
                  && !input.trim()
                  && promptSuggestion
                  && onAcceptPromptSuggestion
                ) {
                  event.preventDefault();
                  onAcceptPromptSuggestion();
                  return;
                }
                onTextareaKeyDown(event);
              }}
              onPaste={onTextareaPaste}
              onScroll={(event) => onTextareaScrollSync(event.target as HTMLTextAreaElement)}
              onFocus={() => onInputFocusChange?.(true)}
              onBlur={() => onInputFocusChange?.(false)}
              onInput={onTextareaInput}
              placeholder={placeholder}
            />
        </PromptInputBody>

        <PromptInputFooter ref={footerRef} className={isFooterOneRow ? 'flex-nowrap gap-x-2' : 'flex-wrap gap-y-1'}>
          <PromptInputTools className={isFooterOneRow ? 'min-w-0 shrink-0' : 'min-w-0'}>
            <PromptInputButton
              tooltip={{ content: t('input.attachFiles') }}
              onClick={openAttachmentPicker}
              aria-label={t('input.attachFiles')}
            >
              <PaperclipIcon />
            </PromptInputButton>

            {onVoiceTranscript && voiceAvailable && (
              <VoiceInputButton state={voiceState} onToggle={voiceToggle} errorMsg={voiceError} />
            )}

            <TokenUsageSummary
              usage={tokenBudget}
              onClick={onShowTokenUsage}
              provider={provider}
              model={model}
              connectionId={activeConnectionId}
            />

            <PromptInputButton
              tooltip={{ content: t('input.showAllCommands') }}
              onClick={onToggleCommandMenu}
              className="relative"
            >
              <MessageSquareIcon />
              {slashCommandsCount > 0 && (
                <span
                  className="absolute -right-1 -top-1 flex h-4 w-4 items-center justify-center rounded-full bg-primary text-[10px] font-bold text-primary-foreground"
                >
                  {slashCommandsCount}
                </span>
              )}
            </PromptInputButton>

            {hasInput && (
              <PromptInputButton
                tooltip={{ content: t('input.clearInput', { defaultValue: 'Clear input' }) }}
                onClick={onClearInput}
                className="hidden sm:flex"
              >
                <XIcon />
              </PromptInputButton>
            )}

            {hasInput && (
              <PromptInputButton
                tooltip={{ content: copiedDeepLink ? '已复制 Prompt 分享深链' : '复制可分享 Prompt 深链 URL' }}
                onClick={() => {
                  const link = buildPromptDeepLink({
                    draft: input,
                    projectId,
                    provider,
                    model,
                  });
                  void copyTextToClipboard(link).then(() => {
                    setCopiedDeepLink(true);
                    window.setTimeout(() => setCopiedDeepLink(false), 1800);
                  });
                }}
                aria-label="复制 Prompt 深链"
                className="hidden sm:flex"
              >
                {copiedDeepLink ? <Check className="h-4 w-4 text-emerald-500" /> : <Link2 className="h-4 w-4" />}
              </PromptInputButton>
            )}

            {onReplaceInputFromStash && (
              <PromptStashControl
                currentInput={input}
                projectId={projectId}
                projectName={projectName}
                onReplaceInput={onReplaceInputFromStash}
              />
            )}

            {onToggleSideChat && (
              <PromptInputButton
                tooltip={{ content: isSideChatOpen ? '收起侧聊 (/side)' : '打开侧聊，不污染主会话 (/side)' }}
                onClick={onToggleSideChat}
                aria-label="侧聊"
                aria-pressed={isSideChatOpen}
                className={isSideChatOpen ? 'bg-primary/10 text-primary' : undefined}
              >
                <MessageSquareDashed className="h-4 w-4" />
              </PromptInputButton>
            )}

            {onToggleSubagentsDrawer && (
              <PromptInputButton
                tooltip={{
                  content: delegatedRunningCount > 0
                    ? `子代理中心（${delegatedRunningCount} 个运行中）`
                    : '打开子代理中心（跨引擎委派与原生子代理）',
                }}
                onClick={onToggleSubagentsDrawer}
                aria-label="子代理"
                aria-pressed={isSubagentsDrawerOpen}
                className={`relative ${isSubagentsDrawerOpen ? 'bg-indigo-500/15 text-indigo-600 dark:text-indigo-400' : ''}`}
              >
                <Network className="h-4 w-4" />
                {delegatedRunningCount > 0 ? (
                  <span className="absolute -right-1 -top-1 flex h-4 min-w-[1rem] items-center justify-center rounded-full bg-indigo-500 px-1 text-[10px] font-bold text-white">
                    {delegatedRunningCount}
                  </span>
                ) : delegatedTotalCount > 0 ? (
                  <span className="absolute -right-1 -top-1 flex h-3.5 min-w-[0.875rem] items-center justify-center rounded-full bg-muted-foreground/80 px-0.5 text-[9px] font-semibold text-background">
                    {delegatedTotalCount}
                  </span>
                ) : null}
              </PromptInputButton>
            )}

            {projectPath && (
              <MultiModelLaunchPopover
                projectPath={projectPath}
                currentInput={input}
                onClearInput={onClearInput}
                onOpenSession={onNavigateToSession}
              />
            )}

          </PromptInputTools>

          <div
            ref={controlsRef}
            className={`ml-auto flex items-center justify-end gap-1.5 sm:gap-2 ${footerLayout === 'wrap' ? 'max-w-full flex-wrap' : 'min-w-0 max-w-full flex-nowrap'}`}
          >
            <span className={input.trim() ? 'inline-flex' : 'hidden sm:inline-flex'}>
              <ScheduleMessagePopover
                disabled={!input.trim()}
                onSchedule={onScheduleMessage}
              />
            </span>

            {supportsFastMode && (
              <button
                type="button"
                aria-label={t('composer.fastMode', { defaultValue: 'Fast mode' })}
                aria-pressed={Boolean(fastMode)}
                disabled={fastModePending}
                title={fastModeError
                  ? t('composer.fastModeError', { defaultValue: 'Could not load or save Fast mode. Try again.' })
                  : t('composer.fastModeHint', { defaultValue: 'Faster responses; uses more of your quota. Availability depends on your model and account.' })}
                onClick={() => onSelectFastMode?.(!fastMode)}
                className={`flex h-8 shrink-0 items-center gap-1 rounded-lg border px-2 text-xs font-medium transition-colors disabled:opacity-50 ${fastMode ? 'border-blue-500/40 bg-blue-500/10 text-blue-500' : 'border-border/60 bg-muted/40 text-muted-foreground hover:bg-muted'}`}
              >
                {fastModePending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Zap className="h-3.5 w-3.5" />}
                <span>Fast</span>
                {fastModeError && <span role="alert">!</span>}
              </button>
            )}

            {/* One segmented control: what was asked for (model · effort) | what actually answered (real model · speed).
                The child selectors only strip the two triggers' own frames; their menus render in portals. */}
            <div className="flex min-w-0 shrink items-center rounded-lg border border-border/60 bg-muted/40 [&>button]:rounded-r-none [&>button]:border-0 [&>button]:bg-transparent [&>span>button]:rounded-l-none [&>span>button]:border-0 [&>span]:border-l [&>span]:border-border/60">
              <ComposerModelMenu
                effort={effort}
                effortOptions={availableEffortOptions}
                onSelectEffort={onSelectEffort}
                model={model}
                modelOptions={availableModelOptions}
                onSelectModel={onSelectModel}
                onSelectModelAndEffort={onSelectModelAndEffort}
                allowOptionEffort={allowOptionEffort}
                modelsLoading={modelsLoading}
              />

              <span className="hidden min-w-0 sm:inline-flex">
                <MonitorButton model />
              </span>
            </div>

            <ComposerPermissionMenu
              permissionMode={permissionMode}
              permissionModes={availablePermissionModes}
              onSelectPermissionMode={onSelectPermissionMode}
              providerLabel={providerLabel}
            />

            <BackgroundCompactionBadge sessionId={sessionId} isLoading={isLoading} />

            {onTriggerIdleCompaction && (
              <IdleCompactionChip
                sessionId={sessionId}
                provider={provider}
                isLoading={isLoading}
                tokenBudget={tokenBudget}
                onTriggerCompact={onTriggerIdleCompaction}
              />
            )}

            <PromptInputSubmit
              onClick={
                canSendWhileLoading
                  ? (e: MouseEvent<HTMLButtonElement>) => {
                      e.preventDefault();
                      onSubmit(e);
                    }
                  : isLoading
                    ? onAbortSession
                    : isRecording
                      ? (e: MouseEvent<HTMLButtonElement>) => {
                          e.preventDefault();
                          voiceStop({ send: true });
                        }
                      : undefined
              }
              disabled={
                isLoading
                  ? false
                  : isRecording
                    ? false
                    : isTranscribing
                      ? true
                      : !input.trim() && attachedFiles.length === 0 && reviewComments.length === 0
              }
              aria-label={submitAriaLabel}
              title={submitTitle}
              className="h-9 w-9 rounded-full sm:h-10 sm:w-10 sm:rounded-lg"
            >
              {isTranscribing || isSubmittingUpload ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : canSendWhileLoading ? (
                <SendHorizonalIcon className="h-4 w-4" />
              ) : undefined}
            </PromptInputSubmit>
          </div>
        </PromptInputFooter>

        {/* Below the footer, not inside it, so the footer's row never has to wrap for it.
            -mt-1 and px-5 put it where it sat as the footer's last row. */}
        <div
          className={`-mt-1 hidden px-5 pb-2 text-center text-xs leading-4 text-muted-foreground/50 transition-opacity duration-200 lg:block ${
            input.trim() && !canSendWhileLoading ? 'opacity-0' : 'opacity-100'
          }`}
        >
          {submitHint}
        </div>
      </PromptInput>
      </div>}
    </div>
  );
}
