import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type {
  ChangeEvent,
  Dispatch,
  FormEvent,
  KeyboardEvent,
  MouseEvent,
  SetStateAction,
  TouchEvent,
} from 'react';
import { useTranslation } from 'react-i18next';

import { api, readApiJson } from '@/shared/api';
import { shouldSubmitOnEnterKey, useIsTouchMobileOrTablet } from '@/shared/hooks/useDeviceSettings';
import type { ChatAttachment, ChatMessage, LLMProvider, MarkSessionProcessing, PendingPermissionRequest, PermissionMode, Project, ProjectSession, QueuedDraft, SessionActivityMap, SessionEstablishedContext, SlashCommand } from '@/shared/types';
import { draftGeneration, readDraftText, subscribeToChatDrafts, writeDraftText } from '@/shared/chatDrafts';
import { describeBackgroundTask, ownBackgroundTasks } from '@/modules/chat/utils/backgroundTasks';
import { createFakeSubmitEvent } from '@/modules/chat/utils/composerSubmit';
import type { ComposerSubmit, SubmitOptions } from '@/modules/chat/utils/composerSubmit';
import { useBackgroundSendPrompt } from '@/modules/chat/hooks/useBackgroundSendPrompt';
import { useComposerAttachments } from '@/modules/chat/hooks/useComposerAttachments';
import { useComposerCommands } from '@/modules/chat/hooks/useComposerCommands';
import { useComposerSessionActions } from '@/modules/chat/hooks/useComposerSessionActions';
import { useFileMentions } from '@/modules/chat/hooks/useFileMentions';
import { useImeComposition } from '@/modules/chat/hooks/useImeComposition';
import { useInputHistory } from '@/modules/chat/hooks/useInputHistory';
import { useQueuedDraft } from '@/modules/chat/hooks/useQueuedDraft';
import { useReviewCommentActions } from '@/modules/chat/hooks/useReviewCommentActions';
import { getNotificationSessionSummary, useSendOptions } from '@/modules/chat/hooks/useSendOptions';
import { useSlashCommands } from '@/modules/chat/hooks/useSlashCommands';
import { stashPromptText } from '@/modules/chat/utils/promptStashStore';
import { consumeReviewComments, formatReviewCommentsForPrompt, useProjectReviewComments } from '@/shared/reviewComments';

function createClientMessageId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();

  // Self-hosted HTTP pages have getRandomValues even without a secure context.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

type UseChatComposerStateArgs = {
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  currentSessionId: string | null;
  /** One-time opt-in for the first message of the current draft. */
  enableQuotaAutoContinue?: boolean;
  provider: LLMProvider;
  connectionId?: string;
  permissionMode: PermissionMode | string;
  cyclePermissionMode: () => void;
  resolvePermissionModeForProvider: (provider: LLMProvider, requestedMode: PermissionMode | string) => PermissionMode;
  /**
   * Model every send and command carries: the open session's model when there
   * is one, otherwise the user's per-provider selection.
   */
  currentProviderModel: string;
  currentProviderEffort: string;
  fastMode?: boolean;
  agyUseClaude?: boolean;
  agyArmor?: boolean;
  agyTransam?: boolean;
  agyFast?: boolean;
  isLoading: boolean;
  processingSessions?: SessionActivityMap;
  canAbortSession: boolean;
  tokenBudget: Record<string, unknown> | null;
  sendMessage: (message: unknown) => void;
  sendByCtrlEnter?: boolean;
  onSessionProcessing?: MarkSessionProcessing;
  /**
   * Invoked with the freshly allocated session id when the user sends the
   * first message of a brand-new conversation. The backend allocates the id
   * via POST /api/providers/sessions BEFORE the websocket send, so the id is
   * stable for the conversation's whole lifetime — the consumer navigates to
   * /session/:id and records it as the current session.
   */
  onSessionEstablished?: (sessionId: string, context: SessionEstablishedContext) => void;
  onFileOpen?: (filePath: string, diffInfo?: unknown) => void;
  onShowSettings?: () => void;
  scrollToBottom: () => void;
  addMessage: (msg: ChatMessage) => void;
  setIsUserScrolledUp: (isScrolledUp: boolean) => void;
  setPendingPermissionRequests: Dispatch<SetStateAction<PendingPermissionRequest[]>>;
  /** Opens the ephemeral side-chat drawer when the user submits `/side` or `/btw`. */
  onOpenSideChat?: (prompt: string) => void;
};

const isImageAttachment = (attachment: ChatAttachment) => {
  if (attachment.mimeType?.startsWith('image/')) return true;
  return /\.(gif|jpe?g|png|svg|webp)$/i.test(attachment.path || attachment.name || '');
};

