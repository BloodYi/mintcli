import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  ChangeEvent,
  ClipboardEvent,
  Dispatch,
  FormEvent,
  KeyboardEvent,
  MouseEvent,
  SetStateAction,
  TouchEvent,
} from 'react';
import { useDropzone } from 'react-dropzone';
import { useTranslation } from 'react-i18next';

import { api, ApiRequestError } from '@/shared/api';
import { extractApiErrorMessage } from '@/shared/apiError';
import { MAX_FILE_UPLOAD_SIZE_BYTES, MAX_FILE_UPLOAD_SIZE_LABEL, PROVIDER_PERMISSION_PREFERENCE_KEYS } from '@/shared/constants';
import { readUserPreference } from '@/shared/userSettings';
import { shouldSubmitOnEnterKey, useIsTouchMobileOrTablet } from '@/shared/hooks/useDeviceSettings';
import type { BackgroundSendChoice, BackgroundSendPrompt, CommandModalPayload, CostCommandData, HelpCommandData, MarkSessionProcessing, ModelCommandData, QueuedDraft, SessionActivityMap, StatusCommandData,QueuedSendOptions,ChatAttachment,ChatMessage,PendingPermissionRequest,PermissionMode,SessionEstablishedContext,Project,ProjectSession,LLMProvider,SlashCommand } from '@/shared/types';
import { grantClaudeToolPermission } from '@/modules/chat/utils/chatPermissions';
import {
  appendQueuedMessage,
  clearQueuedMessage,
  draftGeneration,
  hydrateChatDrafts,
  readDraftText,
  readQueuedMessage,
  subscribeToChatDrafts,
  writeDraftText,
} from '@/shared/chatDrafts';
import { escapeRegExp } from '@/modules/chat/utils/chatFormatting';
import { describeBackgroundTask, ownBackgroundTasks } from '@/modules/chat/utils/backgroundTasks';
import { useFileMentions, type MentionableFile as HookMentionableFile } from '@/modules/chat/hooks/useFileMentions';
import { useInputHistory } from '@/modules/chat/hooks/useInputHistory';
import { useSlashCommands } from '@/modules/chat/hooks/useSlashCommands';
import { stashPromptText } from '@/modules/chat/utils/promptStashStore';
import {
  clearReviewComments,
  formatReviewCommentsForPrompt,
  removeReviewComment,
  updateReviewComment,
  useProjectReviewComments,
} from '@/shared/reviewComments';
import type { AttachmentUploadState } from '@/modules/chat/composer/ComposerAttachment';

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

type MentionableFile = HookMentionableFile;

type CommandExecutionResult = {
  type: 'builtin' | 'custom';
  action?: string;
  data?: any;
  content?: string;
  hasBashCommands?: boolean;
  hasFileIncludes?: boolean;
};





type SubmitOptions = {
  /**
   * Send the text as a chat message even when it starts with "/" (or is
   * "help"). Set only for the re-submit of a custom command's expanded body:
   * like the Claude Code CLI, that body is never read as a command again, so a
   * body that opens with its own or another command's name cannot loop or
   * run that command instead of being sent.
   */
  skipCommandInterception?: boolean;
};

const createFakeSubmitEvent = () => {
  return { preventDefault: () => undefined } as unknown as FormEvent<HTMLFormElement>;
};

const MAX_ATTACHMENT_COUNT = 10;
const MAX_ATTACHMENT_SIZE = MAX_FILE_UPLOAD_SIZE_BYTES;
/** Pasting >=32 KiB plain text turns into a .txt attachment (Cmd/Ctrl+Shift+V forces raw paste). */
const LARGE_PASTE_CHAR_THRESHOLD = 32 * 1024;

type AttachmentUploadRecord = {
  state: AttachmentUploadState;
  promise: Promise<ChatAttachment> | null;
  abortController: AbortController | null;
};

const isImageAttachment = (attachment: ChatAttachment) => {
  if (attachment.mimeType?.startsWith('image/')) return true;
  return /\.(gif|jpe?g|png|svg|webp)$/i.test(attachment.path || attachment.name || '');
};

const isAbortError = (error: unknown): boolean =>
  error instanceof Error && error.name === 'AbortError';


const restoreQueuedDraft = (sessionKey: string): QueuedDraft | null => {
  const saved = readQueuedMessage(sessionKey);
  return saved
    ? {
        content: saved.content,
        attachments: [],
        uploadedAttachments: saved.attachments ?? saved.images,
        options: saved.options,
      }
    : null;
};

// Whether the card already shows this stored queued message. Send options are
// not compared: the card does not show them.
const showsQueuedMessage = (card: QueuedDraft, stored: QueuedDraft): boolean => (
  card.content === stored.content
  && JSON.stringify(card.uploadedAttachments ?? []) === JSON.stringify(stored.uploadedAttachments ?? [])
);

// Whether a stored queued message is the card's message with more added after
// it (by this tab or another one), rather than a different message: only then
// do the card's browser files still belong to it. A card holds browser files
// only for attachments it uploaded, and every upload gets its own descriptor,
// so the stored message must start with the card's descriptors.
const extendsQueuedMessage = (card: QueuedDraft, stored: QueuedDraft): boolean => {
  const cardUploads = card.uploadedAttachments ?? [];
  const storedUploads = stored.uploadedAttachments ?? [];
  return JSON.stringify(storedUploads.slice(0, cardUploads.length)) === JSON.stringify(cardUploads);
};

