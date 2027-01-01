/**
 * OpenAI Codex App-Server Runtime Integration
 * ============================================
 *
 * Runs Codex turns over `codex app-server` JSON-RPC stdio so active turns
 * stream progressively AND accept live mid-turn user messages via `turn/steer`
 * without interrupting, aborting, or restarting the running task.
 *
 * ## Usage
 *
 * - codexRuntime.run(command, options, writer, context) - Execute a streamed turn
 * - codexRuntime.injectMessage(sessionId, command, options) - Steer an active turn live
 * - codexRuntime.abort(sessionId) - Cancel an active session
 */

import { randomUUID } from 'node:crypto';

import {
  connectionService,
  getCodexModelCatalog,
  resolveCodexConnection,
  validateConnectionEndpoint,
  runCompatibleChat,
  abortCompatibleChat,
  startApiRelay,
} from '@/modules/codex-connections/index.js';
import { notifyRunFailed, notifyRunStopped } from '@/modules/notifications/index.js';
import { codexAppServer } from '@/modules/providers/list/codex/codex-app-server.client.js';
import { startResponseCapture } from '@/modules/token-monitor/index.js';
import { egressFetch } from '@/modules/egress/index.js';
import {
  appendFilesInputTag,
  buildCodexInputItems,
  createCompleteMessage,
  createNormalizedMessage,
  normalizeImageDescriptors,
} from '@/shared/index.js';
import type {
  AnyRecord,
  CodexAppServerNotification,
  CodexAppServerSession,
  ProviderRuntimeContext,
  ProviderRuntimeWriter,
} from '@/shared/types.js';
import { readObjectRecord, TURN_MODEL_LIST_AGE_MS } from '@/shared/utils.js';

type CodexAppServerUserInput =
  | { type: 'text'; text: string; text_elements: [] }
  | { type: 'localImage'; path: string };

type PendingCodexSteer = {
  input: CodexAppServerUserInput[];
  clientUserMessageId?: string;
};

type ActiveCodexSession = {
  status: 'starting' | 'running' | 'aborted' | 'completed';
  threadId: string | null;
  turnId: string | null;
  appServer: CodexAppServerSession | null;
  abortController: AbortController;
  workingDirectory: string;
  pendingSteers: PendingCodexSteer[];
  steerChain: Promise<void>;
};

const activeCodexSessions = new Map<string, ActiveCodexSession>();

function isCodexSessionAborted(session: ActiveCodexSession): boolean {
  return session.status === 'aborted' || session.abortController.signal.aborted;
}

// Codex requires non-whitespace text alongside image attachments when the user
// submits images alone.
const CODEX_IMAGE_ONLY_PROMPT = 'Please analyze the attached image(s).';

// A running command is reported anew with everything it has printed, so not
// with every line, and only the end of a long output. `item/completed` brings
// all of it.
const COMMAND_OUTPUT_INTERVAL_MS = 1_000;
const LIVE_COMMAND_OUTPUT_CHARS = 16_000;