export function useChatComposerState({
  connectionId,
  selectedProject,
  selectedSession,
  currentSessionId,
  enableQuotaAutoContinue,
  provider,
  permissionMode,
  cyclePermissionMode,
  resolvePermissionModeForProvider,
  currentProviderModel,
  currentProviderEffort,
  fastMode,
  agyUseClaude,
  agyArmor,
  agyTransam,
  agyFast,
  isLoading,
  processingSessions,
  canAbortSession,
  tokenBudget,
  sendMessage,
  onSessionProcessing,
  onSessionEstablished,
  onFileOpen,
  onShowSettings,
  scrollToBottom,
  addMessage,
  setIsUserScrolledUp,
  setPendingPermissionRequests,
  onOpenSideChat,
}: UseChatComposerStateArgs) {
  const { t } = useTranslation('chat');
  const isTouchMobileOrTablet = useIsTouchMobileOrTablet();
  // The composer text together with the chat scope it belongs to. They are one
  // state rather than a value plus a ref because they have to move in lockstep:
  // on a session switch there is one commit where the scope has already changed
  // while the text has not, and anything that persisted the text in that commit
  // would write the previous session's message into the new session's draft.
  // A ref cannot express this — React evaluates a state updater eagerly, so a
  // ref set inside one is already ahead by the time the effects run.
  //
  // Restored synchronously from the draft mirror so a reload shows what was
  // being typed on the first paint rather than after the drafts request lands.
  /**
   * The already-sent message the composer is currently replacing, or null.
   *
   * Holds the anchor rather than the message, because that is all the send
   * needs and it keeps a stale message object from being captured while the
   * transcript refreshes underneath the composer. The scope is there because
   * the composer outlives a chat switch, and what is sent in another chat
   * replaces nothing.
   */
  const [editing, setEditing] = useState<{ scope: string | null; anchorId: string } | null>(null);

  const [inputState, setInputState] = useState<{ scope: string | null; value: string }>(() => {
    if (typeof window === 'undefined') {
      return { scope: null, value: '' };
    }
    const initialScope = selectedSession?.id || currentSessionId
      || (selectedProject ? `project:${selectedProject.projectId}` : null);
    return {
      scope: initialScope,
      value: initialScope ? readDraftText(initialScope) : '',
    };
  });
  const input = inputState.value;
  const [isTextareaExpanded, setIsTextareaExpanded] = useState(false);
  const reviewComments = useProjectReviewComments(selectedProject?.projectId);
  const reviewCommentsRef = useRef(reviewComments);
  reviewCommentsRef.current = reviewComments;

  const selectedProjectRef = useRef(selectedProject);
  selectedProjectRef.current = selectedProject;
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const inputHighlightRef = useRef<HTMLDivElement>(null);
  const textareaLineHeightRef = useRef<number | null>(null);
  const lastAutosizedInputRef = useRef<string | null>(null);
  const handleSubmitRef = useRef<ComposerSubmit | null>(null);
  const inputValueRef = useRef(input);
  const selectedProjectId = selectedProject?.projectId;
  // Prefer the stable backend-allocated id (selectedSession.id) but fall back
  // to currentSessionId for a just-established session that hasn't been
  // handed back to the parent's `selectedSession` prop yet.
  const sessionKey = selectedSession?.id || currentSessionId || null;
  // The chat scope a draft belongs to: the open session, or the project for a
  // chat that has not been sent yet and so has no session id. Drafts used to be
  // keyed by project alone, so every session in a project shared one draft.
  const draftScope = sessionKey ?? (selectedProjectId ? `project:${selectedProjectId}` : null);
  const draftScopeRef = useRef(draftScope);
  draftScopeRef.current = draftScope;
  // Keep the submitted draft's choice live through uploads and session creation.
  // Navigating away starts a separate choice and leaves the pending send intact.
  const autoContinueRef = useRef({ draftScope, provider, connectionId, enabled: enableQuotaAutoContinue });
  useLayoutEffect(() => {
    const choice = autoContinueRef.current;
    if (choice.draftScope === draftScope && choice.provider === provider && choice.connectionId === connectionId) {
      choice.enabled = enableQuotaAutoContinue;
    } else {
      autoContinueRef.current = { draftScope, provider, connectionId, enabled: enableQuotaAutoContinue };
    }
  }, [draftScope, provider, connectionId, enableQuotaAutoContinue]);
  const editingAnchorId = editing && editing.scope === draftScope ? editing.anchorId : null;
  const { isComposing } = useImeComposition();

  const setInput = useCallback<Dispatch<SetStateAction<string>>>((next) => {
    setInputState((previous) => ({
      scope: draftScopeRef.current,
      value: typeof next === 'function' ? next(previous.value) : next,
    }));
  }, []);
  const sessionKeyRef = useRef(sessionKey);
  sessionKeyRef.current = sessionKey;

  // Recall writes go through the same pair of stores a send reads: the state
  // (for the render) and inputValueRef (so an immediate Enter submits the
  // recalled text, not a stale value).
  const setInputFromHistory = useCallback((value: string) => {
    setInput(value);
    inputValueRef.current = value;
  }, [setInput]);
  useEffect(() => {
    const insert = (event: Event) => {
      const text = (event as CustomEvent<string>).detail;
      if (typeof text === 'string') setInputFromHistory([inputValueRef.current, text].filter(Boolean).join('\n'));
    };
    window.addEventListener('mintcli-insert-template', insert);
    return () => window.removeEventListener('mintcli-insert-template', insert);
  }, [setInputFromHistory]);
  const { recordSentMessage, handleHistoryKeyDown } = useInputHistory({
    setInput: setInputFromHistory,
    textareaRef,
    scope: draftScope,
  });

  const { commandModalPayload, closeCommandModal, executeCommand, showCostModal, triggerIdleCompaction } = useComposerCommands({
    selectedProject,
    selectedSession,
    currentSessionId,
    provider,
    currentProviderModel,
    tokenBudget,
    input,
    setInput,
    inputValueRef,
    draftScopeRef,
    handleSubmitRef,
    addMessage,
    onFileOpen,
    onShowSettings,
  });

  const {
    slashCommands,
    slashCommandsCount,
    filteredCommands,
    frequentCommands,
    commandQuery,
    showCommandMenu,
    selectedCommandIndex,
    resetCommandMenuState,
    handleCommandSelect,
    handleToggleCommandMenu,
    handleCommandInputChange,
    handleCommandMenuKeyDown,
  } = useSlashCommands({
    selectedProject,
    provider,
    input,
    setInput,
    textareaRef,
    onExecuteCommand: executeCommand,
  });

  const {
    showFileDropdown,
    filteredFiles,
    selectedFileIndex,
    renderInputWithMentions,
    selectFile,
    setCursorPosition,
    handleFileMentionsKeyDown,
  } = useFileMentions({
    selectedProject,
    input,
    setInput,
    textareaRef,
  });

  const syncInputOverlayScroll = useCallback((target: HTMLTextAreaElement) => {
    if (!inputHighlightRef.current || !target) {
      return;
    }
    inputHighlightRef.current.scrollTop = target.scrollTop;
    inputHighlightRef.current.scrollLeft = target.scrollLeft;
  }, []);

  const resizeTextarea = useCallback((target: HTMLTextAreaElement) => {
    target.style.height = 'auto';
    const nextHeight = Math.max(22, target.scrollHeight);
    target.style.height = `${nextHeight}px`;

    let lineHeight = textareaLineHeightRef.current;
    if (!lineHeight) {
      lineHeight = parseInt(window.getComputedStyle(target).lineHeight);
      textareaLineHeightRef.current = Number.isFinite(lineHeight) ? lineHeight : 24;
    }

    const expanded = nextHeight > (textareaLineHeightRef.current || 24) * 2;
    setIsTextareaExpanded((previous) => previous === expanded ? previous : expanded);
    lastAutosizedInputRef.current = target.value;
  }, []);

  const {
    attachedFiles,
    setAttachedFiles,
    attachedFilesRef,
    attachmentUploads,
    isSubmittingUpload,
    fileErrors,
    pasteNotice,
    forceRawPasteUntilRef,
    seedUploadedAttachmentStates,
    clearAttachedFiles,
    ensureAttachmentsUploaded,
    removeAttachment,
    retryAttachmentUpload,
    retryFailedAttachments,
    handlePaste,
    getRootProps,
    getInputProps,
    isDragActive,
    openAttachmentPicker,
  } = useComposerAttachments(selectedProjectRef);

  const buildSendOptions = useSendOptions({
    connectionId,
    provider,
    selectedSession,
    currentProviderModel,
    currentProviderEffort,
    fastMode,
    agyUseClaude,
    agyArmor,
    agyTransam,
    agyFast,
    permissionMode,
    resolvePermissionModeForProvider,
  });

  // Read at send time through a ref: the map changes on every poll, and a
  // submit handler rebuilt that often would re-render the whole composer.
  const processingSessionsRef = useRef(processingSessions);
  // An upload can span turn completion or a session switch. Read committed activity at dispatch.
  const loadingRef = useRef(isLoading);
  useLayoutEffect(() => {
    processingSessionsRef.current = processingSessions;
    loadingRef.current = isLoading;
  }, [processingSessions, isLoading]);

  const consumeAttachments = useCallback((submitted: File[]) => {
    if (!submitted.length) return;
    if (attachedFilesRef.current === submitted) {
      clearAttachedFiles();
      return;
    }
    // The attachment hook keys upload records by File, including same-name files.
    for (const file of submitted) {
      const index = attachedFilesRef.current.indexOf(file);
      if (index >= 0) removeAttachment(index);
    }
  }, [attachedFilesRef, clearAttachedFiles, removeAttachment]);

  const { backgroundSendPrompt, askBeforeSendingOverBackgroundWork, resolveBackgroundSendPrompt } = useBackgroundSendPrompt();

  // An old composer may finish uploading after its account has signed out.
  const composerGeneration = useRef(draftGeneration());
  const {
    queuedDraft,
    setQueuedDraft,
    queuedDraftSessionRef,
    queueMessage,
    editQueuedDraft,
    deleteQueuedDraft,
  } = useQueuedDraft({
    sessionKey,
    sessionKeyRef,
    draftScopeRef,
    composerGeneration,
    setInput,
    inputValueRef,
    textareaRef,
    setIsTextareaExpanded,
    resetCommandMenuState,
    attachedFilesRef,
    setAttachedFiles,
    clearAttachedFiles,
    seedUploadedAttachmentStates,
    recordSentMessage,
    addMessage,
    t,
  });

  const submitMessage = useCallback(
    async (
      event: FormEvent<HTMLFormElement> | MouseEvent | TouchEvent | KeyboardEvent<HTMLTextAreaElement>,
      queuedSubmission?: QueuedDraft,
      submitOptions?: SubmitOptions,
    ) => {
      event.preventDefault();
      const submittedScope = draftScopeRef.current;
      const autoContinue = autoContinueRef.current;
      const submittedText = inputValueRef.current;
      let currentInput = queuedSubmission?.content ?? submittedText;
      const currentAttachments = queuedSubmission?.attachments ?? attachedFiles;
      const previouslyUploadedAttachments = queuedSubmission?.uploadedAttachments ?? [];
      const activeReviewComments = queuedSubmission ? [] : reviewCommentsRef.current;
      if (
        (
          !currentInput.trim()
          && activeReviewComments.length === 0
          && currentAttachments.length === 0
          && previouslyUploadedAttachments.length === 0
        )
        || !selectedProject
      ) {
        return;
      }

      // Intercept `/side` and `/btw` client-side to open ephemeral Side Chat without polluting main history.
      const trimmedCommand = currentInput.trim();
      if (!submitOptions?.skipCommandInterception && onOpenSideChat && /^\/(?:side|btw)(?:\s|$)/i.test(trimmedCommand)) {
        const sidePrompt = trimmedCommand.replace(/^\/(?:side|btw)\s*/i, '').trim();
        onOpenSideChat(sidePrompt);
        setInput('');
        inputValueRef.current = '';
        resetCommandMenuState();
        setIsTextareaExpanded(false);
        if (textareaRef.current) {
          textareaRef.current.style.height = 'auto';
        }
        return;
      }

      // Intercept `/goal` commands to configure continuous goal advancement loop.
      if (!submitOptions?.skipCommandInterception && /^\/goal(?:\s|$)/i.test(trimmedCommand)) {
        const rest = trimmedCommand.replace(/^\/goal\s*/i, '').trim();
        const targetSessionId = currentSessionId || selectedSession?.id || null;
        if (targetSessionId) {
          const lower = rest.toLowerCase();
          if (lower === 'pause' || lower === 'resume' || lower === 'clear' || lower === 'stop' || lower === 'cancel') {
            const action = lower === 'pause' ? 'pause' : lower === 'resume' ? 'resume' : 'clear';
            void api.goals.update(targetSessionId, { action }).catch(() => undefined);
            setInput('');
            inputValueRef.current = '';
            resetCommandMenuState();
            setIsTextareaExpanded(false);
            if (textareaRef.current) textareaRef.current.style.height = 'auto';
            return;
          }
          if (rest && lower !== 'status') {
            const maxMatch = /^--max[=\s]+(\d+)\s+([\s\S]+)$/i.exec(rest);
            const maxIterations = maxMatch ? Number.parseInt(maxMatch[1], 10) : undefined;
            const criteria = maxMatch ? maxMatch[2].trim() : rest;
            void api.goals.update(targetSessionId, { action: 'set', criteria, maxIterations }).catch(() => undefined);
            // Fall through with an actionable prompt so the first goal iteration starts immediately.
            currentInput = `[Goal Loop Started]\nAcceptance Criteria: ${criteria}\n\nWork toward the acceptance criteria above, verify all checks, and include [GOAL_MET] once every criterion is verified.`;
          }
        }
      }

      // Intercept slash commands only when "/" is the first input character.
      // Also accept exact "help" as a convenience alias for users who expect CLI-style help.
      const commandInput = currentInput.trimEnd();
      const isHelpAlias = commandInput.trim().toLowerCase() === 'help';
      if (!submitOptions?.skipCommandInterception && (commandInput.startsWith('/') || isHelpAlias)) {
        // The name ends at the first whitespace of any kind, so "/cmd" followed
        // by a line break still runs /cmd (the Claude Code CLI splits the same way).
        const firstWhitespace = commandInput.search(/\s/);
        const commandName = isHelpAlias
          ? '/help'
          : firstWhitespace > 0 ? commandInput.slice(0, firstWhitespace) : commandInput;
        const matchedCommand =
          slashCommands.find((cmd: SlashCommand) => cmd.name === commandName) ||
          (commandName === '/help'
            ? ({
                name: '/help',
                description: 'Show help documentation for Claude Code',
                namespace: 'builtin',
                metadata: { type: 'builtin' },
              } as SlashCommand)
            : undefined);
        if (matchedCommand && matchedCommand.type !== 'skill') {
          executeCommand(matchedCommand, isHelpAlias ? '/help' : commandInput);
          recordSentMessage(currentInput);
          setInput('');
          inputValueRef.current = '';
          clearAttachedFiles({ abortInFlight: true });
          resetCommandMenuState();
          setIsTextareaExpanded(false);
          if (textareaRef.current) {
            textareaRef.current.style.height = 'auto';
          }
          return;
        }
      }

      const messageContent = activeReviewComments.length > 0
        ? formatReviewCommentsForPrompt(activeReviewComments, currentInput)
        : currentInput;

      let uploadedAttachments = previouslyUploadedAttachments;
      if (uploadedAttachments.length === 0 && currentAttachments.length > 0) {
        try {
          uploadedAttachments = await ensureAttachmentsUploaded(currentAttachments);
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Unknown error';
          console.error('File upload failed:', error);
          addMessage({
            type: 'error',
            content: `Failed to upload files: ${message}`,
            timestamp: new Date(),
          });
          return;
        }
      }

      const resolvedProjectPath = selectedProject.fullPath || selectedProject.path || '';
      const sessionSummary = getNotificationSessionSummary(selectedSession, currentInput);

      // The conversation always has a stable backend-allocated session id
      // BEFORE the first websocket send: brand-new chats allocate one here
      // via the session gateway. There is no client-visible session-id
      // handoff later — this id stays valid for the conversation's lifetime.
      let targetSessionId = selectedSession?.id || currentSessionId || null;
      let createdSessionName: string | null | undefined;
      let quotaAutoContinueOnSend = false;
      if (!targetSessionId) {
        createdSessionName = sessionSummary;
        try {
          const response = await api.providers.createSession({
            provider,
            projectPath: resolvedProjectPath,
            initialMessage: messageContent,
            ...(provider === 'codex' && fastMode !== undefined ? { fastMode } : {}),
          });
          if (!response.ok) {
            throw new Error(`Failed to create session (${response.status})`);
          }
          const body = await response.json();
          targetSessionId = body?.data?.sessionId || null;
          quotaAutoContinueOnSend = body?.data?.quotaAutoContinueOnSend === true;
          // A blank server name would leave the session unlabeled, so the local
          // summary stays the fallback unless a real name comes back.
          const returnedSessionName = typeof body?.data?.sessionName === 'string'
            ? body.data.sessionName.trim()
            : '';
          if (returnedSessionName) {
            createdSessionName = returnedSessionName;
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Unknown error';
          console.error('Session creation failed:', error);
          addMessage({
            type: 'error',
            content: `Failed to start a new session: ${message}`,
            timestamp: new Date(),
          });
          return;
        }

        if (!targetSessionId) {
          addMessage({
            type: 'error',
            content: 'Failed to start a new session: no session id returned.',
            timestamp: new Date(),
          });
          return;
        }
      }

      // A new turn replaces the CLI process a session's background work runs
      // under: the agents, workflows and commands it still has going are
      // stopped, or finish where nothing is listening. Sending is the user's
      // call, but not one to make for them — and queueing behind the work,
      // which the server holds until it finishes, is the safe alternative.
      const backgroundActivity = processingSessionsRef.current?.get(targetSessionId);
      const stillRunning = () => {
        if (sessionKeyRef.current === targetSessionId) return loadingRef.current;
        const activity = targetSessionId && processingSessionsRef.current?.get(targetSessionId);
        return Boolean(activity && !activity.background);
      };
      if (backgroundActivity?.background && !stillRunning()) {
        const work = ownBackgroundTasks(backgroundActivity.tasks ?? [])
          .map((task) => describeBackgroundTask(task, t));
        const choice = await askBeforeSendingOverBackgroundWork(work);
        if (choice === 'cancel') {
          return;
        }
        if (choice === 'queue') {
          if (queuedSubmission) {
            queuedDraftSessionRef.current = sessionKey;
            setQueuedDraft(queuedSubmission);
            return;
          }
          // Attachments were uploaded above; queue the same descriptors.
          const persisted = await queueMessage({
            content: messageContent,
            attachments: currentAttachments,
            uploadedAttachments,
            options: buildSendOptions(messageContent),
          }, targetSessionId, currentInput);
          if (persisted && submittedScope === draftScopeRef.current) consumeAttachments(currentAttachments);
          if (persisted && activeReviewComments.length) {
            consumeReviewComments(selectedProject.projectId, activeReviewComments);
          }
          return;
        }
      }

      const attachmentRecords = uploadedAttachments as ChatAttachment[];
      const clientMessageId = provider === 'antigravity' ? createClientMessageId() : undefined;
      const userMessage: ChatMessage = {
        type: 'user',
        content: messageContent,
        images: attachmentRecords.filter(isImageAttachment),
        files: attachmentRecords.filter((attachment) => !isImageAttachment(attachment)),
        timestamp: new Date(),
        ...(clientMessageId ? { clientMessageId } : {}),
        // Tags this echo as the replacement, so the truncation the server
        // broadcasts a moment later cuts the turns being replaced without
        // taking the message the user just sent with them.
        ...(editingAnchorId ? { replacesAnchorId: editingAnchorId } : {}),
      };

      if (composerGeneration.current !== draftGeneration()) return;
      const enableQuotaAutoContinue = createdSessionName !== undefined && autoContinue.enabled;
      // One message shape for every provider. The backend resolves the
      // provider, project path, and provider-native resume id from the
      // session row; `options` only carries composer-level preferences.
      const accepted: unknown = sendMessage({
        // Replacing an already-sent message is its own frame: it changes the
        // shape of the conversation, so it gets validated separately and can
        // report why it was refused.
        type: editingAnchorId ? 'chat.edit-send' : 'chat.send',
        sessionId: targetSessionId,
        ...(enableQuotaAutoContinue ? { enableQuotaAutoContinue: true } : {}),
        ...(editingAnchorId ? { anchorId: editingAnchorId } : {}),
        content: messageContent,
        options: {
          ...(queuedSubmission?.options ?? buildSendOptions(messageContent)),
          attachments: uploadedAttachments,
          ...(clientMessageId ? { clientMessageId } : {}),
        },
      });
      if (accepted === false) return;

      // The new web bundle can reach a server which has not restarted yet.
      // Only that server needs a separate enable, and only after a real send.
      if (enableQuotaAutoContinue && !quotaAutoContinueOnSend) {
        void api.scheduledMessages.updateQuotaAutoContinue(targetSessionId, {
          action: 'enable', connectionId: autoContinue.connectionId,
        }).then(readApiJson).catch(() => {
          if (sessionKeyRef.current === targetSessionId) {
            addMessage({ type: 'error', content: '消息已发送，自动模式未能开启，请重试。', timestamp: new Date() });
          }
        });
      }

      // Uploads and session creation can outlive the composer that submitted.
      // Clear only the sent text, even when another session is now open.
      const stillOpen = submittedScope === draftScopeRef.current;
      if (!queuedSubmission && stillOpen && inputValueRef.current === submittedText) {
        setInput('');
        inputValueRef.current = '';
        resetCommandMenuState();
        setIsTextareaExpanded(false);
        if (textareaRef.current) textareaRef.current.style.height = 'auto';
      }
      if (!queuedSubmission && submittedScope && readDraftText(submittedScope) === submittedText) {
        writeDraftText(submittedScope, '');
      }
      setEditing((current) => (current?.scope === submittedScope ? null : current));
      if (stillOpen) {
        if (createdSessionName !== undefined) {
          onSessionEstablished?.(targetSessionId, {
            provider,
            project: selectedProject,
            summary: createdSessionName,
          });
        }
        if (!queuedSubmission) consumeAttachments(currentAttachments);
        addMessage(userMessage);
        setIsUserScrolledUp(false);
        setTimeout(() => scrollToBottom(), 100);
      }
      // Mark this request as processing in the per-session activity map (the
      // single source of truth the indicator derives from). When a turn is
      // already in flight, keep its live status text intact while continuing.
      onSessionProcessing?.(
        targetSessionId,
        stillRunning() ? undefined : { statusText: null, canInterrupt: true },
      );

      // Recorded under the (possibly just-allocated) session id, so the first
      // message of a new chat lands in the history of the session the user is
      // navigated to. Queued drafts were recorded when they were queued; the
      // consecutive-duplicate check keeps this second call a no-op.
      recordSentMessage(currentInput || messageContent, targetSessionId);
      if (activeReviewComments.length > 0 && selectedProject?.projectId) {
        consumeReviewComments(selectedProject.projectId, activeReviewComments);
      }
    },
    [
      selectedSession,
      askBeforeSendingOverBackgroundWork,
      attachedFiles,
      buildSendOptions,
      clearAttachedFiles,
      currentSessionId,
      editingAnchorId,
      ensureAttachmentsUploaded,
      executeCommand,
      fastMode,
      setInput,
      consumeAttachments,
      onSessionProcessing,
      onSessionEstablished,
      onOpenSideChat,
      provider,
      queueMessage,
      queuedDraftSessionRef,
      recordSentMessage,
      resetCommandMenuState,
      scrollToBottom,
      selectedProject,
      sendMessage,
      sessionKey,
      setQueuedDraft,
      addMessage,
      setIsUserScrolledUp,
      slashCommands,
      t,
    ],
  );

  // Chat scopes with a submit still awaiting its upload or, for a brand-new
  // chat, its session id. The composer does not change until that returns (the
  // text stays, send stays enabled), so on a slow server the user submits
  // again — and each extra submit of a new chat allocated its own session and
  // sent it the same first message.
  const submittingScopesRef = useRef(new Set<string>());

  const handleSubmit = useCallback(
    async (
      event: FormEvent<HTMLFormElement> | MouseEvent | TouchEvent | KeyboardEvent<HTMLTextAreaElement>,
      queuedSubmission?: QueuedDraft,
      submitOptions?: SubmitOptions,
    ) => {
      const scope = draftScopeRef.current ?? '';
      if (submittingScopesRef.current.has(scope)) {
        // Still cancel the event: an ignored form submit must not reload the page.
        event.preventDefault();
        return;
      }
      submittingScopesRef.current.add(scope);
      try {
        await submitMessage(event, queuedSubmission, submitOptions);
      } finally {
        submittingScopesRef.current.delete(scope);
      }
    },
    [submitMessage],
  );

  // Set while rendering, as the scope of the chat is, so that the two are never about different chats.
  handleSubmitRef.current = handleSubmit;

  // A voice transcript either fills the input (to edit before sending) or, when the
  // user tapped "stop and send", is submitted straight away. Mirror the value into
  // inputValueRef synchronously so handleSubmit reads the new text, not the stale state.
  const handleVoiceTranscript = useCallback((text: string, send?: boolean) => {
    const base = inputValueRef.current.trim();
    const next = base ? `${base} ${text}` : text;
    setInput(next);
    inputValueRef.current = next;
    if (send) handleSubmitRef.current?.(createFakeSubmitEvent());
  }, [setInput]);

  useEffect(() => {
    inputValueRef.current = input;
  }, [input]);

  // Swap in the open scope's draft, and pick up one that arrives from another
  // device with the hydrated drafts.
  useEffect(() => {
    if (!draftScope) {
      return;
    }

    // Save receipts and changes in other chats also notify subscribers. Replaying
    // unchanged text can overwrite a send or keystroke React has yet to commit.
    let lastDraft: string | undefined;
    const restoreDraft = () => {
      const savedInput = readDraftText(draftScope);
      if (savedInput === lastDraft) return;
      lastDraft = savedInput;
      setInputState((previous) => {
        if (previous.scope === draftScope && previous.value === savedInput) {
          return previous;
        }
        inputValueRef.current = savedInput;
        return { scope: draftScope, value: savedInput };
      });
    };

    restoreDraft();
    return subscribeToChatDrafts(restoreDraft);
  }, [draftScope]);

  // Only persist text that was typed for the scope it is about to be written
  // to; see the inputState declaration for why the scope travels with the text.
  useEffect(() => {
    if (!draftScope || inputState.scope !== draftScope) {
      return;
    }
    writeDraftText(draftScope, inputState.value);
  }, [inputState, draftScope]);

  useEffect(() => {
    if (!textareaRef.current) {
      return;
    }
    if (lastAutosizedInputRef.current === input) {
      return;
    }
    // Re-run for restored drafts and programmatic input changes. User typing is
    // already resized in onInput, so this avoids doing the same forced layout twice.
    resizeTextarea(textareaRef.current);
  }, [input, resizeTextarea]);

  useEffect(() => {
    if (!textareaRef.current || input.trim()) {
      return;
    }
    textareaRef.current.style.height = 'auto';
    setIsTextareaExpanded(false);
  }, [input]);

  const handleInputChange = useCallback(
    (event: ChangeEvent<HTMLTextAreaElement>) => {
      const newValue = event.target.value;
      const cursorPos = event.target.selectionStart;

      setInput(newValue);
      inputValueRef.current = newValue;
      setCursorPosition(cursorPos);

      if (!newValue.trim()) {
        event.target.style.height = 'auto';
        setIsTextareaExpanded(false);
        resetCommandMenuState();
        return;
      }

      handleCommandInputChange(newValue, cursorPos);
    },
    [handleCommandInputChange, resetCommandMenuState, setCursorPosition, setInput],
  );

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>) => {
      // Track Cmd/Ctrl+Shift+V so the immediate paste event bypasses large-paste file conversion.
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === 'v') {
        forceRawPasteUntilRef.current = performance.now() + 300;
      }

      // Alt+Shift+S stashes the current draft into Prompt Stash.
      if (event.altKey && event.shiftKey && event.key.toLowerCase() === 's') {
        if (inputValueRef.current.trim()) {
          event.preventDefault();
          const stashed = stashPromptText({
            prompt: inputValueRef.current,
            projectId: selectedProjectRef.current?.projectId,
            projectName: selectedProjectRef.current?.displayName,
          });
          if (stashed.ok) {
            setInput('');
            inputValueRef.current = '';
            setIsTextareaExpanded(false);
            if (textareaRef.current) textareaRef.current.style.height = 'auto';
          }
        }
        return;
      }

      if (handleCommandMenuKeyDown(event)) {
        return;
      }

      if (handleFileMentionsKeyDown(event)) {
        return;
      }

      if (handleHistoryKeyDown(event)) {
        return;
      }

      if (event.key === 'Tab' && !showFileDropdown && !showCommandMenu) {
        event.preventDefault();
        cyclePermissionMode();
        return;
      }

      if (event.key === 'Enter') {
        if (event.nativeEvent.isComposing || isComposing()) {
          return;
        }

        if (shouldSubmitOnEnterKey(event, isTouchMobileOrTablet)) {
          event.preventDefault();
          handleSubmit(event);
        }
      }
    },
    [
      cyclePermissionMode,
      handleCommandMenuKeyDown,
      handleFileMentionsKeyDown,
      handleHistoryKeyDown,
      handleSubmit,
      forceRawPasteUntilRef,
      isComposing,
      isTouchMobileOrTablet,
      setInput,
      showCommandMenu,
      showFileDropdown,
    ],
  );

  const handleTextareaClick = useCallback(
    (event: MouseEvent<HTMLTextAreaElement>) => {
      setCursorPosition(event.currentTarget.selectionStart);
    },
    [setCursorPosition],
  );

  const handleTextareaInput = useCallback(
    (event: FormEvent<HTMLTextAreaElement>) => {
      const target = event.currentTarget;
      resizeTextarea(target);
      setCursorPosition(target.selectionStart);
      syncInputOverlayScroll(target);
    },
    [resizeTextarea, setCursorPosition, syncInputOverlayScroll],
  );

  const handleClearInput = useCallback(() => {
    setInput('');
    inputValueRef.current = '';
    resetCommandMenuState();
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
      textareaRef.current.focus();
    }
    setIsTextareaExpanded(false);
  }, [resetCommandMenuState, setInput]);

  const { handleAbortSession, handleGrantToolPermission, handlePermissionDecision } = useComposerSessionActions({
    selectedSession,
    currentSessionId,
    provider,
    canAbortSession,
    sendMessage,
    setPendingPermissionRequests,
  });
  const { handleRemoveReviewComment, handleUpdateReviewComment, handleClearReviewComments } =
    useReviewCommentActions(selectedProjectId);

  const [isInputFocused, setIsInputFocused] = useState(false);

  const handleInputFocusChange = useCallback(
    (focused: boolean) => {
      setIsInputFocused(focused);
    },
    [],
  );

  /** Loads an already-sent message back into the composer to be replaced. */
  const beginEditMessage = useCallback((message: ChatMessage) => {
    if (!message.transcriptAnchorId) return;
    setEditing({ scope: draftScopeRef.current, anchorId: message.transcriptAnchorId });
    setInput(message.content || '');
    inputValueRef.current = message.content || '';
    textareaRef.current?.focus();
  }, [setInput]);

  const cancelEditMessage = useCallback(() => {
    setEditing(null);
    setInput('');
    inputValueRef.current = '';
  }, [setInput]);

  const loadRecalledInput = useCallback((value: string) => {
    setEditing(null);
    setInput(value);
    inputValueRef.current = value;
    // Double rAF ensures focus lands on the composer even after a confirmation
    // dialog unmounts and runs its focus-restoration effect.
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        const textarea = textareaRef.current;
        if (!textarea) return;
        textarea.focus();
        const caretPosition = textarea.value.length;
        textarea.setSelectionRange(caretPosition, caretPosition);
      });
    });
  }, [setInput]);

  const replaceInputFromStash = useCallback((nextText: string) => {
    setInput(nextText);
    inputValueRef.current = nextText;
    textareaRef.current?.focus();
  }, [setInput]);

  return {
    input,
    setInput,
    reviewComments,
    handleRemoveReviewComment,
    handleUpdateReviewComment,
    handleClearReviewComments,
    pasteNotice,
    replaceInputFromStash,
    triggerIdleCompaction,
    editingAnchorId,
    beginEditMessage,
    cancelEditMessage,
    loadRecalledInput,
    textareaRef,
    inputHighlightRef,
    isTextareaExpanded,
    slashCommandsCount,
    filteredCommands,
    frequentCommands,
    commandQuery,
    showCommandMenu,
    selectedCommandIndex,
    resetCommandMenuState,
    handleCommandSelect,
    handleToggleCommandMenu,
    showFileDropdown,
    filteredFiles,
    selectedFileIndex,
    renderInputWithMentions,
    selectFile,
    attachedFiles,
    setAttachedFiles,
    attachmentUploads,
    isSubmittingUpload,
    removeAttachment,
    retryAttachmentUpload,
    retryFailedAttachments,
    fileErrors,
    getRootProps,
    getInputProps,
    isDragActive,
    openAttachmentPicker,
    handleSubmit,
    backgroundSendPrompt,
    resolveBackgroundSendPrompt,
    queuedDraft,
    editQueuedDraft,
    deleteQueuedDraft,
    handleVoiceTranscript,
    handleInputChange,
    handleKeyDown,
    handlePaste,
    handleTextareaClick,
    handleTextareaInput,
    syncInputOverlayScroll,
    handleClearInput,
    handleAbortSession,
    handlePermissionDecision,
    handleGrantToolPermission,
    handleInputFocusChange,
    isInputFocused,
    commandModalPayload,
    closeCommandModal,
    showCostModal,
  };
}