const getNotificationSessionSummary = (
  selectedSession: ProjectSession | null,
  fallbackInput: string,
): string | null => {
  const sessionSummary = selectedSession?.summary || selectedSession?.name || selectedSession?.title;
  if (typeof sessionSummary === 'string' && sessionSummary.trim()) {
    const normalized = sessionSummary.replace(/\s+/g, ' ').trim();
    return normalized.length > 80 ? `${normalized.slice(0, 77)}...` : normalized;
  }

  const normalizedFallback = fallbackInput.replace(/\s+/g, ' ').trim();
  if (!normalizedFallback) {
    return null;
  }

  return normalizedFallback.length > 80 ? `${normalizedFallback.slice(0, 77)}...` : normalizedFallback;
};

/**
 * Enter that CONFIRMS an IME candidate must not also submit.
 *
 * `event.isComposing` alone is not enough: Safari fires `compositionend` BEFORE the confirming
 * Enter's `keydown`, so the flag is already `false` by the time the handler runs. Chrome and
 * Firefox fire it after, which is why the naive guard looks correct on those two and the bug
 * reads as Safari-only. A tight window after `compositionend` covers it — that sequence is
 * synchronous (microseconds), while a human pressing Enter a second time takes >= 100ms and
 * never lands inside it.
 */
const SAFARI_IME_RACE_WINDOW_MS = 30;