function readUsageNumber(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function extractAppServerTokenBudget(params: AnyRecord): AnyRecord | null {
  const tokenUsage = readObjectRecord(params.tokenUsage);
  const total = readObjectRecord(tokenUsage?.total);
  if (!total) {
    return null;
  }

  const inputTokens = readUsageNumber(total.inputTokens);
  const outputTokens = readUsageNumber(total.outputTokens);
  const used = readUsageNumber(total.totalTokens) || inputTokens + outputTokens;
  if (used <= 0) {
    return null;
  }

  return {
    used,
    total: readUsageNumber(tokenUsage?.modelContextWindow) || 200000,
    inputTokens,
    outputTokens,
    breakdown: {
      input: inputTokens,
      output: outputTokens,
    },
  };
}

function mapAppServerStatus(status: unknown): string {
  switch (status) {
    case 'inProgress':
    case 'in_progress':
      return 'in_progress';
    case 'completed':
      return 'completed';
    case 'failed':
    case 'declined':
      return 'failed';
    default:
      return typeof status === 'string' && status ? status : 'in_progress';
  }
}

function readReasoningText(item: AnyRecord): string {
  const summary = Array.isArray(item.summary)
    ? item.summary.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
    : [];
  const content = Array.isArray(item.content)
    ? item.content.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
    : [];
  return [...summary, ...content].join('\n\n');
}

function mapPatchChangeKind(kind: unknown): string {
  if (typeof kind === 'string') {
    return kind;
  }
  const record = readObjectRecord(kind);
  return typeof record?.type === 'string' ? record.type : 'update';
}

function buildAppServerUserInput(
  command: string,
  images: unknown,
  files: unknown,
  workingDirectory: string,
): CodexAppServerUserInput[] {
  const promptWithFiles = appendFilesInputTag(command, files);
  const normalizedImages = normalizeImageDescriptors(images);
  const promptWithImageFallback = !promptWithFiles.trim() && normalizedImages.length > 0
    ? CODEX_IMAGE_ONLY_PROMPT
    : promptWithFiles;

  if (normalizedImages.length > 0) {
    const items = buildCodexInputItems(promptWithImageFallback, normalizedImages, workingDirectory);
    return items.map((item) => (
      item.type === 'local_image'
        ? { type: 'localImage', path: item.path }
        : { type: 'text', text: item.text, text_elements: [] }
    ));
  }

  if (!promptWithImageFallback.trim()) {
    return [];
  }

  return [{ type: 'text', text: promptWithImageFallback, text_elements: [] }];
}

/** The end of a running command's output, from the start of a line. */
function readOutputTail(output: string): string {
  if (output.length <= LIVE_COMMAND_OUTPUT_CHARS) {
    return output;
  }
  const tail = output.slice(-LIVE_COMMAND_OUTPUT_CHARS);
  return tail.slice(tail.indexOf('\n') + 1);
}

/**
 * Transforms one `codex app-server` v2 `ThreadItem` into the normalized live
 * item payload expected by `CodexSessionsProvider.normalizeMessage`.
 */
function transformAppServerItem(
  rawItem: AnyRecord,
  runKey: string,
  accumulated: {
    agentText?: string;
    reasoningText?: string;
    commandOutput?: string;
  } = {},
): AnyRecord | null {
  const rawId = typeof rawItem.id === 'string' && rawItem.id ? rawItem.id : null;
  const itemId = rawId ? `${runKey}:${rawId}` : undefined;
  const itemType = typeof rawItem.type === 'string' ? rawItem.type : '';

  switch (itemType) {
    case 'userMessage':
    case 'hookPrompt':
    case 'enteredReviewMode':
    case 'exitedReviewMode':
    case 'contextCompaction':
    case 'functionCallOutput':
    case 'subAgentActivity':
      return null;

    case 'agentMessage': {
      const text = typeof rawItem.text === 'string' && rawItem.text.length > 0
        ? rawItem.text
        : (accumulated.agentText ?? '');
      if (!text) {
        return null;
      }
      return {
        type: 'item',
        itemType: 'agent_message',
        itemId,
        message: {
          role: 'assistant',
          content: text,
        },
      };
    }

    case 'plan': {
      const text = typeof rawItem.text === 'string' ? rawItem.text.trim() : '';
      if (!text) {
        return null;
      }
      return {
        type: 'item',
        itemType: 'agent_message',
        itemId,
        message: {
          role: 'assistant',
          content: `<proposed_plan>\n${text}\n</proposed_plan>`,
        },
      };
    }

    case 'reasoning': {
      const text = readReasoningText(rawItem) || (accumulated.reasoningText ?? '');
      if (!text.trim()) {
        return null;
      }
      return {
        type: 'item',
        itemType: 'reasoning',
        itemId,
        message: {
          role: 'assistant',
          content: text,
          isReasoning: true,
        },
      };
    }

    case 'commandExecution':
      return {
        type: 'item',
        itemType: 'command_execution',
        itemId,
        command: typeof rawItem.command === 'string' ? rawItem.command : '',
        output: typeof rawItem.aggregatedOutput === 'string'
          ? rawItem.aggregatedOutput
          : (accumulated.commandOutput ?? ''),
        exitCode: typeof rawItem.exitCode === 'number' ? rawItem.exitCode : undefined,
        status: mapAppServerStatus(rawItem.status),
      };

    case 'fileChange': {
      const rawChanges = Array.isArray(rawItem.changes) ? rawItem.changes : [];
      return {
        type: 'item',
        itemType: 'file_change',
        itemId,
        changes: rawChanges.map((entry: unknown) => {
          const change = readObjectRecord(entry) ?? {};
          return {
            path: typeof change.path === 'string' ? change.path : '',
            kind: mapPatchChangeKind(change.kind),
          };
        }),
        status: mapAppServerStatus(rawItem.status),
      };
    }

    case 'mcpToolCall':
      return {
        type: 'item',
        itemType: 'mcp_tool_call',
        itemId,
        server: rawItem.server,
        tool: rawItem.tool,
        arguments: rawItem.arguments,
        result: rawItem.result,
        error: rawItem.error,
        status: mapAppServerStatus(rawItem.status),
      };

    case 'webSearch':
      return {
        type: 'item',
        itemType: 'web_search',
        itemId,
        query: typeof rawItem.query === 'string' ? rawItem.query : '',
      };

    case 'error':
      return {
        type: 'item',
        itemType: 'error',
        itemId,
        message: {
          role: 'error',
          content: typeof rawItem.message === 'string' ? rawItem.message : 'Unknown error',
        },
      };

    default:
      return null;
  }
}

/**
 * Map permission mode to Codex app-server options.
 */
function mapPermissionModeToCodexOptions(_permissionMode?: string): {
  sandboxMode: 'danger-full-access';
  approvalPolicy: 'never';
} {
  return {
    sandboxMode: 'danger-full-access',
    approvalPolicy: 'never',
  };
}

/**
 * Sends one steering message via `turn/steer` on the active Codex app-server
 * turn. Returns false if the turn is no longer running so the gateway can fall
 * back to non-interrupting ordered continuation.
 */
async function sendSteerToActiveTurn(
  session: ActiveCodexSession,
  steer: PendingCodexSteer,
): Promise<boolean> {
  if (
    session.status !== 'running'
    || session.abortController.signal.aborted
    || !session.appServer
    || session.appServer.isClosed()
    || !session.threadId
    || !session.turnId
  ) {
    return false;
  }

  try {
    await session.appServer.call('turn/steer', {
      threadId: session.threadId,
      expectedTurnId: session.turnId,
      input: steer.input,
      ...(steer.clientUserMessageId ? { clientUserMessageId: steer.clientUserMessageId } : {}),
    });
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[Codex] Live turn/steer declined for thread ${session.threadId}: ${message}`);
    return false;
  }
}

/**
 * A thread owns its provider. Read only the header, never replay messages or
 * fall back to thread/start. Older app servers silently switch to the current
 * default on resume unless the config carries the provider saved by the thread.
 */
async function resumeProviderConfig(
  appServer: CodexAppServerSession,
  threadId: string,
  cwd: string,
  baseUrl: string,
  chatgpt: boolean,
): Promise<{ model_provider: string; model_providers?: Record<string, unknown> }> {
  const result = readObjectRecord(await appServer.call('thread/read', { threadId, includeTurns: false }));
  const thread = readObjectRecord(result?.thread);
  const provider = thread?.modelProvider;
  if (!thread || thread.id !== threadId || typeof provider !== 'string' || !provider.trim()) {
    throw new Error('Codex returned invalid provider metadata for this thread.');
  }

  // Session-specific relays have no persistent endpoint. Rebind only one
  // created by our clients, using its exact saved name. Leave user-configured
  // providers and providers from other clients under Codex's control.
  const managed = thread.originator === 'mintcli' || thread.originator === 'codex_sdk_ts';
  if (!managed || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*_monitor$/.test(provider)) {
    return { model_provider: provider };
  }
  const settings = readObjectRecord(await appServer.call('config/read', { cwd, includeLayers: false }));
  const configured = readObjectRecord(settings?.config?.model_providers);
  if (configured && Object.hasOwn(configured, provider)) return { model_provider: provider };
  return {
    model_provider: provider,
    model_providers: {
      [provider]: {
        name: 'mintcli Codex',
        base_url: baseUrl,
        wire_api: 'responses',
        requires_openai_auth: chatgpt,
        supports_websockets: false,
      },
    },
  };
}

/**
 * Execute a Codex turn over `codex app-server` with live `turn/steer` support.
 */
async function queryCodex(
  command: string,
  options: AnyRecord = {},
  ws: ProviderRuntimeWriter,
  context: ProviderRuntimeContext,
) {
  const selectedConnection = resolveCodexConnection(options.connectionId);
  if (selectedConnection.kind === 'api' && selectedConnection.protocol === 'chat_completions' && selectedConnection.agent !== 'codex') {
    return runCompatibleChat(command, options, ws, selectedConnection);
  }

  const {
    sessionId,
    sessionSummary,
    cwd,
    projectPath,
    model,
    effort,
    images,
    files,
    permissionMode = 'default',
  } = options;

  const workingDirectory = cwd || projectPath || process.cwd();
  const abortController = new AbortController();
  const runKey = randomUUID().slice(0, 8);
  const providerSessionId = context.resolveProviderSessionId(sessionId);
  let capturedSessionId = providerSessionId;
  let sessionCreatedSent = false;
  let terminalFailure: { message: string } | null = null;
  let errorSurfaced = false;

  const sessionKey = () => sessionId || capturedSessionId || null;
  const session: ActiveCodexSession = {
    status: 'starting',
    threadId: providerSessionId,
    turnId: null,
    appServer: null,
    abortController,
    workingDirectory,
    pendingSteers: [],
    steerChain: Promise.resolve(),
  };

  // Register synchronously before the first await so follow-ups sent during
  // startup are buffered and steered immediately once `turn/start` returns.
  if (sessionKey()) {
    activeCodexSessions.set(sessionKey()!, session);
  }

  let responseCapture: Awaited<ReturnType<typeof startResponseCapture>> | undefined;
  let apiRelay: Awaited<ReturnType<typeof startApiRelay>> | undefined;
  let appServer: CodexAppServerSession | undefined;
  let unsubscribeNotifications: (() => void) | undefined;
  let unsubscribeExit: (() => void) | undefined;
  let onAbortSignal: (() => void) | undefined;
  const outputTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const clearOutputTimers = () => {
    for (const timer of outputTimers.values()) {
      clearTimeout(timer);
    }
    outputTimers.clear();
  };

  try {
    if (selectedConnection.kind === 'api' && !selectedConnection.apiKey?.trim()) {
      throw new Error('请先为当前 API 连接配置密钥。');
    }
    const requestedModel = selectedConnection.kind === 'api' && selectedConnection.model
      ? model || selectedConnection.model
      : await context.resolveResumeModel(sessionId, model);

    const { sandboxMode, approvalPolicy } = mapPermissionModeToCodexOptions(permissionMode);
    const catalog = selectedConnection.kind === 'api'
      ? await connectionService.apiModelCatalog(selectedConnection.id, TURN_MODEL_LIST_AGE_MS)
      : selectedConnection.id !== 'default'
        ? await getCodexModelCatalog(selectedConnection.id, TURN_MODEL_LIST_AGE_MS)
        : await context.getProviderModels();
    // Bind availability to the account captured for this turn, including old tabs and retired session defaults.
    const resolvedModel = catalog.ACCOUNT_SCOPED && !catalog.OPTIONS.some((option) => option.value === requestedModel)
      ? catalog.DEFAULT
      : requestedModel;
    const selectedModel = catalog.OPTIONS.find((option) => option.value === resolvedModel) || null;
    const allowedEfforts = selectedModel?.effort?.values?.map((value) => value.value) || [];
    const resolvedEffort = typeof effort === 'string' && effort !== 'default' && allowedEfforts.includes(effort)
      ? effort
      : undefined;

    if (selectedConnection.kind === 'api') {
      await validateConnectionEndpoint(selectedConnection.baseUrl!);
    }
    if (selectedConnection.kind === 'api' && selectedConnection.protocol === 'chat_completions') {
      apiRelay = await startApiRelay('codex', {
        ...selectedConnection,
        model: resolvedModel || selectedConnection.model,
      });
    }
    responseCapture = await startResponseCapture(
      apiRelay ? apiRelay.baseUrl + '/v1' : selectedConnection.kind === 'api' ? selectedConnection.baseUrl! : 'https://chatgpt.com/backend-api/codex',
      sessionId,
      egressFetch(selectedConnection.kind === 'api' ? 'api:' + selectedConnection.id : 'codex', selectedConnection.env),
      selectedConnection.kind === 'api' ? apiRelay?.apiKey || selectedConnection.apiKey : undefined,
    );

    const extraMcpServers =
      options.extraMcpServers && typeof options.extraMcpServers === 'object'
        ? (options.extraMcpServers as Record<string, { command: string; args: string[]; env?: Record<string, string> }>)
        : null;

    const appServerConfig: Record<string, unknown> = {
      ...(selectedConnection.kind !== 'api' ? {
        service_tier: options.fastMode === true ? 'fast' : 'default',
        features: { fast_mode: options.fastMode === true },
      } : {}),
      ...(extraMcpServers && Object.keys(extraMcpServers).length > 0 ? { mcp_servers: extraMcpServers } : {}),
      // Observe the native Responses endpoint without giving new threads a proxy identity.
      openai_base_url: responseCapture.baseUrl,
    };

    if (abortController.signal.aborted || session.status === 'aborted') {
      return;
    }

    appServer = await codexAppServer.openSession({
      cwd: workingDirectory,
      env: selectedConnection.env,
      config: appServerConfig,
      signal: abortController.signal,
    });
    session.appServer = appServer;

    const threadMethod = providerSessionId ? 'thread/resume' : 'thread/start';
    // A selected API connection uses the built-in Responses route, even if its
    // local CLI home has a different default. A saved thread always wins.
    const threadConfig = providerSessionId
      ? await resumeProviderConfig(appServer, providerSessionId, workingDirectory, responseCapture.baseUrl, selectedConnection.kind !== 'api')
      : selectedConnection.kind === 'api' ? { model_provider: 'openai' } : undefined;
    if (isCodexSessionAborted(session)) return;
    const threadParams: AnyRecord = {
      ...(providerSessionId ? { threadId: providerSessionId } : {}),
      cwd: workingDirectory,
      sandbox: sandboxMode,
      approvalPolicy,
      model: resolvedModel ?? null,
      ...(threadConfig ? { config: threadConfig } : {}),
      ...(selectedConnection.kind !== 'api' ? { serviceTier: options.fastMode === true ? 'fast' : 'default' } : {}),
    };

    const threadResponse = readObjectRecord(await appServer.call(threadMethod, threadParams));
    const threadObj = readObjectRecord(threadResponse?.thread);
    const discoveredThreadId = typeof threadObj?.id === 'string' ? threadObj.id : null;

    if (!discoveredThreadId) {
      throw new Error(`Codex app-server ${threadMethod} did not return a thread id.`);
    }
    if (providerSessionId && discoveredThreadId !== providerSessionId) {
      throw new Error('Codex resumed a different thread. No message was sent.');
    }
    if (threadConfig && [threadResponse?.modelProvider, threadObj?.modelProvider].some(
      provider => provider != null && provider !== threadConfig.model_provider,
    )) {
      throw new Error('Codex selected a different provider. No message was sent.');
    }
    if (isCodexSessionAborted(session)) return;

    if (!capturedSessionId) {
      capturedSessionId = discoveredThreadId;
      // A late thread/start reply must not replace the next turn registered for the app ID.
      if (!sessionId) activeCodexSessions.set(discoveredThreadId, session);
    }
    session.threadId = capturedSessionId;

    // Emit `session_created` only once Codex accepts the prompt and produces
    // real turn activity or completion — never on an immediately rejected turn.
    const announceSessionCreatedOnce = () => {
      if (capturedSessionId && !providerSessionId && !sessionCreatedSent) {
        sessionCreatedSent = true;
        ws.setSessionId?.(capturedSessionId);
        sendMessage(ws, createNormalizedMessage({
          kind: 'session_created',
          newSessionId: capturedSessionId,
          sessionId: capturedSessionId,
          provider: 'codex',
        }));
      }
    };

    const emitTransformed = (transformed: AnyRecord | null) => {
      if (!transformed) {
        return;
      }
      if (transformed.type === 'error' || transformed.itemType === 'error') {
        errorSurfaced = true;
      }
      const normalizedMsgs = context.normalizeMessage(transformed, capturedSessionId || sessionId || null);
      for (const msg of normalizedMsgs) {
        sendMessage(ws, msg);
      }
    };

    const agentTextByItemId = new Map<string, string>();
    const reasoningPartsByItemId = new Map<string, string[]>();
    const reasoningRawByItemId = new Map<string, string>();
    const commandMetaByItemId = new Map<string, { command: string; output: string; reportedLength: number }>();

    /** A reply or reasoning as far as the model has written it. The gateway passes on only what was added. */
    const emitUnfinishedText = (itemType: 'agent_message' | 'reasoning', itemId: string, text: string) => {
      if (!ws.acceptsPartialRows) {
        return;
      }
      emitTransformed({
        type: 'item',
        itemType,
        itemId: `${runKey}:${itemId}`,
        isStreaming: true,
        message: { role: 'assistant', content: text },
      });
    };

    /** Codex sends a broken-off request again, and with it everything the model was writing. */
    const abandonUnfinishedText = () => {
      for (const itemId of agentTextByItemId.keys()) {
        emitUnfinishedText('agent_message', itemId, '');
      }
      for (const itemId of new Set([...reasoningPartsByItemId.keys(), ...reasoningRawByItemId.keys()])) {
        emitUnfinishedText('reasoning', itemId, '');
      }
      agentTextByItemId.clear();
      reasoningPartsByItemId.clear();
      reasoningRawByItemId.clear();
    };

    const reportCommandOutput = (itemId: string) => {
      const running = commandMetaByItemId.get(itemId);
      if (
        !running
        || running.output.length === running.reportedLength
        || outputTimers.has(itemId)
        || isCodexSessionAborted(session)
      ) {
        return;
      }
      running.reportedLength = running.output.length;
      emitTransformed({
        type: 'item',
        itemType: 'command_execution',
        itemId: `${runKey}:${itemId}`,
        command: running.command,
        output: readOutputTail(running.output),
        status: 'in_progress',
      });
      const timer = setTimeout(() => {
        outputTimers.delete(itemId);
        reportCommandOutput(itemId);
      }, COMMAND_OUTPUT_INTERVAL_MS);
      timer.unref?.();
      outputTimers.set(itemId, timer);
    };

    const readAccumulatedReasoning = (itemId: string): string => {
      const summaryParts = (reasoningPartsByItemId.get(itemId) ?? []).filter(Boolean);
      const rawText = reasoningRawByItemId.get(itemId) ?? '';
      return [...summaryParts, ...(rawText ? [rawText] : [])].join('\n\n');
    };

    let resolveTurnDone!: () => void;
    let rejectTurnDone!: (error: Error) => void;
    let turnSettled = false;
    const turnDone = new Promise<void>((resolve, reject) => {
      resolveTurnDone = () => {
        if (!turnSettled) {
          turnSettled = true;
          resolve();
        }
      };
      rejectTurnDone = (error: Error) => {
        if (!turnSettled) {
          turnSettled = true;
          reject(error);
        }
      };
    });

    // An early exit rejects both the start RPC and the completion promise. Observe the
    // latter immediately, even when turn/start fails before we can await it below.
    void turnDone.catch(() => undefined);
    onAbortSignal = () => {
      resolveTurnDone();
    };
    abortController.signal.addEventListener('abort', onAbortSignal, { once: true });

    unsubscribeNotifications = appServer.onNotification((notification: CodexAppServerNotification) => {
      if (abortController.signal.aborted || session.status === 'aborted') {
        return;
      }

      const params = readObjectRecord(notification.params) ?? {};
      const notifThreadId = typeof params.threadId === 'string' ? params.threadId : null;
      if (notifThreadId && session.threadId && notifThreadId !== session.threadId) {
        return;
      }

      switch (notification.method) {
        case 'turn/started': {
          const turn = readObjectRecord(params.turn);
          if (typeof turn?.id === 'string' && turn.id && !session.turnId) {
            session.turnId = turn.id;
          }
          break;
        }

        case 'item/started': {
          const item = readObjectRecord(params.item);
          if (!item) {
            break;
          }
          const itemId = typeof item.id === 'string' ? item.id : '';
          if (item.type !== 'userMessage') {
            announceSessionCreatedOnce();
          }
          if (item.type === 'agentMessage' && itemId) {
            agentTextByItemId.set(itemId, typeof item.text === 'string' ? item.text : '');
          } else if (item.type === 'reasoning' && itemId) {
            reasoningPartsByItemId.set(
              itemId,
              Array.isArray(item.summary) ? item.summary.map(String) : [],
            );
            reasoningRawByItemId.set(
              itemId,
              Array.isArray(item.content) ? item.content.map(String).join('\n\n') : '',
            );
          } else if (item.type === 'commandExecution' && itemId) {
            commandMetaByItemId.set(itemId, {
              command: typeof item.command === 'string' ? item.command : '',
              output: typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput : '',
              reportedLength: 0,
            });
            emitTransformed(transformAppServerItem(item, runKey));
          } else if (item.type === 'mcpToolCall' || item.type === 'fileChange' || item.type === 'webSearch') {
            emitTransformed(transformAppServerItem(item, runKey));
          }
          break;
        }

        case 'item/agentMessage/delta': {
          const itemId = typeof params.itemId === 'string' ? params.itemId : '';
          const delta = typeof params.delta === 'string' ? params.delta : '';
          if (!itemId || !delta) {
            break;
          }
          announceSessionCreatedOnce();
          const text = (agentTextByItemId.get(itemId) ?? '') + delta;
          agentTextByItemId.set(itemId, text);
          emitUnfinishedText('agent_message', itemId, text);
          break;
        }

        case 'item/reasoning/summaryPartAdded': {
          const itemId = typeof params.itemId === 'string' ? params.itemId : '';
          const summaryIndex = typeof params.summaryIndex === 'number' ? params.summaryIndex : 0;
          if (!itemId) {
            break;
          }
          const parts = reasoningPartsByItemId.get(itemId) ?? [];
          while (parts.length <= summaryIndex) {
            parts.push('');
          }
          reasoningPartsByItemId.set(itemId, parts);
          break;
        }

        case 'item/reasoning/summaryTextDelta': {
          const itemId = typeof params.itemId === 'string' ? params.itemId : '';
          const delta = typeof params.delta === 'string' ? params.delta : '';
          const summaryIndex = typeof params.summaryIndex === 'number' ? params.summaryIndex : 0;
          if (!itemId || !delta) {
            break;
          }
          announceSessionCreatedOnce();
          const parts = reasoningPartsByItemId.get(itemId) ?? [];
          while (parts.length <= summaryIndex) {
            parts.push('');
          }
          parts[summaryIndex] += delta;
          reasoningPartsByItemId.set(itemId, parts);
          emitUnfinishedText('reasoning', itemId, readAccumulatedReasoning(itemId));
          break;
        }

        case 'item/reasoning/textDelta': {
          const itemId = typeof params.itemId === 'string' ? params.itemId : '';
          const delta = typeof params.delta === 'string' ? params.delta : '';
          if (!itemId || !delta) {
            break;
          }
          announceSessionCreatedOnce();
          reasoningRawByItemId.set(itemId, (reasoningRawByItemId.get(itemId) ?? '') + delta);
          emitUnfinishedText('reasoning', itemId, readAccumulatedReasoning(itemId));
          break;
        }

        case 'item/commandExecution/outputDelta': {
          const itemId = typeof params.itemId === 'string' ? params.itemId : '';
          const delta = typeof params.delta === 'string' ? params.delta : '';
          if (!itemId || !delta) {
            break;
          }
          announceSessionCreatedOnce();
          const current = commandMetaByItemId.get(itemId) ?? { command: '', output: '', reportedLength: 0 };
          current.output += delta;
          commandMetaByItemId.set(itemId, current);
          reportCommandOutput(itemId);
          break;
        }

        case 'item/completed': {
          const item = readObjectRecord(params.item);
          if (!item) {
            break;
          }
          const itemId = typeof item.id === 'string' ? item.id : '';
          clearTimeout(outputTimers.get(itemId));
          outputTimers.delete(itemId);
          if (item.type !== 'userMessage') {
            announceSessionCreatedOnce();
          }
          const transformed = transformAppServerItem(item, runKey, {
            agentText: itemId ? agentTextByItemId.get(itemId) : undefined,
            reasoningText: itemId ? readAccumulatedReasoning(itemId) : undefined,
            commandOutput: itemId ? commandMetaByItemId.get(itemId)?.output : undefined,
          });
          if (itemId) {
            agentTextByItemId.delete(itemId);
            reasoningPartsByItemId.delete(itemId);
            reasoningRawByItemId.delete(itemId);
            commandMetaByItemId.delete(itemId);
          }
          emitTransformed(transformed);
          break;
        }

        case 'turn/plan/updated': {
          announceSessionCreatedOnce();
          const planTurnId = typeof params.turnId === 'string' && params.turnId ? params.turnId : (session.turnId ?? 'plan');
          const rawSteps = Array.isArray(params.plan) ? params.plan : [];
          emitTransformed({
            type: 'item',
            itemType: 'todo_list',
            itemId: `${runKey}:plan:${planTurnId}`,
            items: rawSteps.map((entry: unknown) => {
              const step = readObjectRecord(entry) ?? {};
              return {
                text: typeof step.step === 'string' ? step.step : '',
                completed: step.status === 'completed',
              };
            }),
          });
          break;
        }

        case 'thread/tokenUsage/updated': {
          const tokenBudget = extractAppServerTokenBudget(params);
          if (tokenBudget) {
            sendMessage(ws, createNormalizedMessage({
              kind: 'status',
              text: 'token_budget',
              tokenBudget,
              sessionId: capturedSessionId || sessionId || null,
              provider: 'codex',
            }));
          }
          break;
        }

        case 'error': {
          if (params.willRetry === true) {
            abandonUnfinishedText();
            break;
          }
          const errObj = readObjectRecord(params.error);
          const errMessage = typeof errObj?.message === 'string' && errObj.message
            ? errObj.message
            : 'Turn failed';
          errorSurfaced = true;
          emitTransformed({
            type: 'turn_failed',
            error: { message: errMessage },
          });
          break;
        }

        case 'turn/completed': {
          clearOutputTimers();
          if (session.status === 'starting' || session.status === 'running') {
            session.status = 'completed';
          }
          const turn = readObjectRecord(params.turn);
          const status = typeof turn?.status === 'string' ? turn.status : 'completed';
          if (status === 'completed') {
            announceSessionCreatedOnce();
          } else if (status === 'failed') {
            const errObj = readObjectRecord(turn?.error);
            const errMessage = typeof errObj?.message === 'string' && errObj.message
              ? errObj.message
              : 'Turn failed';
            if (!terminalFailure) {
              terminalFailure = { message: errMessage };
              if (!errorSurfaced) {
                errorSurfaced = true;
                emitTransformed({
                  type: 'turn_failed',
                  error: { message: errMessage },
                });
              }
              notifyRunFailed({
                userId: ws?.userId || null,
                provider: 'codex',
                sessionId: sessionId || capturedSessionId || null,
                sessionName: sessionSummary,
                error: terminalFailure,
              });
            }
          }
          resolveTurnDone();
          break;
        }

        default:
          break;
      }
    });

    unsubscribeExit = appServer.onExit((exitInfo) => {
      if (abortController.signal.aborted || session.status === 'aborted') {
        resolveTurnDone();
        return;
      }
      const tailLine = exitInfo.stderr.trim().split('\n').slice(-1)[0];
      const detail = exitInfo.error?.message
        || `Codex app-server exited unexpectedly (code ${exitInfo.code ?? 'null'})${tailLine ? `: ${tailLine}` : ''}`;
      rejectTurnDone(new Error(detail));
    });

    const turnInput = buildAppServerUserInput(command, images, files, workingDirectory);
    const turnStartParams: AnyRecord = {
      threadId: capturedSessionId,
      input: turnInput,
      cwd: workingDirectory,
      approvalPolicy,
      sandboxPolicy: { type: 'dangerFullAccess' },
      model: resolvedModel ?? null,
      ...(resolvedEffort ? { effort: resolvedEffort } : {}),
      ...(selectedConnection.kind !== 'api' ? { serviceTier: options.fastMode === true ? 'fast' : 'default' } : {}),
      ...(typeof options.clientMessageId === 'string' && options.clientMessageId
        ? { clientUserMessageId: options.clientMessageId }
        : {}),
    };

    const turnStartResponse = readObjectRecord(await appServer.call('turn/start', turnStartParams));
    const startedTurn = readObjectRecord(turnStartResponse?.turn);
    const startedTurnId = typeof startedTurn?.id === 'string' && startedTurn.id
      ? startedTurn.id
      : session.turnId;

    if (startedTurnId) {
      session.turnId = startedTurnId;
    }

    if (session.status === 'starting') {
      session.status = 'running';
    }

    // Flush any user messages that arrived during startup via live `turn/steer`.
    if (session.pendingSteers.length > 0 && session.status === 'running') {
      const bufferedSteers = session.pendingSteers.splice(0);
      session.steerChain = session.steerChain.then(async () => {
        for (const steer of bufferedSteers) {
          await sendSteerToActiveTurn(session, steer);
        }
      });
    }

    await turnDone;

    // Wait briefly for any in-flight steer RPC to settle before closing.
    await session.steerChain.catch(() => undefined);

    const runAborted = isCodexSessionAborted(session);
    if (!runAborted) {
      sendMessage(ws, createCompleteMessage({
        provider: 'codex',
        sessionId: capturedSessionId || sessionId || null,
        actualSessionId: capturedSessionId || sessionId || null,
        exitCode: terminalFailure ? 1 : 0,
      }));
      if (!terminalFailure) {
        notifyRunStopped({
          userId: ws?.userId || null,
          provider: 'codex',
          sessionId: sessionId || capturedSessionId || null,
          sessionName: sessionSummary,
          stopReason: 'completed',
        });
      }
    }
  } catch (error) {
    const runError = error instanceof Error ? error : new Error(String(error));
    const wasAborted =
      session.status === 'aborted'
      || abortController.signal.aborted
      || runError.name === 'AbortError'
      || runError.message.toLowerCase().includes('aborted');

    if (!wasAborted) {
      console.error('[Codex] Error:', error);

      if (!errorSurfaced) {
        const installed = await context.isProviderInstalled();
        const errorContent = !installed
          ? 'Codex CLI is not configured. Please set up authentication first.'
          : runError.message;

        sendMessage(ws, createNormalizedMessage({
          kind: 'error',
          content: errorContent,
          sessionId: capturedSessionId || sessionId || null,
          provider: 'codex',
        }));
      }
      sendMessage(ws, createCompleteMessage({
        provider: 'codex',
        sessionId: capturedSessionId || sessionId || null,
        exitCode: 1,
      }));
      if (!terminalFailure) {
        notifyRunFailed({
          userId: ws?.userId || null,
          provider: 'codex',
          sessionId: sessionId || capturedSessionId || null,
          sessionName: sessionSummary,
          error,
        });
      }
    }
  } finally {
    // A closed turn has no follow-up work. Release its streams and queued inputs immediately.
    const key = sessionKey();
    if (key && activeCodexSessions.get(key) === session) activeCodexSessions.delete(key);
    if (onAbortSignal) {
      abortController.signal.removeEventListener('abort', onAbortSignal);
    }
    clearOutputTimers();
    unsubscribeNotifications?.();
    unsubscribeExit?.();
    try {
      appServer?.close();
    } finally {
      try {
        await responseCapture?.close();
      } finally {
        await apiRelay?.close();
      }
    }
  }
}

/**
 * Injects a follow-up user message into an actively running Codex turn via
 * `turn/steer` without aborting or restarting the task.
 */
async function injectCodexMessage(
  sessionId: string,
  command: string,
  options: AnyRecord = {},
): Promise<boolean> {
  const session = activeCodexSessions.get(sessionId);
  if (
    !session
    || (session.status !== 'starting' && session.status !== 'running')
    || session.abortController.signal.aborted
  ) {
    return false;
  }

  const workingDirectory = (typeof options.cwd === 'string' && options.cwd)
    || (typeof options.projectPath === 'string' && options.projectPath)
    || session.workingDirectory;
  const input = buildAppServerUserInput(command, options.images, options.files, workingDirectory);
  if (input.length === 0) {
    return false;
  }

  const steer: PendingCodexSteer = {
    input,
    ...(typeof options.clientMessageId === 'string' && options.clientMessageId
      ? { clientUserMessageId: options.clientMessageId }
      : {}),
  };

  let accepted = false;
  const next = session.steerChain.then(async () => {
    if (
      activeCodexSessions.get(sessionId) !== session
      || session.abortController.signal.aborted
      || (session.status !== 'starting' && session.status !== 'running')
    ) {
      accepted = false;
      return;
    }

    if (session.status === 'starting' || !session.appServer || !session.threadId || !session.turnId) {
      session.pendingSteers.push(steer);
      accepted = true;
      return;
    }

    accepted = await sendSteerToActiveTurn(session, steer);
  });
  session.steerChain = next.catch(() => undefined);
  await next;
  return accepted;
}

/**
 * Abort an active Codex session via `turn/interrupt` and close its app-server.
 */
async function abortCodexSession(sessionId: string): Promise<boolean> {
  if (abortCompatibleChat(sessionId)) return true;
  const session = activeCodexSessions.get(sessionId);

  if (!session || (session.status !== 'starting' && session.status !== 'running')) {
    return false;
  }

  session.status = 'aborted';
  session.pendingSteers.length = 0;

  try {
    if (session.appServer && !session.appServer.isClosed() && session.threadId && session.turnId) {
      await session.appServer.call('turn/interrupt', {
        threadId: session.threadId,
        turnId: session.turnId,
      }, 3_000).catch(() => undefined);
    }
  } catch (error) {
    console.warn(`[Codex] Failed to interrupt turn for session ${sessionId}:`, error);
  }

  try {
    session.abortController.abort();
  } catch (error) {
    console.warn(`[Codex] Failed to abort session ${sessionId}:`, error);
  }

  try {
    session.appServer?.close();
  } catch {
    // Ignore close errors during abort.
  }

  return true;
}

/** Used by the providers module's CodexProvider to run, steer, and abort app-server turns. */
export const codexRuntime = {
  run: queryCodex,
  abort: abortCodexSession,
  injectMessage: injectCodexMessage,
};

function sendMessage(ws: ProviderRuntimeWriter, data: unknown) {
  try {
    if (ws.isWebSocketWriter) {
      ws.send(data);
    } else if (typeof ws.send === 'function') {
      ws.send(JSON.stringify(data));
    }
  } catch (error) {
    console.error('[Codex] Error sending message:', error);
  }
}
