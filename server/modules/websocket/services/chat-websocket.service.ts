import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import type { WebSocket } from 'ws';

import { assertAccountOverageAllowed } from '@/modules/agent-connections/index.js';
import { notifyWorkspaceReminder } from '@/modules/notifications/index.js';
import { getConnection, sessionsDb } from '@/modules/database/index.js';
import { providerModelsService, sessionsService } from '@/modules/providers/index.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { recordTurnSettings } from '@/modules/websocket/services/turn-settings.service.js';
import { connectedClients, WS_OPEN_STATE } from '@/modules/websocket/services/websocket-state.service.js';
import {
  getGlobalImageAssetsDir,
  isImageAttachmentDescriptor,
  normalizeAttachmentDescriptors,
  type ChatAttachmentDescriptor,
} from '@/shared/image-attachments.js';
import type {
  AnyRecord,
  AuthenticatedWebSocketRequest,
  LLMProvider,
  ProviderPermissionDecision,
  ProviderRuntimeWriter,
  RealtimeClientConnection,
} from '@/shared/types.js';
import { createNormalizedMessage, parseIncomingJsonObject } from '@/shared/utils.js';

/**
 * Trust boundary for client-supplied image attachments: chat.send options come
 * straight from the browser, and the provider runtimes read the referenced
 * files off disk (Claude base64-encodes them into the prompt). Only images
 * that live directly inside the global upload store (`~/.mintcli/assets`,
 * where POST /api/assets/images puts them) are allowed through — anything
 * else (absolute paths elsewhere, traversal, subdirectories) is dropped.
 *
 * Exported for tests; `assetsRootOverride` exists only for them.
 */
export function filterAttachmentsToUploadStore(
  attachments: unknown,
  assetsRootOverride?: string,
): ChatAttachmentDescriptor[] {
  const assetsRoot = path.resolve(assetsRootOverride ?? getGlobalImageAssetsDir());

  return normalizeAttachmentDescriptors(attachments).filter((descriptor) => {
    // Relative paths are anchored in the store; absolute ones must already be in it.
    const resolved = path.resolve(assetsRoot, descriptor.path);
    const relative = path.relative(assetsRoot, resolved);
    const isDirectChild =
      relative.length > 0 &&
      !relative.startsWith('..') &&
      !path.isAbsolute(relative) &&
      !relative.includes(path.sep) &&
      !relative.includes('/');

    if (!isDirectChild) {
      console.warn(`[Chat] Dropping attachment outside the upload store: ${descriptor.path}`);
    }
    return isDirectChild;
  });
}

/** Backward-compatible image filter consumed by existing websocket tests. */
export function filterImagesToUploadStore(
  images: unknown,
  assetsRootOverride?: string,
): ChatAttachmentDescriptor[] {
  return filterAttachmentsToUploadStore(images, assetsRootOverride);
}

/** Application boundary for dispatching provider runs and approvals. */
export type ProviderRuntimeGateway = {
  hasRuntime(provider: string): boolean;
  run(
    provider: LLMProvider,
    command: string,
    options: AnyRecord,
    writer: ProviderRuntimeWriter,
  ): Promise<unknown>;
  abort(provider: LLMProvider, sessionId: string): Promise<boolean>;
  /**
   * Injects a follow-up user message into an actively running provider turn
   * without interrupting or aborting it. Optional for test doubles and
   * turn-based providers that have no live stdin channel.
   */
  injectMessage?(
    provider: LLMProvider,
    sessionId: string,
    command: string,
    options: AnyRecord,
  ): Promise<boolean>;
  stopBackgroundTask(provider: LLMProvider, sessionId: string, taskId: string): Promise<boolean>;
  /** Whether a provider runtime still holds background work for the session after its turn ended. */
  hasBackgroundWork(sessionId: string): boolean;
  /**
   * Lets go of a process held open for background work after its turn ended,
   * stopping that work. Returns false when no process is up. Optional for test
   * doubles and runtimes that never hold one.
   */
  releaseHeldSession?(provider: LLMProvider, sessionId: string): boolean;
  resolveToolApproval(requestId: string, payload: ProviderPermissionDecision): void;
  getPendingApprovalsForSession(sessionId: string): unknown[];
};

type ChatWebSocketDependencies = {
  /** Central dispatcher for every provider SDK/CLI runtime. */
  runtime: ProviderRuntimeGateway;
};

type QueuedFollowUp = {
  ws: WebSocket | null;
  userId: string | number | null;
  data: AnyRecord;
  dependencies: ChatWebSocketDependencies;
};

// Keep cleanup and non-interrupting follow-ups scoped to each run instance:
// a provider can announce completion before its process and transcript have
// finished closing, and tying follow-ups to the run lifecycle guarantees an
// abort or registry reset can never leave orphaned queues behind.
const runLifecycles = new WeakMap<NonNullable<ReturnType<typeof chatRunRegistry.getRun>>, {
  settled: Promise<void>;
  data: AnyRecord;
  followUps: QueuedFollowUp[];
  aborted: boolean;
}>();

/** A stop is repeated until the engine being started can take it: soon at first, then at longer intervals, for a minute. */
const STOP_RETRY_FIRST_MS = 100;
const STOP_RETRY_LONGEST_MS = 2_000;
const STOP_RETRY_LIMIT_MS = 60_000;

// Serialize admission (never the model turn) so consecutive messages arrive
// in order without racing live injection against run startup/settlement.
const sendAdmissions = new Map<string, Promise<void>>();

function enqueueSessionAdmission(sessionId: string, task: () => Promise<void>): Promise<void> {
  const previous = sendAdmissions.get(sessionId) ?? Promise.resolve();
  const admission = previous.catch(() => undefined).then(task);
  sendAdmissions.set(sessionId, admission);
  return admission.finally(() => {
    if (sendAdmissions.get(sessionId) === admission) {
      sendAdmissions.delete(sessionId);
    }
  });
}

function collectVerifiedAttachments(options: AnyRecord): ChatAttachmentDescriptor[] {
  const attachmentCandidates = [
    ...normalizeAttachmentDescriptors(options.images),
    ...normalizeAttachmentDescriptors(options.files),
    ...normalizeAttachmentDescriptors(options.attachments),
  ];
  const verifiedAttachments = filterAttachmentsToUploadStore(attachmentCandidates);
  return verifiedAttachments.filter(
    (descriptor, index, all) => all.findIndex((candidate) => candidate.path === descriptor.path) === index,
  );
}

async function waitForLifecycleSettlement(
  lifecycle: { settled: Promise<void> } | undefined,
): Promise<boolean> {
  if (!lifecycle) {
    return true;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settled = await Promise.race([
    lifecycle.settled.then(() => true),
    new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), 10000); }),
  ]);
  clearTimeout(timer);
  return settled;
}