export function useChatComposerState({
  connectionId,
  selectedProject,
  selectedSession,
  currentSessionId,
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
   * transcript refreshes underneath the composer.
   */
  const [editingAnchorId, setEditingAnchorId] = useState<string | null>(null);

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
  const [attachedFiles, setAttachedFiles] = useState<File[]>([]);
  const [attachmentUploads, setAttachmentUploads] = useState<Map<File, AttachmentUploadState>>(() => new Map());
  const [isSubmittingUpload, setIsSubmittingUpload] = useState(false);
  const [fileErrors, setFileErrors] = useState<Map<string, string>>(new Map());
  const [pasteNotice, setPasteNotice] = useState<string | null>(null);
  const [isTextareaExpanded, setIsTextareaExpanded] = useState(false);
  const [commandModalPayload, setCommandModalPayload] = useState<CommandModalPayload | null>(null);
  const forceRawPasteUntilRef = useRef<number>(0);

  const reviewComments = useProjectReviewComments(selectedProject?.projectId);
  const reviewCommentsRef = useRef(reviewComments);
  reviewCommentsRef.current = reviewComments;

  const attachedFilesRef = useRef<File[]>(attachedFiles);
  attachedFilesRef.current = attachedFiles;
  const selectedProjectRef = useRef(selectedProject);
  selectedProjectRef.current = selectedProject;
  const uploadRecordsRef = useRef<Map<File, AttachmentUploadRecord>>(new Map());
  // Retains already-uploaded descriptors by File object reference so editing a
  // queued draft or recovering from a refused send does not re-upload them.
  const uploadedCacheRef = useRef<WeakMap<File, ChatAttachment>>(new WeakMap());
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      for (const record of uploadRecordsRef.current.values()) {
        record.abortController?.abort();
      }
      uploadRecordsRef.current.clear();
    };
  }, []);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const inputHighlightRef = useRef<HTMLDivElement>(null);
  const textareaLineHeightRef = useRef<number | null>(null);
  const lastAutosizedInputRef = useRef<string | null>(null);
  const handleSubmitRef = useRef<
    ((
      event: FormEvent<HTMLFormElement> | MouseEvent | TouchEvent | KeyboardEvent<HTMLTextAreaElement>,
      queuedSubmission?: QueuedDraft,
      submitOptions?: SubmitOptions,
    ) => Promise<void>) | null
  >(null);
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
  // Composition is tracked on `window` in the capture phase rather than on the textarea, so a
  // composition that starts in one field and ends after focus moves still closes cleanly.
  const isComposingRef = useRef(false);
  const lastCompositionEndAtRef = useRef(0);

  useEffect(() => {
    const onStart = () => {
      isComposingRef.current = true;
    };
    const onEnd = () => {
      isComposingRef.current = false;
      lastCompositionEndAtRef.current = performance.now();
    };
    // `blur` does not bubble, but a capture-phase listener on `window` still sees it on the way
    // down — otherwise a composition abandoned by clicking away would stay open forever.
    const onBlur = () => {
      isComposingRef.current = false;
    };
    window.addEventListener('compositionstart', onStart, true);
    window.addEventListener('compositionend', onEnd, true);
    window.addEventListener('blur', onBlur, true);
    return () => {
      window.removeEventListener('compositionstart', onStart, true);
      window.removeEventListener('compositionend', onEnd, true);
      window.removeEventListener('blur', onBlur, true);
    };
  }, []);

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

  const [queuedDraft, setQueuedDraft] = useState<QueuedDraft | null>(() => {
    if (typeof window === 'undefined' || !sessionKey) {
      return null;
    }
    return restoreQueuedDraft(sessionKey);
  });
  // Which session the in-memory `queuedDraft` belongs to, so editing or
  // deleting the card clears that session's queued message. On a session
  // switch there is one commit where `sessionKey` already points at the new
  // session while `queuedDraft` still holds the old session's draft.
  const queuedDraftSessionRef = useRef<string | null>(sessionKey);

  const handleBuiltInCommand = useCallback(
    (result: CommandExecutionResult) => {
      const { action, data } = result;
      switch (action) {
        case 'help':
          setCommandModalPayload({
            kind: 'help',
            data: (data || {}) as HelpCommandData,
          });
          break;

        case 'models':
          setCommandModalPayload({
            kind: 'models',
            data: (data || {}) as ModelCommandData,
          });
          break;

        case 'cost': {
          setCommandModalPayload({
            kind: 'cost',
            data: (data || {}) as CostCommandData,
          });
          break;
        }

        case 'status': {
          setCommandModalPayload({
            kind: 'status',
            data: (data || {}) as StatusCommandData,
          });
          break;
        }

        case 'memory':
          if (data.error) {
            addMessage({
              type: 'assistant',
              content: `Warning: ${data.message}`,
              timestamp: Date.now(),
            });
          } else {
            addMessage({
              type: 'assistant',
              content: `${data.message}\n\nPath: \`${data.path}\``,
              timestamp: Date.now(),
            });
            if (data.exists && onFileOpen) {
              onFileOpen(data.path);
            }
          }
          break;

        case 'config':
          onShowSettings?.();
          break;

        default:
          console.warn('Unknown built-in command action:', action);
      }
    },
    [onFileOpen, onShowSettings, addMessage],
  );

  const closeCommandModal = useCallback(() => {
    setCommandModalPayload(null);
  }, []);

  const handleCustomCommand = useCallback(async (result: CommandExecutionResult) => {
    const { content, hasBashCommands } = result;

    if (hasBashCommands) {
      const confirmed = window.confirm(
        'This command contains bash commands that will be executed. Do you want to proceed?',
      );
      if (!confirmed) {
        addMessage({
          type: 'assistant',
          content: 'Command execution cancelled',
          timestamp: Date.now(),
        });
        return;
      }
    }

    const commandContent = content || '';
    setInput(commandContent);
    inputValueRef.current = commandContent;

    // Defer submit to next tick so the command text is reflected in UI before dispatching.
    // The expanded body is the message itself: it skips slash-command interception.
    setTimeout(() => {
      if (handleSubmitRef.current) {
        handleSubmitRef.current(createFakeSubmitEvent(), undefined, { skipCommandInterception: true });
      }
    }, 0);
  }, [addMessage]);

  const executeCommand = useCallback(
    async (command: SlashCommand, rawInput?: string, options?: { preserveInput?: boolean }) => {
      if (!command || !selectedProject) {
        return;
      }

      try {
        const effectiveInput = rawInput ?? input;
        // Everything typed after the command name is its argument text, line
        // breaks included (`[\s\S]`, unlike `.`), trimmed as the Claude Code CLI
        // does. `$ARGUMENTS` gets it verbatim; `$1`, `$2`, … get its tokens.
        // The name must open the input and end at whitespace or the end: a pick
        // from the slash menu passes the whole composer, where the name may
        // appear later or inside a longer word ("see /echo2 …" has no arguments).
        const commandMatch = effectiveInput
          .trimStart()
          .match(new RegExp(`^${escapeRegExp(command.name)}(?=\\s|$)([\\s\\S]*)`));
        const rawArgs = commandMatch ? commandMatch[1].trim() : '';
        const args = rawArgs ? rawArgs.split(/\s+/) : [];

        // The `/api/commands/execute` context sends `projectId` now instead of
        // a folder-derived project name; the path is still included verbatim.
        const context = {
          projectPath: selectedProject.fullPath || selectedProject.path,
          projectId: selectedProject.projectId,
          sessionId: currentSessionId || selectedSession?.id || null,
          provider,
      model: currentProviderModel,
          tokenUsage: tokenBudget,
        };

        const response = await api.commands.execute({
          commandName: command.name,
          commandPath: command.path,
          args,
          rawArgs,
          context,
        });

        if (!response.ok) {
          let errorMessage = `Failed to execute command (${response.status})`;
          try {
            const errorData = await response.json();
            errorMessage = errorData?.message || errorData?.error || errorMessage;
          } catch {
            // Ignore JSON parse failures and use fallback message.
          }
          throw new Error(errorMessage);
        }

        const result = (await response.json()) as CommandExecutionResult;
        if (result.type === 'builtin') {
          handleBuiltInCommand(result);
          if (!options?.preserveInput) {
            setInput('');
            inputValueRef.current = '';
          }
        } else if (result.type === 'custom') {
          await handleCustomCommand(result);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        console.error('Error executing command:', error);
        addMessage({
          type: 'assistant',
          content: `Error executing command: ${message}`,
          timestamp: Date.now(),
        });
      }
    },
    [
      currentProviderModel,
      currentSessionId,
      handleBuiltInCommand,
      handleCustomCommand,
      input,
      provider,
      selectedProject,
      selectedSession?.id,
      addMessage,
      tokenBudget,
    ],
  );

  const showCostModal = useCallback(() => {
    executeCommand(
      {
        name: '/cost',
        description: 'Display token usage information',
        namespace: 'builtin',
        metadata: { type: 'builtin' },
      } as SlashCommand,
      '/cost',
      { preserveInput: true },
    );
  }, [executeCommand]);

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

  const setUploadStateForFile = useCallback((file: File, nextState: AttachmentUploadState | null) => {
    if (!isMountedRef.current) {
      return;
    }
    setAttachmentUploads((previous) => {
      if (nextState === null) {
        if (!previous.has(file)) {
          return previous;
        }
        const next = new Map(previous);
        next.delete(file);
        return next;
      }
      const current = previous.get(file);
      if (
        current
        && current.status === nextState.status
        && current.progress === nextState.progress
        && current.error === nextState.error
        && current.attachment === nextState.attachment
      ) {
        return previous;
      }
      const next = new Map(previous);
      next.set(file, nextState);
      return next;
    });
  }, []);

  const seedUploadedAttachmentStates = useCallback((files: File[], descriptors?: unknown[]) => {
    files.forEach((file, index) => {
      const cached = uploadedCacheRef.current.get(file);
      const matchedDescriptor = cached ?? (
        descriptors && descriptors.length === files.length
          ? (descriptors[index] as ChatAttachment | undefined)
          : undefined
      );
      if (!matchedDescriptor) {
        return;
      }
      uploadedCacheRef.current.set(file, matchedDescriptor);
      const readyState: AttachmentUploadState = {
        status: 'uploaded',
        progress: 100,
        loaded: file.size,
        total: file.size,
        attachment: matchedDescriptor,
      };
      uploadRecordsRef.current.set(file, {
        state: readyState,
        promise: Promise.resolve(matchedDescriptor),
        abortController: null,
      });
      setUploadStateForFile(file, readyState);
    });
  }, [setUploadStateForFile]);

  const clearAttachedFiles = useCallback((options?: { abortInFlight?: boolean }) => {
    if (options?.abortInFlight) {
      for (const record of uploadRecordsRef.current.values()) {
        record.abortController?.abort();
      }
    }
    uploadRecordsRef.current.clear();
    attachedFilesRef.current = [];
    setAttachedFiles([]);
    setAttachmentUploads(new Map());
    setFileErrors(new Map());
  }, []);

  const startFileUpload = useCallback((file: File): Promise<ChatAttachment> => {
    const existing = uploadRecordsRef.current.get(file);
    if (existing?.state.status === 'uploaded' && existing.state.attachment) {
      return Promise.resolve(existing.state.attachment);
    }
    if (existing?.state.status === 'uploading' && existing.promise) {
      return existing.promise;
    }

    const cached = uploadedCacheRef.current.get(file);
    if (cached) {
      const readyState: AttachmentUploadState = {
        status: 'uploaded',
        progress: 100,
        loaded: file.size,
        total: file.size,
        attachment: cached,
      };
      uploadRecordsRef.current.set(file, {
        state: readyState,
        promise: Promise.resolve(cached),
        abortController: null,
      });
      setUploadStateForFile(file, readyState);
      return Promise.resolve(cached);
    }

    const abortController = new AbortController();
    const initialState: AttachmentUploadState = {
      status: 'uploading',
      progress: 0,
      loaded: 0,
      total: file.size,
    };
    const record: AttachmentUploadRecord = {
      state: initialState,
      promise: null,
      abortController,
    };
    uploadRecordsRef.current.set(file, record);
    setUploadStateForFile(file, initialState);

    const promise = (async () => {
      const formData = new FormData();
      formData.append('files', file);

      const response = await api.assets.uploadFilesWithProgress(formData, {
        signal: abortController.signal,
        onProgress: ({ loaded, total, percent }) => {
          if (uploadRecordsRef.current.get(file) !== record) {
            return;
          }
          const nextProgress = Math.min(99, Math.max(0, percent));
          const nextTotal = total || file.size;
          if (nextProgress === record.state.progress && loaded === record.state.loaded) {
            return;
          }
          const nextState: AttachmentUploadState = {
            status: 'uploading',
            progress: nextProgress,
            loaded,
            total: nextTotal,
          };
          record.state = nextState;
          setUploadStateForFile(file, nextState);
        },
      });

      if (!response.ok) {
        const body = await response.json().catch(() => null);
        throw new Error(extractApiErrorMessage(body, 'Failed to upload files'));
      }

      const result = await response.json();
      if (!Array.isArray(result.attachments) || result.attachments.length !== 1) {
        throw new Error('File upload returned an incomplete result');
      }

      const uploaded = result.attachments[0] as ChatAttachment;
      uploadedCacheRef.current.set(file, uploaded);

      if (uploadRecordsRef.current.get(file) === record) {
        const doneState: AttachmentUploadState = {
          status: 'uploaded',
          progress: 100,
          loaded: file.size,
          total: file.size,
          attachment: uploaded,
        };
        record.state = doneState;
        record.abortController = null;
        setUploadStateForFile(file, doneState);
      }

      return uploaded;
    })().catch((error: unknown) => {
      if (uploadRecordsRef.current.get(file) === record) {
        record.abortController = null;
        record.promise = null;
        if (isAbortError(error)) {
          uploadRecordsRef.current.delete(file);
          setUploadStateForFile(file, null);
        } else {
          const message = error instanceof Error ? error.message : 'Failed to upload files';
          const failedState: AttachmentUploadState = {
            status: 'error',
            progress: record.state.progress,
            loaded: record.state.loaded,
            total: record.state.total,
            error: message,
          };
          record.state = failedState;
          setUploadStateForFile(file, failedState);
        }
      }
      throw error;
    });

    record.promise = promise;
    return promise;
  }, [setUploadStateForFile]);

  const ensureAttachmentsUploaded = useCallback(async (files: File[]): Promise<ChatAttachment[]> => {
    if (files.length === 0) {
      return [];
    }

    const readyDescriptors: ChatAttachment[] = [];
    let allReady = true;
    for (const file of files) {
      const record = uploadRecordsRef.current.get(file);
      const readyAttachment = record?.state.status === 'uploaded'
        ? record.state.attachment
        : uploadedCacheRef.current.get(file);
      if (readyAttachment) {
        readyDescriptors.push(readyAttachment);
      } else {
        allReady = false;
        break;
      }
    }
    if (allReady) {
      return readyDescriptors;
    }

    if (isMountedRef.current) {
      setIsSubmittingUpload(true);
    }
    try {
      return await Promise.all(files.map((file) => startFileUpload(file)));
    } finally {
      if (isMountedRef.current) {
        setIsSubmittingUpload(false);
      }
    }
  }, [startFileUpload]);

  const removeAttachment = useCallback((index: number) => {
    const targetFile = attachedFilesRef.current[index];
    const nextFiles = attachedFilesRef.current.filter((_, currentIndex) => currentIndex !== index);
    attachedFilesRef.current = nextFiles;
    setAttachedFiles(nextFiles);

    if (!targetFile) {
      return;
    }

    if (!nextFiles.includes(targetFile)) {
      const record = uploadRecordsRef.current.get(targetFile);
      record?.abortController?.abort();
      uploadRecordsRef.current.delete(targetFile);
      setUploadStateForFile(targetFile, null);
      setFileErrors((previous) => {
        if (!previous.has(targetFile.name)) {
          return previous;
        }
        const next = new Map(previous);
        next.delete(targetFile.name);
        return next;
      });
    }
  }, [setUploadStateForFile]);

  const retryAttachmentUpload = useCallback((index: number) => {
    const file = attachedFilesRef.current[index];
    if (!file) {
      return;
    }
    const existing = uploadRecordsRef.current.get(file);
    if (existing?.state.status === 'uploading' || existing?.state.status === 'uploaded') {
      return;
    }
    void startFileUpload(file).catch(() => {});
  }, [startFileUpload]);

  const retryFailedAttachments = useCallback(() => {
    attachedFilesRef.current.forEach((file) => {
      const existing = uploadRecordsRef.current.get(file);
      if (!existing || existing.state.status === 'error') {
        void startFileUpload(file).catch(() => {});
      }
    });
  }, [startFileUpload]);

  const handleAttachmentFiles = useCallback((files: File[]) => {
    const validFiles = files.filter((file) => {
      try {
        if (!file || typeof file !== 'object') {
          console.warn('Invalid file object:', file);
          return false;
        }

        if (file.size > MAX_ATTACHMENT_SIZE) {
          const fileName = file.name || 'Unknown file';
          setFileErrors((previous) => {
            const next = new Map(previous);
            next.set(fileName, `File too large (max ${MAX_FILE_UPLOAD_SIZE_LABEL})`);
            return next;
          });
          return false;
        }

        return true;
      } catch (error) {
        console.error('Error validating file:', error, file);
        return false;
      }
    });

    if (validFiles.length > 0) {
      setFileErrors((previous) => {
        const next = new Map(previous);
        validFiles.forEach((file) => next.delete(file.name));
        return next;
      });

      const currentFiles = attachedFilesRef.current;
      const remainingSlots = Math.max(0, MAX_ATTACHMENT_COUNT - currentFiles.length);
      const acceptedFiles = validFiles.slice(0, remainingSlots);

      if (acceptedFiles.length > 0) {
        attachedFilesRef.current = [...currentFiles, ...acceptedFiles];
        setAttachedFiles((previous) => [...previous, ...acceptedFiles].slice(0, MAX_ATTACHMENT_COUNT));

        if (selectedProjectRef.current) {
          acceptedFiles.forEach((file) => {
            void startFileUpload(file).catch(() => {});
          });
        }
      }
    }
  }, [startFileUpload]);

  const handlePaste = useCallback(
    (event: ClipboardEvent<HTMLTextAreaElement>) => {
      const items = Array.from(event.clipboardData.items);
      const pastedFiles: File[] = [];

      items.forEach((item) => {
        if (item.kind !== 'file') {
          return;
        }
        const file = item.getAsFile();
        if (file) {
          pastedFiles.push(file);
        }
      });

      if (pastedFiles.length > 0) {
        handleAttachmentFiles(pastedFiles);
        return;
      }

      if (items.length === 0 && event.clipboardData.files.length > 0) {
        const files = Array.from(event.clipboardData.files);
        if (files.length > 0) {
          handleAttachmentFiles(files);
          return;
        }
      }

      // Large plain-text paste (>=32 KiB) automatically converts into a .txt attachment
      // so huge logs/JSON don't freeze the textarea. Cmd/Ctrl+Shift+V bypasses this.
      const pastedText = event.clipboardData.getData('text/plain');
      const allowRaw = performance.now() <= forceRawPasteUntilRef.current;
      if (
        !allowRaw
        && pastedText
        && pastedText.length >= LARGE_PASTE_CHAR_THRESHOLD
        && selectedProjectRef.current
      ) {
        event.preventDefault();
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const txtFile = new File([pastedText], `pasted-text-${stamp}.txt`, { type: 'text/plain' });
        handleAttachmentFiles([txtFile]);
        const sizeKb = Math.max(1, Math.round(pastedText.length / 1024));
        setPasteNotice(`已将大段粘贴文本（${sizeKb} KB）转为 .txt 附件（Cmd/Ctrl+Shift+V 可强制原样粘贴）`);
        window.setTimeout(() => setPasteNotice(null), 5000);
      }
    },
    [handleAttachmentFiles],
  );

  const { getRootProps, getInputProps, isDragActive, open } = useDropzone({
    maxSize: MAX_ATTACHMENT_SIZE,
    maxFiles: MAX_ATTACHMENT_COUNT,
    onDrop: handleAttachmentFiles,
    onDropRejected: (rejections) => {
      setFileErrors(new Map(rejections.map(({ file, errors }) => [
        file.name,
        errors.some((error) => error.code === 'file-too-large')
          ? `File too large (max ${MAX_FILE_UPLOAD_SIZE_LABEL})`
          : `You can attach up to ${MAX_ATTACHMENT_COUNT} files at once.`,
      ])));
    },
    noClick: true,
    noKeyboard: true,
  });

  // Snapshot of everything `chat.send` needs beyond the text itself. Built at
  // send time for immediate sends and at queue time for queued ones, so a
  // queued message keeps the provider settings it was composed under even if
  // it is later dispatched outside this composer (app-level auto-send).
  const buildSendOptions = useCallback((currentInput: string): QueuedSendOptions => {
    const getToolsSettings = () => readUserPreference(
      PROVIDER_PERMISSION_PREFERENCE_KEYS[provider],
      {
        allowedTools: [],
        disallowedTools: [],
        skipPermissions: false,
      },
    );

    const toolsSettings = getToolsSettings();

    return {
      connectionId,
      model: currentProviderModel,
      effort: currentProviderEffort,
      ...(provider === 'codex' && fastMode !== undefined ? { fastMode } : {}),
      ...(provider === 'antigravity' && agyUseClaude ? { useClaudeAgy: true } : {}),
      ...(provider === 'antigravity' && agyArmor ? { useArmor: true } : {}),
      ...(provider === 'antigravity' && agyTransam ? { useTransam: true } : {}),
      ...(provider === 'antigravity' && agyFast ? { useAgyFast: true } : {}),
      permissionMode: resolvePermissionModeForProvider(provider, permissionMode),
      toolsSettings,
      skipPermissions: toolsSettings?.skipPermissions || false,
      sessionSummary: getNotificationSessionSummary(selectedSession, currentInput),
    };
  }, [
    agyArmor,
    agyFast,
    agyTransam,
    agyUseClaude,
    connectionId,
    fastMode,
    currentProviderEffort,
    currentProviderModel,
    permissionMode,
    provider,
    resolvePermissionModeForProvider,
    selectedSession,
  ]);

  // Read at send time through a ref: the map changes on every poll, and a
  // submit handler rebuilt that often would re-render the whole composer.
  const processingSessionsRef = useRef(processingSessions);
  useEffect(() => {
    processingSessionsRef.current = processingSessions;
  }, [processingSessions]);

  // Sending over background work asks first. The dialog is rendered by the
  // composer; the submit awaits the user's choice through this resolver.
  const [backgroundSendPrompt, setBackgroundSendPrompt] = useState<BackgroundSendPrompt | null>(null);
  const backgroundSendResolverRef = useRef<((choice: BackgroundSendChoice) => void) | null>(null);

  const askBeforeSendingOverBackgroundWork = useCallback(
    (work: string[]) => new Promise<BackgroundSendChoice>((resolve) => {
      // Only one prompt at a time: a stale one is answered "cancel".
      backgroundSendResolverRef.current?.('cancel');
      backgroundSendResolverRef.current = resolve;
      setBackgroundSendPrompt({ work });
    }),
    [],
  );

  const resolveBackgroundSendPrompt = useCallback((choice: BackgroundSendChoice) => {
    const resolve = backgroundSendResolverRef.current;
    backgroundSendResolverRef.current = null;
    setBackgroundSendPrompt(null);
    resolve?.(choice);
  }, []);

  // An unmounted composer cannot answer; let the pending submit finish.
  useEffect(() => () => {
    backgroundSendResolverRef.current?.('cancel');
    backgroundSendResolverRef.current = null;
  }, []);

  // Persist a message to send "when this finishes" and show it as the queued
  // card. Used while a turn is in flight and when the user chooses to queue
  // behind background work. Attachments must already be uploaded.
  //
  // A session has one queued turn. A message queued while another is still
  // waiting is added after it rather than replacing it, so a burst of
  // follow-ups all reach the provider, in order, as that turn. The server
  // does the append against what it has stored, and the card shows what it
  // returns: exactly what will be sent.
  //
  // The composer empties when the message is taken, as it does for a direct
  // send, not when the server answers: what the user types during that round
  // trip is the next follow-up and must not be erased with this one. If the
  // server refuses the message, it goes back into the composer, in front of
  // anything typed since, and the composer says so, rather than showing a card
  // nothing will send.
  // An old composer may finish uploading after its account has signed out.
  const composerGeneration = useRef(draftGeneration());
  const queueMessage = useCallback(
    async (durableDraft: QueuedDraft, queuedSessionKey: string | null) => {
      if (composerGeneration.current !== draftGeneration()) return;
      const queuedFromOpenComposer = !queuedSessionKey || sessionKeyRef.current === queuedSessionKey;
      if (queuedFromOpenComposer) {
        setInput('');
        inputValueRef.current = '';
        clearAttachedFiles();
        resetCommandMenuState();
        setIsTextareaExpanded(false);
        if (textareaRef.current) {
          textareaRef.current.style.height = 'auto';
        }
        if (draftScopeRef.current) {
          writeDraftText(draftScopeRef.current, '');
        }
      } else if (queuedSessionKey && readDraftText(queuedSessionKey) === durableDraft.content) {
        // The user changed sessions during the upload. The composer they left
        // still holds the text as its draft: clear it, or going back and
        // pressing Enter would queue the same message a second time.
        writeDraftText(queuedSessionKey, '');
      }

      let queuedCard = durableDraft;
      let appendedToEarlierMessage = false;
      if (queuedSessionKey) {
        try {
          const { queuedMessage, appended } = await appendQueuedMessage(queuedSessionKey, {
            content: durableDraft.content,
            options: durableDraft.options,
            attachments: durableDraft.uploadedAttachments,
          });
          if (composerGeneration.current !== draftGeneration()) return;
          appendedToEarlierMessage = appended;
          queuedCard = {
            content: queuedMessage.content,
            attachments: durableDraft.attachments,
            uploadedAttachments: queuedMessage.attachments,
            options: queuedMessage.options,
          };
        } catch (error) {
          if (composerGeneration.current !== draftGeneration()) return;
          const message = error instanceof Error ? error.message : 'Unknown error';
          console.error('Failed to queue message:', error);
          addMessage({
            type: 'error',
            // A slash command is refused by design, and the reason is said in
            // the user's language; any other failure shows the server's text.
            content: error instanceof ApiRequestError && error.code === 'QUEUED_MESSAGE_NOT_COMBINABLE'
              ? t('input.queue.notCombinable')
              : `Failed to queue message: ${message}`,
            timestamp: new Date(),
          });
          const withTypedSince = (typedSince: string) => (
            [durableDraft.content, typedSince].filter((part) => part.trim()).join('\n\n')
          );
          if (sessionKeyRef.current === queuedSessionKey) {
            const restored = withTypedSince(inputValueRef.current);
            setInput(restored);
            inputValueRef.current = restored;
            if (queuedFromOpenComposer) {
              setAttachedFiles((current) => [...durableDraft.attachments, ...current]);
              seedUploadedAttachmentStates(durableDraft.attachments, durableDraft.uploadedAttachments);
            }
            if (draftScopeRef.current) {
              writeDraftText(draftScopeRef.current, restored);
            }
          } else {
            // Browser files cannot follow it into a composer that is not open.
            writeDraftText(queuedSessionKey, withTypedSince(readDraftText(queuedSessionKey)));
          }
          return;
        }
      }

      // Recorded under the session the message was queued FOR, and before
      // the session-switch return below — the queued text must be
      // recallable even when it dispatches without this composer.
      recordSentMessage(durableDraft.content, queuedSessionKey);

      // The server owns dispatch after persistence. If the user changed
      // sessions meanwhile, the durable record is already enough; do not
      // attach its UI card to the newly opened composer.
      if (queuedSessionKey && sessionKeyRef.current !== queuedSessionKey) {
        return;
      }

      queuedDraftSessionRef.current = queuedSessionKey;
      // The browser files of the messages queued before this one stay with
      // the card, so editing it brings all of them back into the composer;
      // not when the earlier one was already sent and this one queued alone.
      setQueuedDraft((previous) => ({
        ...queuedCard,
        attachments: appendedToEarlierMessage && previous && extendsQueuedMessage(previous, queuedCard)
          ? [...previous.attachments, ...queuedCard.attachments]
          : queuedCard.attachments,
      }));
    },
    [addMessage, clearAttachedFiles, recordSentMessage, resetCommandMenuState, seedUploadedAttachmentStates, setInput, t],
  );

  const submitMessage = useCallback(
    async (
      event: FormEvent<HTMLFormElement> | MouseEvent | TouchEvent | KeyboardEvent<HTMLTextAreaElement>,
      queuedSubmission?: QueuedDraft,
      submitOptions?: SubmitOptions,
    ) => {
      event.preventDefault();
      const submittedScope = draftScopeRef.current;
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
      if (backgroundActivity?.background && !isLoading) {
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
          await queueMessage({
            content: currentInput,
            attachments: currentAttachments,
            uploadedAttachments,
            options: buildSendOptions(currentInput),
          }, targetSessionId);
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
      // One message shape for every provider. The backend resolves the
      // provider, project path, and provider-native resume id from the
      // session row; `options` only carries composer-level preferences.
      const accepted: unknown = sendMessage({
        // Replacing an already-sent message is its own frame: it changes the
        // shape of the conversation, so it gets validated separately and can
        // report why it was refused.
        type: editingAnchorId ? 'chat.edit-send' : 'chat.send',
        sessionId: targetSessionId,
        ...(editingAnchorId ? { anchorId: editingAnchorId } : {}),
        content: messageContent,
        options: {
          ...(queuedSubmission?.options ?? buildSendOptions(messageContent)),
          attachments: uploadedAttachments,
          ...(clientMessageId ? { clientMessageId } : {}),
        },
      });
      if (accepted === false) return;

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
      if (stillOpen) {
        if (createdSessionName !== undefined) {
          onSessionEstablished?.(targetSessionId, {
            provider,
            project: selectedProject,
            summary: createdSessionName,
          });
        }
        setEditingAnchorId(null);
        if (attachedFilesRef.current === currentAttachments) clearAttachedFiles();
        addMessage(userMessage);
        setIsUserScrolledUp(false);
        setTimeout(() => scrollToBottom(), 100);
      }
      // Mark this request as processing in the per-session activity map (the
      // single source of truth the indicator derives from). When a turn is
      // already in flight, keep its live status text intact while continuing.
      onSessionProcessing?.(
        targetSessionId,
        isLoading ? undefined : { statusText: null, canInterrupt: true },
      );

      // Recorded under the (possibly just-allocated) session id, so the first
      // message of a new chat lands in the history of the session the user is
      // navigated to. Queued drafts were recorded when they were queued; the
      // consecutive-duplicate check keeps this second call a no-op.
      recordSentMessage(currentInput || messageContent, targetSessionId);
      if (activeReviewComments.length > 0 && selectedProject?.projectId) {
        clearReviewComments(selectedProject.projectId);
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
      isLoading,
      onSessionProcessing,
      onSessionEstablished,
      onOpenSideChat,
      provider,
      queueMessage,
      recordSentMessage,
      resetCommandMenuState,
      scrollToBottom,
      selectedProject,
      sendMessage,
      sessionKey,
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

  useEffect(() => {
    handleSubmitRef.current = handleSubmit;
  }, [handleSubmit]);

  // The VPS dispatcher owns sending. While the card is visible, periodically
  // reconcile it with the server, so the UI notices when the server claims it
  // or another tab adds to it.
  useEffect(() => {
    if (!sessionKey || !queuedDraft) {
      return;
    }
    let cancelled = false;
    const reconcile = async () => {
      await hydrateChatDrafts();
      if (!cancelled && !readQueuedMessage(sessionKey)) {
        queuedDraftSessionRef.current = sessionKey;
        setQueuedDraft(null);
      }
      // Another tab may have added to the queued message; the card shows what
      // will be sent, so it follows the server's copy.
      const stored = cancelled ? null : restoreQueuedDraft(sessionKey);
      if (stored) {
        setQueuedDraft((card) => {
          if (!card || showsQueuedMessage(card, stored)) {
            return card;
          }
          // This tab's browser files stay with its part of the message, so
          // editing the card still brings them back into the composer.
          return extendsQueuedMessage(card, stored) ? { ...stored, attachments: card.attachments } : stored;
        });
      }
    };
    const timer = setInterval(() => { if (!document.hidden) void reconcile(); }, 5_000);
    // A hidden tab's timers are throttled (to about once a minute after a few
    // minutes), so its card can be far behind; catch up as soon as it is shown.
    const reconcileWhenShown = () => {
      if (document.visibilityState === 'visible') {
        void reconcile();
      }
    };
    document.addEventListener('visibilitychange', reconcileWhenShown);
    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', reconcileWhenShown);
    };
  }, [queuedDraft, sessionKey]);

  // Editing or deleting the card takes the message off the server's queue at
  // once, before the dispatcher's next poll can send it.
  const editQueuedDraft = useCallback(() => {
    if (!queuedDraft) {
      return;
    }
    if (queuedDraftSessionRef.current) {
      clearQueuedMessage(queuedDraftSessionRef.current);
    }
    setQueuedDraft(null);
    setInput(queuedDraft.content);
    inputValueRef.current = queuedDraft.content;
    attachedFilesRef.current = queuedDraft.attachments;
    setAttachedFiles(queuedDraft.attachments);
    seedUploadedAttachmentStates(queuedDraft.attachments, queuedDraft.uploadedAttachments);
    textareaRef.current?.focus();
  }, [queuedDraft, seedUploadedAttachmentStates]);

  const deleteQueuedDraft = useCallback(() => {
    if (queuedDraftSessionRef.current) {
      clearQueuedMessage(queuedDraftSessionRef.current);
    }
    setQueuedDraft(null);
  }, []);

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

  // The card is never written back to storage: the server owns the queued
  // message, and this page's copy of it may already be out of date (sent, or
  // added to from another tab). Queueing appends on the server; editing and
  // deleting clear it there.

  // Switching sessions swaps in that session's queued draft. Browser File
  // objects are local to the mounted composer, while their already-uploaded
  // descriptors restore from storage and remain sendable.
  useEffect(() => {
    queuedDraftSessionRef.current = sessionKey;
    if (!sessionKey) {
      setQueuedDraft(null);
      return;
    }
    setQueuedDraft(restoreQueuedDraft(sessionKey));
  }, [sessionKey]);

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
    [handleCommandInputChange, resetCommandMenuState, setCursorPosition],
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
        const endedJustNow =
          performance.now() - lastCompositionEndAtRef.current < SAFARI_IME_RACE_WINDOW_MS;
        if (event.nativeEvent.isComposing || isComposingRef.current || endedJustNow) {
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
  }, [resetCommandMenuState]);

  const handleAbortSession = useCallback(() => {
    if (!canAbortSession) {
      return;
    }

    const targetSessionId = selectedSession?.id || currentSessionId || null;
    if (!targetSessionId) {
      console.warn('Abort requested but no session ID is available.');
      return;
    }

    // The backend resolves the provider from the session row, so no provider
    // field is needed here.
    sendMessage({
      type: 'chat.abort',
      sessionId: targetSessionId,
    });
  }, [canAbortSession, currentSessionId, selectedSession?.id, sendMessage]);

  const handleGrantToolPermission = useCallback(
    (suggestion: { entry: string; toolName: string }) => {
      if (!suggestion || provider !== 'claude') {
        return { success: false };
      }
      return grantClaudeToolPermission(suggestion.entry);
    },
    [provider],
  );

  const handlePermissionDecision = useCallback(
    (
      requestIds: string | string[],
      decision: { allow?: boolean; message?: string; rememberEntry?: string | null; updatedInput?: unknown },
    ) => {
      const ids = Array.isArray(requestIds) ? requestIds : [requestIds];
      const validIds = ids.filter(Boolean);
      if (validIds.length === 0) {
        return;
      }

      validIds.forEach((requestId) => {
        sendMessage({
          type: 'chat.permission-response',
          requestId,
          allow: Boolean(decision?.allow),
          updatedInput: decision?.updatedInput,
          message: decision?.message,
          rememberEntry: decision?.rememberEntry,
        });
      });

      setPendingPermissionRequests((previous) =>
        previous.filter((request) => !validIds.includes(request.requestId)),
      );
    },
    [sendMessage, setPendingPermissionRequests],
  );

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
    setEditingAnchorId(message.transcriptAnchorId);
    setInput(message.content || '');
    inputValueRef.current = message.content || '';
    textareaRef.current?.focus();
  }, [setInput]);

  const cancelEditMessage = useCallback(() => {
    setEditingAnchorId(null);
    setInput('');
    inputValueRef.current = '';
  }, [setInput]);

  const loadRecalledInput = useCallback((value: string) => {
    setEditingAnchorId(null);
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

  const triggerIdleCompaction = useCallback(() => {
    setInput('/compact');
    inputValueRef.current = '/compact';
    window.setTimeout(() => {
      void handleSubmitRef.current?.(createFakeSubmitEvent(), undefined, { skipCommandInterception: true });
    }, 0);
  }, [setInput]);

  const handleRemoveReviewComment = useCallback(
    (id: string) => {
      if (selectedProject?.projectId) removeReviewComment(selectedProject.projectId, id);
    },
    [selectedProject?.projectId],
  );

  const handleUpdateReviewComment = useCallback(
    (id: string, text: string) => {
      if (selectedProject?.projectId) updateReviewComment(selectedProject.projectId, id, text);
    },
    [selectedProject?.projectId],
  );

  const handleClearReviewComments = useCallback(() => {
    if (selectedProject?.projectId) clearReviewComments(selectedProject.projectId);
  }, [selectedProject?.projectId]);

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
    filteredFiles: filteredFiles as MentionableFile[],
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
    openAttachmentPicker: open,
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