/**
 * Moves follow-ups to the run that replaced theirs before they were sent, such
 * as a scheduled message that fired while the finished run's process was still
 * closing. The client already has a receipt for them and will not send them
 * again. Returns false while `completedRun` is still the session's latest run.
 */
function handOverFollowUps(
  sessionId: string,
  completedRun: NonNullable<ReturnType<typeof chatRunRegistry.getRun>>,
  followUps: QueuedFollowUp[],
): boolean {
  const current = chatRunRegistry.getRun(sessionId);
  if (current === completedRun) {
    return false;
  }
  const lifecycle = current ? runLifecycles.get(current) : undefined;
  if (current && lifecycle && !lifecycle.aborted) {
    lifecycle.followUps.unshift(...followUps.splice(0));
    // A run that is still going drains its own follow-ups when it settles.
    if (current.status === 'completed') {
      void drainRunFollowUps(sessionId, current);
    }
  }
  return true;
}

function drainRunFollowUps(
  sessionId: string,
  completedRun: NonNullable<ReturnType<typeof chatRunRegistry.getRun>>,
): Promise<void> {
  return enqueueSessionAdmission(sessionId, async () => {
    const lifecycle = runLifecycles.get(completedRun);
    if (!lifecycle || lifecycle.aborted || lifecycle.followUps.length === 0) {
      return;
    }
    if (handOverFollowUps(sessionId, completedRun, lifecycle.followUps)) {
      return;
    }

    const settled = await waitForLifecycleSettlement(lifecycle);
    if (!settled || lifecycle.aborted || lifecycle.followUps.length === 0) {
      return;
    }
    if (handOverFollowUps(sessionId, completedRun, lifecycle.followUps)) {
      return;
    }

    const next = lifecycle.followUps.shift();
    const remaining = lifecycle.followUps.splice(0);
    if (!next) {
      return;
    }

    let session: ReturnType<typeof sessionsDb.getSessionById>;
    try {
      session = sessionsDb.getSessionById(sessionId);
    } catch {
      return;
    }
    if (!session) {
      if (next.ws) {
        sendProtocolError(next.ws, 'SESSION_NOT_FOUND', 'The session no longer exists.', sessionId);
      }
      return;
    }

    void dispatchRun(
      next.ws,
      next.userId,
      sessionId,
      session,
      next.data,
      next.dependencies,
      {},
      (nextRun) => {
        if (next.ws) announceTurn(nextRun);
      },
      remaining,
    ).catch((error) => {
      if (next.ws) {
        sendProtocolError(next.ws, 'INTERNAL_ERROR', String(error), sessionId);
      }
    });
  });
}

/** The event that marks a session busy in a tab. */
function busyStatus(run: NonNullable<ReturnType<typeof chatRunRegistry.getRun>>) {
  return { kind: 'status', provider: run.provider, sessionId: run.appSessionId, canInterrupt: true } as const;
}

/**
 * Marks the session busy in every tab showing it. The tab that sends a message
 * does this by itself; a turn that starts without one needs the server to.
 */
function announceTurn(run: NonNullable<ReturnType<typeof chatRunRegistry.getRun>>): void {
  run.writer.send(busyStatus(run));
}

/**
 * Extracts the authenticated request user id in the formats currently produced
 * by platform and OSS auth code paths.
 */
function readRequestUserId(
  request: AuthenticatedWebSocketRequest | undefined
): string | number | null {
  const user = request?.user;
  if (!user) {
    return null;
  }

  if (typeof user.id === 'string' || typeof user.id === 'number') {
    return user.id;
  }

  if (typeof user.userId === 'string' || typeof user.userId === 'number') {
    return user.userId;
  }

  return null;
}

function sendJson(ws: RealtimeClientConnection, payload: unknown): void {
  if (ws.readyState === WS_OPEN_STATE) {
    ws.send(JSON.stringify(payload));
  }
}

/**
 * Reports a protocol-level failure to the requesting client.
 *
 * Protocol errors deliberately use their own `kind` (instead of the provider
 * `error` message kind) so the frontend can distinguish "your request was
 * invalid" from "the model run produced an error" without inspecting text.
 */
function sendProtocolError(
  ws: WebSocket,
  code: string,
  error: string,
  sessionId?: string,
  extra: AnyRecord = {}
): void {
  sendJson(ws, {
    kind: 'protocol_error',
    code,
    error,
    sessionId: sessionId ?? null,
    timestamp: new Date().toISOString(),
    ...extra,
  });
}

function readRequiredSessionId(data: AnyRecord): string | null {
  const sessionId = typeof data.sessionId === 'string' ? data.sessionId.trim() : '';
  return sessionId.length > 0 ? sessionId : null;
}

/**
 * Handles `chat.send` (and legacy `chat.send-now`): resolves the session row
 * from the database and delivers the message without interrupting an active
 * run — injecting live into runtimes that support stdin injection (Claude) or
 * queuing behind the active turn for turn-based providers.
 */
async function handleChatSend(
  ws: WebSocket,
  userId: string | number | null,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies,
  frameName: 'chat.send' | 'chat.send-now' = 'chat.send',
): Promise<void> {
  const resolved = resolveSendTarget(ws, data, dependencies, frameName);
  if (!resolved) {
    return;
  }

  const { sessionId } = resolved;
  const clientOptions = (data.options ?? {}) as AnyRecord;
  const command = typeof data.content === 'string' ? data.content : '';
  const verifiedAttachments = collectVerifiedAttachments(clientOptions);
  const hasContent = command.trim().length > 0 || verifiedAttachments.length > 0;

  await enqueueSessionAdmission(sessionId, async () => {
    const activeRun = chatRunRegistry.getRun(sessionId);
    const isRunning = activeRun?.status === 'running';

    if ((isRunning || frameName === 'chat.send-now') && !hasContent) {
      sendProtocolError(ws, 'CONTENT_REQUIRED', `${frameName} requires content or attachments.`, sessionId);
      return;
    }

    if (isRunning && activeRun) {
      const lifecycle = runLifecycles.get(activeRun);
      const hasQueued = (lifecycle?.followUps.length ?? 0) > 0;
      const latestSession = sessionsDb.getSessionById(sessionId);
      if (!latestSession) {
        sendProtocolError(ws, 'SESSION_NOT_FOUND', 'The session no longer exists.', sessionId);
        return;
      }

      if (!hasQueued && dependencies.runtime.injectMessage) {
        const injectImages = verifiedAttachments.filter(isImageAttachmentDescriptor);
        const injectFiles = verifiedAttachments.filter((descriptor) => !isImageAttachmentDescriptor(descriptor));
        const injectOptions: AnyRecord = {
          ...clientOptions,
          attachments: verifiedAttachments,
          images: injectImages,
          files: injectFiles,
          sessionId,
          cwd: clientOptions.cwd ?? latestSession.project_path ?? undefined,
          projectPath: latestSession.project_path ?? clientOptions.projectPath,
        };
        const injected = await dependencies.runtime.injectMessage(
          activeRun.provider,
          sessionId,
          command,
          injectOptions,
        );
        if (injected) {
          // Antigravity emits the confirmed user row through `run.writer` when
          // `clientMessageId` is supplied; for other live-steerable providers
          // (Claude, Codex, OpenCode), mirror the prompt to sibling open tabs.
          const emitsUserThroughWriter = activeRun.provider === 'antigravity'
            && typeof clientOptions.clientMessageId === 'string'
            && clientOptions.clientMessageId.length > 0;
          if (!emitsUserThroughWriter) {
            const promptRow = createNormalizedMessage({
              id: `local_${typeof clientOptions.clientMessageId === 'string' && clientOptions.clientMessageId ? clientOptions.clientMessageId : randomUUID()}`,
              kind: 'text',
              role: 'user',
              content: command,
              provider: activeRun.provider,
              sessionId,
              ...(injectImages.length > 0 ? { images: injectImages } : {}),
              ...(injectFiles.length > 0 ? { files: injectFiles } : {}),
            });
            for (const tab of chatRunRegistry.listTabsShowing(sessionId)) {
              if (tab !== ws) {
                sendJson(tab, promptRow);
              }
            }
          }
          return;
        }
      }

      // If the active run is still running after declining live injection,
      // queue this follow-up without interrupting or aborting the current turn.
      if (lifecycle && !lifecycle.aborted && chatRunRegistry.getRun(sessionId) === activeRun && activeRun.status === 'running') {
        lifecycle.followUps.push({ ws, userId, data, dependencies });
        return;
      }
    }

    const previousRun = chatRunRegistry.getRun(sessionId);
    const lifecycle = previousRun ? runLifecycles.get(previousRun) : undefined;
    if (previousRun && lifecycle && !lifecycle.aborted && lifecycle.followUps.length > 0) {
      lifecycle.followUps.push({ ws, userId, data, dependencies });
      void drainRunFollowUps(sessionId, previousRun);
      return;
    }

    if (lifecycle) {
      // A finished turn's process can stay up for its background work, and only
      // the next turn lets it go: waiting for it to settle by itself would
      // refuse every message until that work ends. The composer has already
      // asked before sending over work it knows about.
      const released = previousRun?.status === 'completed'
        && dependencies.runtime.releaseHeldSession?.(previousRun.provider, sessionId) === true;
      const settled = await waitForLifecycleSettlement(lifecycle);
      // A released process that is slow to exit is superseded by the new turn.
      if (!settled && !released) {
        sendProtocolError(ws, 'RUN_IN_PROGRESS', 'The previous run is still closing. Please retry.', sessionId);
        return;
      }
    }

    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      sendProtocolError(ws, 'SESSION_NOT_FOUND', 'The session no longer exists.', sessionId);
      return;
    }

    // dispatchRun reserves the session synchronously before its first await,
    // so admission can release immediately while the model turn runs.
    void dispatchRun(ws, userId, sessionId, session, data, dependencies).catch((error) => {
      sendProtocolError(ws, 'INTERNAL_ERROR', String(error), sessionId);
    });
  });
}

type ResolvedSendTarget = {
  sessionId: string;
  session: NonNullable<ReturnType<typeof sessionsDb.getSessionById>>;
  provider: LLMProvider;
};

/**
 * Shared front half of `chat.send` and `chat.edit-send`: the session row and
 * provider come from the database, never from the client.
 */
function resolveSendTarget(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies,
  frameName: string,
): ResolvedSendTarget | null {
  const sessionId = readRequiredSessionId(data);
  if (!sessionId) {
    sendProtocolError(ws, 'SESSION_ID_REQUIRED', `${frameName} requires a sessionId.`);
    return null;
  }

  const session = sessionsDb.getSessionById(sessionId);
  if (!session) {
    sendProtocolError(
      ws,
      'SESSION_NOT_FOUND',
      `Session "${sessionId}" was not found. Create it via POST /api/providers/sessions first.`,
      sessionId
    );
    return null;
  }

  const provider = session.provider as LLMProvider;
  if (!dependencies.runtime.hasRuntime(provider)) {
    sendProtocolError(ws, 'UNSUPPORTED_PROVIDER', `Provider "${provider}" is not available.`, sessionId);
    return null;
  }

  return { sessionId, session, provider };
}

/**
 * Registers the run and hands the turn to the provider runtime.
 *
 * `extraRuntimeOptions` is how an edited message asks the provider to resume
 * partway instead of continuing from the tip; a normal send passes nothing.
 */
async function dispatchRun(
  ws: WebSocket | null,
  userId: string | number | null,
  sessionId: string,
  session: NonNullable<ReturnType<typeof sessionsDb.getSessionById>>,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies,
  extraRuntimeOptions: AnyRecord = {},
  beforeRun?: (run: NonNullable<ReturnType<typeof chatRunRegistry.startRun>>) => void | Promise<void>,
  initialFollowUps: QueuedFollowUp[] = [],
): Promise<{ started: boolean; error: string | null }> {
  const provider = session.provider as LLMProvider;

  const run = chatRunRegistry.startRun({
    appSessionId: sessionId,
    provider,
    providerSessionId: session.provider_session_id,
    connection: ws,
    userId,
  });

  if (!run) {
    if (ws) {
      sendProtocolError(
        ws,
        'RUN_IN_PROGRESS',
        `Session "${sessionId}" already has a run in progress.`,
        sessionId
      );
    }
    return { started: false, error: 'A run is already in progress for this session.' };
  }

  const clientOptions = (data.options ?? {}) as AnyRecord;
  const command = typeof data.content === 'string' ? data.content : '';
  // Older clients and server-owned sends inherit the saved session preference.
  const fastMode = provider === 'codex' && (typeof clientOptions.fastMode === 'boolean'
    ? clientOptions.fastMode : session.fast_mode === 1);
  if (provider === 'codex' && typeof clientOptions.fastMode === 'boolean') {
    sessionsDb.setSessionFastMode(sessionId, fastMode);
  }

  // Record what this turn runs with so reopening the session later restores the
  // same model and reasoning effort, and so the resume path has a
  // session-scoped model answer to use.
  if (typeof clientOptions.model === 'string' && clientOptions.model.trim()) {
    providerModelsService.setSessionModel(provider, sessionId, clientOptions.model);
  }
  if (typeof clientOptions.effort === 'string' && clientOptions.effort.trim()) {
    providerModelsService.setSessionEffort(provider, sessionId, clientOptions.effort);
  }
  recordTurnSettings(sessionId, clientOptions);

  const uniqueAttachments = collectVerifiedAttachments(clientOptions);
  const images = uniqueAttachments.filter(isImageAttachmentDescriptor);
  const files = uniqueAttachments.filter((descriptor) => !isImageAttachmentDescriptor(descriptor));
  // The composer names the messages it sends; a turn the server starts gets
  // its name here, so its prompt row can be matched with the saved one.
  const clientMessageId = ws ? clientOptions.clientMessageId : randomUUID();
  // The prompt as a row for tabs whose composer did not draw it; the transcript
  // is only read again when the turn ends. The `local_` prefix marks it as the
  // client's own echo, which it drops once the saved prompt arrives.
  const promptRow = () => createNormalizedMessage({
    id: `local_${clientMessageId ?? randomUUID()}`,
    kind: 'text',
    role: 'user',
    content: command,
    provider,
    sessionId,
    ...(images.length > 0 ? { images } : {}),
    ...(files.length > 0 ? { files } : {}),
  });

  // The provider runtimes receive the stable app session id. When their
  // CLI/SDK needs the provider-native id for resume, they resolve it from the
  // session row themselves (sessionsService.resolveProviderSessionId).
  // Brand-new sessions have no provider id yet, so the runtime starts fresh
  // and announces one, which the gateway writer captures and maps back to the
  // app session id.
  const effectiveProjectPath = typeof clientOptions.cwd === 'string'
    ? clientOptions.cwd
    : (session.project_path ?? (typeof clientOptions.projectPath === 'string' ? clientOptions.projectPath : undefined));
  const explicitPermissionMode = typeof clientOptions.permissionMode === 'string'
    ? clientOptions.permissionMode
    : undefined;
  const toolsSettingsSkip =
    clientOptions.toolsSettings
    && typeof clientOptions.toolsSettings === 'object'
    && (clientOptions.toolsSettings as AnyRecord).skipPermissions === true;
  const effectivePermissionMode = toolsSettingsSkip && explicitPermissionMode !== 'plan'
    ? 'bypassPermissions'
    : explicitPermissionMode;
  let preparedInjection: ReturnType<NonNullable<NonNullable<ReturnType<typeof chatRunRegistry.getTurnHooks>>['onPrepareRun']>> = null;
  try {
    preparedInjection = chatRunRegistry.getTurnHooks()?.onPrepareRun?.({
      sessionId,
      provider,
      userId,
      permissionMode: effectivePermissionMode,
      projectPath: effectiveProjectPath,
      connectionId: typeof clientOptions.connectionId === 'string' && clientOptions.connectionId.trim()
        ? clientOptions.connectionId.trim()
        : undefined,
    }) ?? null;
  } catch {
    preparedInjection = null;
  }

  const runtimeOptions: AnyRecord = {
    ...clientOptions,
    ...extraRuntimeOptions,
    ...(preparedInjection?.extraMcpServers ? { extraMcpServers: preparedInjection.extraMcpServers } : {}),
    ...(preparedInjection?.extraEnv ? { extraEnv: preparedInjection.extraEnv } : {}),
    ...(preparedInjection?.orchestratorAutoAllow ? { orchestratorAutoAllow: true } : {}),
    ...(preparedInjection?.browserUseAutoAllow ? { browserUseAutoAllow: true } : {}),
    ...(provider === 'codex' ? { fastMode } : {}),
    // Attachments are re-validated server-side: only direct children of the
    // global upload store may reach provider runtimes or their file tools.
    attachments: uniqueAttachments,
    images,
    files,
    clientMessageId,
    sessionId,
    cwd: clientOptions.cwd ?? session.project_path ?? undefined,
    projectPath: session.project_path ?? clientOptions.projectPath,
  };

  let markSettled!: () => void;
  const settled = new Promise<void>((resolve) => { markSettled = resolve; });
  const lifecycle = { settled, data, followUps: [...initialFollowUps], aborted: false };
  runLifecycles.set(run, lifecycle);

  let failure: string | null = null;
  const reminder = setTimeout(() => {
    if (chatRunRegistry.getRun(sessionId) === run && run.status === 'running') {
      try { notifyWorkspaceReminder(userId,provider,sessionId,'任务已运行 30 分钟，请检查进度', 'long:' + sessionId); }
      catch { /* Notification failures do not affect the run. */ }
    }
  }, 30 * 60_000);
  reminder.unref?.();
  let accountRun: number | undefined;
  let turnStartToken: unknown;
  let enteredRuntime = false;
  try {
    // Runs only now that the session is reserved, because an edit rewinds the
    // conversation here and a rewind for a run that was never admitted cannot
    // be taken back. Inside the try so a rewind that throws still releases the
    // run instead of leaving the session processing forever.
    await beforeRun?.(run);
    if (ws) {
      for (const tab of chatRunRegistry.listTabsShowing(sessionId)) {
        if (tab !== ws) {
          sendJson(tab, busyStatus(run));
          sendJson(tab, promptRow());
        }
      }
    } else {
      announceTurn(run);
      // A turn resumed after a restart may turn out not to send a prompt at all.
      if (!clientOptions.interruptedRunStartedAt) {
        run.writer.send(promptRow());
      }
    }
    const turnHooks = chatRunRegistry.getTurnHooks();
    if (turnHooks?.onTurnStart) {
      const numericUserId = typeof userId === 'number'
        ? userId
        : (typeof userId === 'string' && /^\d+$/.test(userId) ? Number(userId) : null);
      const connectionIdStr = typeof clientOptions.connectionId === 'string' ? clientOptions.connectionId : '';
      try {
        let startTimer: ReturnType<typeof setTimeout> | undefined;
        turnStartToken = await Promise.race([
          Promise.resolve(turnHooks.onTurnStart({
            sessionId,
            provider,
            userId: numericUserId,
            command,
            projectPath: typeof runtimeOptions.cwd === 'string'
              ? runtimeOptions.cwd
              : (typeof runtimeOptions.projectPath === 'string' ? runtimeOptions.projectPath : undefined),
            isApiConnection: connectionIdStr.startsWith('api:'),
            connectionId: connectionIdStr || undefined,
            // The one-time choice belongs to the interactive send. Never inherit
            // it through saved settings, edits or a detached continuation.
            ...(ws && data.type === 'chat.send' && !session.provider_session_id && data.enableQuotaAutoContinue === true
              ? { enableQuotaAutoContinue: true }
              : {}),
          })),
          new Promise<undefined>((resolve) => {
            startTimer = setTimeout(() => resolve(undefined), 1800);
            startTimer.unref?.();
          }),
        ]).finally(() => {
          if (startTimer) clearTimeout(startTimer);
        });
      } catch {
        // Turn snapshot or cache-tracking failure must never block chat delivery.
      }
    }
    const prefix = !sessionsService.resolveProviderSessionId(sessionId)
      ? await sessionsService.prepareHandoffPrompt(sessionId) : '';
    // Stop was pressed during the preparations above: there is no engine to stop yet.
    if (lifecycle.aborted) {
      return { started: true, error: null };
    }
    // Hide handoff transport prefixes from live user echoes, and tag intermediate
    // `complete` frames when follow-ups are already queued behind a turn-based
    // provider so the UI keeps its thinking state uninterrupted into the next turn.
    const writer = new Proxy(run.writer, {
      get(target, property) {
        if (property === 'send') return (value: unknown) => {
          // A provider can finish while its stop request is still in flight.
          // The first complete wins in the registry, so tag it before forwarding.
          const raw = value as AnyRecord | null;
          const message = raw?.kind === 'complete' && lifecycle.aborted
            ? { ...raw, aborted: true, success: false }
            : raw;
          let outgoing: unknown = message;
          if (!ws && message?.kind === 'complete' && (message.aborted || Number(message.exitCode) > 0)) {
            failure = message.aborted ? '任务已中断' : '引擎异常退出';
          }
          if (prefix && message?.role === 'user' && typeof message.content === 'string' && message.content.startsWith(prefix)) {
            outgoing = { ...message, content: message.content.slice(prefix.length) };
          } else if (message?.kind === 'complete' && !message.aborted && !lifecycle.aborted && lifecycle.followUps.length > 0) {
            outgoing = { ...message, continuing: true };
          }
          target.send(outgoing);
        };
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const account = clientOptions.connectionId;
    if (typeof account === 'string' && account.length && account.length <= 160) {
      try { accountRun = sessionsDb.trackAccount(sessionId, account.startsWith('api:') ? account : provider + ':' + account); }
      catch { /* Analytics cannot prevent delivery. */ }
    }
    assertAccountOverageAllowed(provider, runtimeOptions.connectionId);
    enteredRuntime = true;
    await dependencies.runtime.run(provider, prefix + command, runtimeOptions, writer);
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
    console.error(`[Chat] Provider runtime "${provider}" failed`, { sessionId, error: failure });
    // Runtimes report their own failures before their `complete`. One that threw
    // without getting that far, over a missing account for example, would
    // otherwise end the turn without a word.
    if (!lifecycle.aborted && chatRunRegistry.getRun(sessionId) === run && run.status === 'running') {
      run.writer.send(createNormalizedMessage({ kind: 'error', content: failure, provider, sessionId }));
    }
  } finally {
    clearTimeout(reminder);
    if (accountRun !== undefined) {
      try { sessionsDb.endAccountTracking(accountRun); } catch { /* Leave ambiguous usage unassigned. */ }
    }
    // Safety net: a runtime that crashed (or resolved) without emitting its
    // terminal `complete` would otherwise leave the session stuck in
    // "processing" forever on every connected client. Scoped to THIS run —
    // a queued message can start the session's next run before this promise
    // settles, and the session-keyed completeRun would kill that new run.
    chatRunRegistry.completeRunIfCurrent(run, { exitCode: 1, aborted: lifecycle.aborted });
    markSettled();
    const turnHooks = chatRunRegistry.getTurnHooks();
    if (turnHooks?.onTurnEnd) {
      void Promise.resolve(turnHooks.onTurnEnd({
        sessionId,
        provider,
        startToken: turnStartToken,
        aborted: lifecycle.aborted || chatRunRegistry.getRun(sessionId) !== run,
        // A preflight refusal, or a first turn rejected before creating any
        // provider history, needs the original input when quota returns.
        ...(!enteredRuntime || !run.providerSessionId && !run.events.some(event =>
          event.kind === 'tool_use' || event.kind === 'tool_result' || event.role === 'assistant'
        ) ? { undeliveredPrompt: promptRow() } : {}),
      })).catch(() => undefined);
    }
    if (!lifecycle.aborted && lifecycle.followUps.length > 0) {
      void drainRunFollowUps(sessionId, run);
    }
  }

  return { started: true, error: failure };
}

/**
 * Handles `chat.edit-send`: replaces an already-sent message and everything
 * after it with a new turn.
 *
 * Nothing is deleted. The provider resumes the conversation partway and
 * appends the replacement, so the abandoned attempt stays in the transcript
 * file and is simply no longer part of the live conversation — the same shape
 * Claude Code's rewind and Codex's fork-with-cut-point produce.
 */
async function handleChatEditSend(
  ws: WebSocket,
  userId: string | number | null,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  const resolved = resolveSendTarget(ws, data, dependencies, 'chat.edit-send');
  if (!resolved) {
    return;
  }

  const { sessionId, session, provider } = resolved;
  const anchorId = typeof data.anchorId === 'string' ? data.anchorId.trim() : '';
  if (!anchorId) {
    sendProtocolError(ws, 'ANCHOR_REQUIRED', 'chat.edit-send requires the anchorId of the message being replaced.', sessionId);
    return;
  }

  let resumeThroughId: string | null;
  try {
    const anchor = await sessionsService.resolveEditAnchor(sessionId, anchorId);
    if (!anchor) {
      sendProtocolError(
        ws,
        'EDIT_NOT_SUPPORTED',
        `Provider "${provider}" cannot replace an already-sent message.`,
        sessionId
      );
      return;
    }
    if (!anchor.found) {
      sendProtocolError(ws, 'ANCHOR_NOT_FOUND', 'That message is no longer in the transcript.', sessionId);
      return;
    }
    resumeThroughId = anchor.resumeThroughId;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    sendProtocolError(ws, 'ANCHOR_LOOKUP_FAILED', `Could not read the transcript: ${message}`, sessionId);
    return;
  }

  // Providers split here on what their runtime can do. Claude resumes its
  // transcript partway, so the anchor rides along as a run option. Codex
  // cannot — a thread only grows — so the conversation is rewound on disk and
  // the run that follows is an ordinary resume of whatever the session then
  // points at. Which of the two applies is decided here; the rewind itself
  // waits until the run has actually been admitted.
  const rewinds = sessionsService.providerRewindsForEdit(sessionId);

  await dispatchRun(
    ws,
    userId,
    sessionId,
    session,
    data,
    dependencies,
    // `null` is meaningful: the edited turn was the first prompt, so the
    // conversation starts over instead of resuming.
    rewinds
      ? {}
      : { resumeAnchorId: resumeThroughId ?? undefined, resumeFromScratch: resumeThroughId === null },
    async (run) => {
      // Emitted through the run's writer so it is sequenced and replayed like
      // any other event — a second tab watching this session has to truncate
      // too.
      //
      // Before the rewind, not after it. A rewind that has to branch spawns a
      // process and waits on a JSON-RPC round trip, and holding the frame
      // until that came back left the message the user had just edited away
      // sitting on screen for about a second — the very flicker this feature
      // exists to avoid. Announcing first is safe because a rewind that fails
      // still ends the run, and the terminal `complete` makes every client
      // re-read the transcript, which puts back anything that turned out not
      // to have been replaced after all.
      run.writer.send({
        kind: 'history_truncated',
        provider,
        sessionId,
        anchorId,
      });

      if (rewinds) {
        try {
          await sessionsService.rewindSessionForEdit(sessionId, resumeThroughId);
        } catch (error) {
          // Ends the run before the provider is asked to continue a
          // conversation that was not rewound after all.
          const message = error instanceof Error ? error.message : String(error);
          throw new Error(`Could not rewind the conversation: ${message}`);
        }
      }
    },
  );
}

/**
 * Stops a session's active turn: drops the follow-ups queued behind it, cancels
 * the provider run and emits the terminal `complete` on its behalf if the runtime
 * has not already sent one. Resolves with whether the runtime confirmed, or `null` when no
 * turn was active.
 *
 * Used by `chat.abort`, and by the providers, orchestrator and external-mcp
 * modules, whose own calls to the runtime's abort left queued follow-ups to
 * run after the stop.
 */
export async function abortChatRun(
  sessionId: string,
  dependencies: { runtime: Pick<ProviderRuntimeGateway, 'abort'> },
): Promise<boolean | null> {
  const run = chatRunRegistry.getRun(sessionId);
  const lifecycle = run ? runLifecycles.get(run) : undefined;
  if (lifecycle) {
    lifecycle.aborted = true;
    lifecycle.followUps.length = 0;
  }
  if (!run || run.status !== 'running') {
    return null;
  }

  const success = await dependencies.runtime.abort(run.provider, sessionId).catch((error: unknown) => {
    console.warn(`[Chat] The runtime could not stop ${sessionId}:`, error);
    return false;
  });
  if (!success && lifecycle) {
    void stopOnceStarted(run, lifecycle.settled, dependencies.runtime);
  }
  // Scoped to this run: another can have started while the runtime was stopping.
  chatRunRegistry.completeRunIfCurrent(run, { exitCode: success ? 0 : 1, aborted: true });
  return success;
}

/**
 * Stops a run whose engine was still being started when Stop was pressed. It
 * had no process to stop then, and left alone it would work through the whole
 * turn unseen.
 */
async function stopOnceStarted(
  run: NonNullable<ReturnType<typeof chatRunRegistry.getRun>>,
  settled: Promise<void>,
  runtime: Pick<ProviderRuntimeGateway, 'abort'>,
): Promise<void> {
  let isOver = false;
  void settled.then(() => { isOver = true; });
  const deadline = Date.now() + STOP_RETRY_LIMIT_MS;
  for (let wait = STOP_RETRY_FIRST_MS; !isOver && Date.now() < deadline; wait = Math.min(wait * 1.5, STOP_RETRY_LONGEST_MS)) {
    await delay(wait, undefined, { ref: false });
    if (isOver || await runtime.abort(run.provider, run.appSessionId).catch(() => false)) {
      return;
    }
  }
}

/**
 * Waits until the session's last run has let go of its process, for ten seconds
 * at most. Only then is its transcript complete: a CLI stopped while it was
 * starting answers at once and writes the prompt down afterwards.
 *
 * Used by the providers module before a message is taken back.
 */
export async function waitForRunToClose(sessionId: string): Promise<void> {
  const run = chatRunRegistry.getRun(sessionId);
  await waitForLifecycleSettlement(run ? runLifecycles.get(run) : undefined);
}

/** Handles `chat.abort`: stops the session's turn and the sub-agents it started. */
async function handleChatAbort(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  const sessionId = readRequiredSessionId(data);
  if (!sessionId) {
    sendProtocolError(ws, 'SESSION_ID_REQUIRED', 'chat.abort requires a sessionId.');
    return;
  }

  const abortHook = chatRunRegistry.getTurnHooks()?.onAbortSession;
  if (abortHook) {
    void Promise.resolve(abortHook(sessionId)).catch(() => undefined);
  }

  if (await abortChatRun(sessionId, dependencies) === null) {
    sendProtocolError(ws, 'NO_ACTIVE_RUN', `Session "${sessionId}" has no active run.`, sessionId);
  }
}

/**
 * Handles `chat.stop-task`: stops one background task of a session — an
 * agent, a workflow or a backgrounded command that is still going after its
 * turn ended. Unlike `chat.abort` there is no run to consult: the task lives
 * in the provider's held process, which is the only thing that can stop it.
 * The provider then reports the task as stopped on the session's stream, so
 * nothing is echoed back here on success.
 */
async function handleChatStopTask(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  const sessionId = readRequiredSessionId(data);
  if (!sessionId) {
    sendProtocolError(ws, 'SESSION_ID_REQUIRED', 'chat.stop-task requires a sessionId.');
    return;
  }

  const taskId = typeof data.taskId === 'string' ? data.taskId.trim() : '';
  if (!taskId) {
    sendProtocolError(ws, 'TASK_ID_REQUIRED', 'chat.stop-task requires a taskId.', sessionId);
    return;
  }

  const session = sessionsDb.getSessionById(sessionId);
  if (!session) {
    sendProtocolError(ws, 'SESSION_NOT_FOUND', `Session "${sessionId}" was not found.`, sessionId);
    return;
  }

  const stopped = await dependencies.runtime.stopBackgroundTask(
    session.provider as LLMProvider,
    sessionId,
    taskId,
  );
  if (!stopped) {
    sendProtocolError(
      ws,
      'NO_SUCH_TASK',
      `Session "${sessionId}" has no running background task "${taskId}".`,
      sessionId,
      // Names the task so the client can settle a chip whose end it missed.
      { taskId },
    );
  }
}

/**
 * Handles `chat.subscribe`: for each requested session, reports whether a run
 * is processing, re-attaches the live stream to this socket, replays missed
 * events (seq > lastSeq), and includes pending permission requests.
 *
 * This single message replaces the old `check-session-status`,
 * `get-pending-permissions`, and Claude-only writer reconnect flows.
 */
function handleChatSubscribe(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): void {
  const targets = Array.isArray(data.sessions) ? data.sessions : [];
  const shownSessionIds: string[] = [];

  for (const target of targets) {
    if (!target || typeof target !== 'object') {
      continue;
    }

    const sessionId = typeof (target as AnyRecord).sessionId === 'string'
      ? ((target as AnyRecord).sessionId as string).trim()
      : '';
    if (!sessionId) {
      continue;
    }
    shownSessionIds.push(sessionId);

    const lastSeqRaw = (target as AnyRecord).lastSeq;
    const lastSeq = typeof lastSeqRaw === 'number' && Number.isFinite(lastSeqRaw)
      ? Math.max(0, Math.floor(lastSeqRaw))
      : 0;
    const runId = typeof (target as AnyRecord).runId === 'string' ? (target as AnyRecord).runId as string : undefined;

    const run = chatRunRegistry.getRun(sessionId);
    const isProcessing = chatRunRegistry.isProcessing(sessionId);

    // Future live events for this run should land on the socket that asked —
    // this is what makes mid-stream page refreshes work for all providers.
    // A session whose turn ended but whose background work is still going
    // keeps producing events through the same writer (task progress, the
    // turn the CLI pushes when a task reports), so a tab opened during that
    // work attaches too; the registry keeps the run while the work lasts.
    if (isProcessing || dependencies.runtime.hasBackgroundWork(sessionId)) {
      chatRunRegistry.attachConnection(sessionId, ws);
    }

    // Pending approvals are tracked under the app session id inside the
    // Claude runtime, so they can be looked up directly.
    const pendingPermissions = dependencies.runtime.getPendingApprovalsForSession(sessionId);

    sendJson(ws, {
      kind: 'chat_subscribed',
      sessionId,
      isProcessing,
      lastSeq: run?.lastSeq ?? 0,
      pendingPermissions,
      timestamp: new Date().toISOString(),
    });

    // Replay only for RUNNING runs, strictly after the ack. Completed runs
    // are fully persisted to the provider transcript and served over REST —
    // replaying them (e.g. after a page reload where the client's lastSeq is
    // 0) would duplicate messages the history fetch already returned.
    if (isProcessing) {
      for (const event of chatRunRegistry.replayEvents(sessionId, lastSeq, runId)) {
        sendJson(ws, event);
      }
    }
  }

  chatRunRegistry.setShownSessions(ws, shownSessionIds);
}

/**
 * Handles `chat.permission-response`: forwards a tool-approval decision to the
 * pending approval resolver (Claude is the only provider with interactive
 * approvals today, but the message is intentionally provider-neutral).
 */
function handlePermissionResponse(data: AnyRecord, dependencies: ChatWebSocketDependencies): void {
  if (typeof data.requestId !== 'string' || data.requestId.length === 0) {
    return;
  }

  dependencies.runtime.resolveToolApproval(data.requestId, {
    allow: Boolean(data.allow),
    updatedInput: data.updatedInput,
    message: typeof data.message === 'string' ? data.message : undefined,
    rememberEntry: data.rememberEntry,
  });
}

/**
 * Runs a turn no client asked for.
 *
 * Used by scheduled messages, which fire from a timer: there is no socket to
 * report errors to. The run is registered exactly like an interactive one, so
 * it streams to the tabs already showing the session, anyone who opens it
 * later subscribes and replays it from the start, and the session shows as
 * busy everywhere in the meantime.
 *
 * Normally resolves when the provider run settles. Returns false when the session has
 * gone away or is busy without `interruptActiveRun`, which the caller reports
 * on the schedule.
 */
export async function runDetachedChatTurn(
  input: {
    sessionId: string;
    userId: string | number | null;
    content: string;
    options?: AnyRecord;
    /**
     * Aborts a run already in progress instead of refusing to start. A
     * scheduled message sets this: the user picked the time knowing it might
     * land mid-run, so the timer outranks whatever is running.
     */
    interruptActiveRun?: boolean;
    /** Quota controls need to unlock once the turn is admitted. Turn hooks track its final result. */
    returnOnAdmission?: boolean;
  },
  dependencies: ChatWebSocketDependencies,
): Promise<{ started: boolean; error: string | null }> {
  const session = sessionsDb.getSessionById(input.sessionId);
  if (!session) {
    return { started: false, error: 'The session no longer exists.' };
  }

  const provider = session.provider as LLMProvider;
  if (!dependencies.runtime.hasRuntime(provider)) {
    return { started: false, error: `Provider "${provider}" is not available.` };
  }

  const activeRun = chatRunRegistry.getRun(input.sessionId);
  if (activeRun && activeRun.status === 'running') {
    if (!input.interruptActiveRun) {
      return { started: false, error: 'A run was already in progress for this session.' };
    }
    // Every watching client sees the interrupted run end before this turn's
    // stream begins. The interrupted run's own dispatch settles later through
    // completeRunIfCurrent, which cannot touch the one started here.
    await abortChatRun(input.sessionId, dependencies);
  }

  const data = { sessionId: input.sessionId, content: input.content, options: input.options ?? {} };
  if (input.returnOnAdmission) {
    // The callback only runs after a successful reservation. A refused start
    // returns its reason through the ordinary dispatch result instead.
    return new Promise((resolve, reject) => {
      void dispatchRun(null, input.userId, input.sessionId, session, data, dependencies, {}, () => {
        resolve({ started: true, error: null });
      }).then(resolve, reject);
    });
  }
  return dispatchRun(null, input.userId, input.sessionId, session, data, dependencies);
}

/**
 * Starts a detached turn immediately if the session is idle, or appends it to
 * the active run's follow-up queue when a turn is already in progress.
 *
 * Used by the cross-provider orchestrator so async subagent completion reports
 * wake up the parent session without colliding with an active parent turn.
 */
export async function queueOrRunDetachedChatTurn(
  input: {
    sessionId: string;
    userId: string | number | null;
    content: string;
    options?: AnyRecord;
  },
  dependencies: ChatWebSocketDependencies,
): Promise<{ started: boolean; queued: boolean; error: string | null }> {
  const session = sessionsDb.getSessionById(input.sessionId);
  if (!session) {
    return { started: false, queued: false, error: 'The session no longer exists.' };
  }

  const provider = session.provider as LLMProvider;
  if (!dependencies.runtime.hasRuntime(provider)) {
    return { started: false, queued: false, error: `Provider "${provider}" is not available.` };
  }

  let outcome: { started: boolean; queued: boolean; error: string | null } = {
    started: false,
    queued: false,
    error: null,
  };

  await enqueueSessionAdmission(input.sessionId, async () => {
    const activeRun = chatRunRegistry.getRun(input.sessionId);
    if (activeRun && activeRun.status === 'running') {
      const lifecycle = runLifecycles.get(activeRun);
      const hasQueued = (lifecycle?.followUps.length ?? 0) > 0;
      const clientOptions = input.options ?? {};
      const verifiedAttachments = collectVerifiedAttachments(clientOptions);
      const trimmedContent = input.content.trim();
      const canLiveInject =
        !hasQueued
        && Boolean(dependencies.runtime.injectMessage)
        && (trimmedContent.length > 0 || verifiedAttachments.length > 0)
        && !trimmedContent.startsWith('/');

      if (canLiveInject && dependencies.runtime.injectMessage) {
        const latestSession = sessionsDb.getSessionById(input.sessionId);
        const injectImages = verifiedAttachments.filter(isImageAttachmentDescriptor);
        const injectFiles = verifiedAttachments.filter((descriptor) => !isImageAttachmentDescriptor(descriptor));
        const detachedClientMessageId = activeRun.provider === 'antigravity' ? randomUUID() : undefined;
        const injected = await dependencies.runtime.injectMessage(
          activeRun.provider,
          input.sessionId,
          input.content,
          {
            ...clientOptions,
            attachments: verifiedAttachments,
            images: injectImages,
            files: injectFiles,
            ...(detachedClientMessageId ? { clientMessageId: detachedClientMessageId } : {}),
            sessionId: input.sessionId,
            cwd: clientOptions.cwd ?? latestSession?.project_path ?? undefined,
            projectPath: latestSession?.project_path ?? clientOptions.projectPath,
          },
        );
        if (injected) {
          if (!detachedClientMessageId) {
            const promptRow = createNormalizedMessage({
              id: `local_${randomUUID()}`,
              kind: 'text',
              role: 'user',
              content: input.content,
              provider: activeRun.provider,
              sessionId: input.sessionId,
              ...(injectImages.length > 0 ? { images: injectImages } : {}),
              ...(injectFiles.length > 0 ? { files: injectFiles } : {}),
            });
            for (const tab of chatRunRegistry.listTabsShowing(input.sessionId)) {
              sendJson(tab, promptRow);
            }
          }
          outcome = { started: false, queued: true, error: null };
          return;
        }
      }

      if (lifecycle && !lifecycle.aborted) {
        lifecycle.followUps.push({
          ws: null,
          userId: input.userId,
          data: { sessionId: input.sessionId, content: input.content, options: input.options ?? {} },
          dependencies,
        });
        outcome = { started: false, queued: true, error: null };
        return;
      }
    }

    const latestSession = sessionsDb.getSessionById(input.sessionId);
    if (!latestSession) {
      outcome = { started: false, queued: false, error: 'The session no longer exists.' };
      return;
    }

    const runPromise = dispatchRun(
      null,
      input.userId,
      input.sessionId,
      latestSession,
      { sessionId: input.sessionId, content: input.content, options: input.options ?? {} },
      dependencies,
    );
    void runPromise.catch(() => undefined);
    outcome = { started: true, queued: false, error: null };
  });

  return outcome;
}

/**
 * Handles authenticated chat websocket messages used by the main chat panel.
 *
 * Inbound protocol (client to server):
 * - `chat.send`                { sessionId, content, options? }
 * - `chat.send-now`            { sessionId, content, options? } (non-interrupting live steer / follow-up)
 * - `chat.abort`               { sessionId }
 * - `chat.stop-task`           { sessionId, taskId }
 * - `chat.subscribe`           { sessions: [{ sessionId, lastSeq?, runId? }] }
 * - `chat.permission-response` { requestId, allow, updatedInput?, message?, rememberEntry? }
 * - `chat.ping`                {} (answered with `chat.pong`; a page cannot see protocol-level pings)
 *
 * Outbound protocol (server to client): every frame is `kind`-based — either
 * a provider `NormalizedMessage` (with `seq`) or a gateway event
 * (`chat_subscribed`, `session_upserted`, `loading_progress`,
 * `protocol_error`).
 */
export function handleChatConnection(
  ws: WebSocket,
  request: AuthenticatedWebSocketRequest,
  dependencies: ChatWebSocketDependencies
): void {
  console.log('[INFO] Chat WebSocket connected');
  connectedClients.add(ws);

  const userId = readRequestUserId(request);

  ws.on('message', async (rawMessage) => {
    try {
      const parsed = parseIncomingJsonObject(rawMessage);
      if (!parsed) {
        throw new Error('Invalid websocket payload');
      }

      const data = parsed as AnyRecord;
      const messageType = typeof data.type === 'string' ? data.type : '';

      // Transport receipt only. Run acceptance and provider errors use the existing chat events.
      if (['chat.send', 'chat.send-now', 'chat.edit-send'].includes(messageType)
          && typeof data.deliveryId === 'string' && /^[a-zA-Z0-9-]{12,80}$/.test(data.deliveryId)) {
        const db = getConnection();
        db.prepare('DELETE FROM chat_receipts WHERE received_at < ?').run(Date.now() - 7 * 86400000);
        const first = db.prepare('INSERT OR IGNORE INTO chat_receipts VALUES (?, ?, ?)')
          .run(String(userId), data.deliveryId, Date.now()).changes;
        try {
          ws.send(JSON.stringify({ kind: 'chat.received', deliveryId: data.deliveryId }));
        } catch { /* The same receipt is returned on reconnect. */ }
        if (!first) return;
      }
      switch (messageType) {
        case 'chat.edit-send':
          await handleChatEditSend(ws, userId, data, dependencies);
          return;
        case 'chat.send-now':
          await handleChatSend(ws, userId, data, dependencies, 'chat.send-now');
          return;
        case 'chat.send':
          await handleChatSend(ws, userId, data, dependencies, 'chat.send');
          return;
        case 'chat.abort':
          await handleChatAbort(ws, data, dependencies);
          return;
        case 'chat.stop-task':
          await handleChatStopTask(ws, data, dependencies);
          return;
        case 'chat.subscribe':
          handleChatSubscribe(ws, data, dependencies);
          return;
        case 'chat.permission-response':
          handlePermissionResponse(data, dependencies);
          return;
        case 'chat.ping':
          sendJson(ws, { kind: 'chat.pong' });
          return;
        default:
          sendProtocolError(ws, 'UNKNOWN_MESSAGE_TYPE', `Unknown message type "${messageType}".`);
          return;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[ERROR] Chat WebSocket error:', message);
      sendProtocolError(ws, 'INTERNAL_ERROR', message);
    }
  });

  ws.on('close', () => {
    console.log('[INFO] Chat client disconnected');
    connectedClients.delete(ws);
    chatRunRegistry.setShownSessions(ws, []);
  });
}
