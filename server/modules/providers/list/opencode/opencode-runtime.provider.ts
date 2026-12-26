import type { ChildProcess } from 'node:child_process';
import fsSync from 'node:fs';

import Database from 'better-sqlite3';
import crossSpawn from 'cross-spawn';

import { egressEnvironment } from '@/modules/egress/index.js';
import { notifyRunFailed, notifyRunStopped } from '@/modules/notifications/index.js';
import {
  appendFilesInputTag,
  appendImagesInputTag,
  normalizeAttachmentDescriptors,
} from '@/shared/image-attachments.js';
import type {
  AnyRecord,
  ProviderModelsDefinition,
  ProviderRuntimeContext,
  ProviderRuntimeWriter,
} from '@/shared/types.js';
import {
  createCompleteMessage,
  createNormalizedMessage,
  getOpenCodeDatabasePath,
  readObjectRecord,
  stripAnsiSequences,
} from '@/shared/utils.js';

// cross-spawn resolves .cmd shims/PATHEXT on Windows and delegates to
// child_process.spawn everywhere else.
const spawnFunction = crossSpawn;

const SERVER_READY_TIMEOUT_MS = 15_000;
const SERVER_URL_RE = /https?:\/\/127\.0\.0\.1:\d+/;

type OpenCodeModelSpec = {
  providerID: string;
  modelID: string;
};

type ActiveOpenCodeSession = {
  status: 'starting' | 'running' | 'aborted' | 'completed';
  baseUrl: string | null;
  providerSessionId: string | null;
  workingDir: string;
  model: OpenCodeModelSpec | undefined;
  agent: string | undefined;
  variant: string | undefined;
  child: ChildProcess | null;
  abortController: AbortController;
  pendingInjections: string[];
  injectChain: Promise<void>;
  inFlightInjections: number;
  awaitingInjectedActivity: boolean;
};

const activeOpenCodeSessions = new Map<string, ActiveOpenCodeSession>();

function isOpenCodeSessionAborted(session: ActiveOpenCodeSession): boolean {
  return session.status === 'aborted' || session.abortController.signal.aborted;
}

/**
 * Maps the UI permission mode onto OpenCode's non-interactive controls.
 *
 * OpenCode has no single "permission mode" flag; each mode uses a different
 * lever of the `opencode` CLI (verified against v1.17–v1.19):
 * - plan              → the built-in read-only `plan` agent (`--agent plan` / `agent: 'plan'`).
 * - bypassPermissions → `--auto` (or `OPENCODE_PERMISSION={"*":"allow"}` under `opencode serve`),
 *                       auto-approving permissions that are not explicitly denied.
 * - acceptEdits       → the OPENCODE_PERMISSION env var (`{"edit":"allow"}`).
 * - default           → nothing; the user's opencode.json governs.
 *
 * Used by opencode-runtime tests and provider capabilities documentation.
 */
export function resolveOpenCodePermissionOptions(permissionMode?: string): {
  args: string[];
  env: Record<string, string>;
} {
  switch (permissionMode) {
    case 'plan':
      return { args: ['--agent', 'plan'], env: {} };
    case 'bypassPermissions':
      return { args: ['--auto'], env: {} };
    case 'acceptEdits':
      return { args: [], env: { OPENCODE_PERMISSION: JSON.stringify({ edit: 'allow' }) } };
    default:
      return { args: [], env: {} };
  }
}

function resolveOpenCodeEffort(
  model: string | undefined,
  effort: unknown,
  modelsDefinition: ProviderModelsDefinition | null,
): string | undefined {
  const selectedModel = modelsDefinition?.OPTIONS?.find((option) => option.value === model);
  const allowedEfforts = selectedModel?.effort?.values?.map((value) => value.value) || [];
  return typeof effort === 'string' && effort !== 'default' && allowedEfforts.includes(effort)
    ? effort
    : undefined;
}

function parseOpenCodeModelSpec(model: string | undefined): OpenCodeModelSpec | undefined {
  if (!model || typeof model !== 'string') {
    return undefined;
  }
  const slashIndex = model.indexOf('/');
  if (slashIndex <= 0 || slashIndex >= model.length - 1) {
    return undefined;
  }
  return {
    providerID: model.slice(0, slashIndex),
    modelID: model.slice(slashIndex + 1),
  };
}

function buildOpenCodePromptText(command: string, images: unknown, files: unknown): string {
  const hasAttachments =
    normalizeAttachmentDescriptors(images).length > 0
    || normalizeAttachmentDescriptors(files).length > 0;
  if (!command?.trim() && !hasAttachments) {
    return '';
  }
  return appendFilesInputTag(appendImagesInputTag(command?.trim() || '', images), files);
}

function buildServerUrl(baseUrl: string, pathname: string, workingDir: string): string {
  const separator = pathname.includes('?') ? '&' : '?';
  return `${baseUrl}${pathname}${separator}directory=${encodeURIComponent(workingDir)}`;
}

function readOpenCodeTokenUsage(sessionId: string | null) {
  const dbPath = getOpenCodeDatabasePath();
  if (!sessionId || !fsSync.existsSync(dbPath)) {
    return null;
  }

  let db: Database.Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const columns = db.prepare('PRAGMA table_info(session)').all() as Array<{ name: string }>;
    const columnNames = new Set(columns.map((column) => column.name));
    const requiredColumns = ['tokens_input', 'tokens_output', 'tokens_reasoning', 'tokens_cache_read', 'tokens_cache_write'];
    if (!requiredColumns.every((column) => columnNames.has(column))) {
      return null;
    }

    const row = db.prepare(`
      SELECT
        tokens_input AS inputTokens,
        tokens_output AS outputTokens,
        tokens_reasoning AS reasoningTokens,
        tokens_cache_read AS cacheReadTokens,
        tokens_cache_write AS cacheWriteTokens
      FROM session
      WHERE id = ?
    `).get(sessionId) as Record<string, unknown> | undefined;

    if (!row) {
      return null;
    }

    const inputTokens = Number(row.inputTokens || 0) + Number(row.cacheReadTokens || 0);
    const outputTokens = Number(row.outputTokens || 0);
    const used = Number(row.inputTokens || 0)
      + outputTokens
      + Number(row.reasoningTokens || 0)
      + Number(row.cacheReadTokens || 0)
      + Number(row.cacheWriteTokens || 0);
    if (used <= 0) {
      return null;
    }

    return {
      used,
      inputTokens,
      outputTokens,
      breakdown: {
        input: inputTokens,
        output: outputTokens,
      },
    };
  } catch {
    return null;
  } finally {
    if (db) {
      db.close();
    }
  }
}

function terminateChildProcess(child: ChildProcess | null): void {
  if (!child) {
    return;
  }
  try {
    child.stdout?.destroy();
    child.stderr?.destroy();
  } catch {
    // Ignore stream teardown errors.
  }
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  if (process.platform !== 'win32' && typeof child.pid === 'number' && child.pid > 0) {
    try {
      process.kill(-child.pid, 'SIGTERM');
      return;
    } catch {
      // Fall back to direct kill if the child is not a process group leader.
    }
  }
  try {
    child.kill('SIGTERM');
  } catch {
    // Process may already have exited.
  }
}

function startOpenCodeServer(
  workingDir: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<{ child: ChildProcess; baseUrl: string; getStderr: () => string }> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      const error = new Error('OpenCode startup was aborted');
      error.name = 'AbortError';
      reject(error);
      return;
    }

    const child = spawnFunction(
      'opencode',
      ['serve', '--port', '0', '--hostname', '127.0.0.1'],
      {
        cwd: workingDir,
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
        detached: process.platform !== 'win32',
      },
    );

    let settled = false;
    let outputBuffer = '';
    let stderrTail = '';

    const cleanupListeners = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    };

    const fail = (error: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanupListeners();
      terminateChildProcess(child);
      reject(error);
    };

    const checkForReadyUrl = (chunk: string) => {
      outputBuffer = (outputBuffer + chunk).slice(-4096);
      const match = SERVER_URL_RE.exec(outputBuffer);
      if (match && !settled) {
        settled = true;
        cleanupListeners();
        resolve({
          child,
          baseUrl: match[0],
          getStderr: () => stderrTail,
        });
      }
    };

    const onAbort = () => {
      const error = new Error('OpenCode startup was aborted');
      error.name = 'AbortError';
      fail(error);
    };

    const timer = setTimeout(() => {
      const tail = stripAnsiSequences(stderrTail).trim();
      fail(new Error(`OpenCode server did not become ready within ${SERVER_READY_TIMEOUT_MS}ms${tail ? `: ${tail}` : ''}`));
    }, SERVER_READY_TIMEOUT_MS);
    timer.unref?.();

    signal.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (data) => {
      checkForReadyUrl(data.toString());
    });

    child.stderr?.on('data', (data) => {
      const text = data.toString();
      stderrTail = (stderrTail + text).slice(-4000);
      checkForReadyUrl(text);
    });

    child.on('error', (error) => {
      fail(error);
    });

    child.on('close', (code) => {
      if (!settled) {
        const cleaned = stripAnsiSequences(stderrTail).trim();
        fail(new Error(cleaned || `OpenCode server exited before listening (code ${code ?? 'null'})`));
      }
    });
  });
}

async function postPromptAsync(
  session: ActiveOpenCodeSession,
  promptText: string,
  signal?: AbortSignal,
): Promise<boolean> {
  if (!session.baseUrl || !session.providerSessionId || !promptText.trim()) {
    return false;
  }

  const body: AnyRecord = {
    parts: [{ type: 'text', text: promptText }],
    ...(session.model ? { model: session.model } : {}),
    ...(session.agent ? { agent: session.agent } : {}),
    ...(session.variant ? { variant: session.variant } : {}),
  };

  const response = await fetch(
    buildServerUrl(session.baseUrl, `/session/${encodeURIComponent(session.providerSessionId)}/prompt_async`, session.workingDir),
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    },
  );
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`OpenCode prompt_async failed (${response.status})${detail ? `: ${detail.slice(0, 300)}` : ''}`);
  }
  return true;
}

/**
 * Runs an OpenCode turn over a local `opencode serve` instance so live SSE
 * events stream progressively AND mid-turn follow-up messages can be injected
 * via `POST /session/:id/prompt_async` without stopping or restarting the task.
 */
async function spawnOpenCode(
  command: string,
  options: AnyRecord = {},
  ws: ProviderRuntimeWriter,
  context: ProviderRuntimeContext,
): Promise<void> {
  const {
    sessionId,
    projectPath,
    cwd,
    model,
    effort,
    sessionSummary,
    images,
    files,
    permissionMode,
  } = options;

  const providerSessionId = context.resolveProviderSessionId(sessionId);
  const workingDir = cwd || projectPath || process.cwd();
  const processKey = sessionId || Date.now().toString();
  const abortController = new AbortController();

  const session: ActiveOpenCodeSession = {
    status: 'starting',
    baseUrl: null,
    providerSessionId,
    workingDir,
    model: undefined,
    agent: permissionMode === 'plan' ? 'plan' : undefined,
    variant: undefined,
    child: null,
    abortController,
    pendingInjections: [],
    injectChain: Promise.resolve(),
    inFlightInjections: 0,
    awaitingInjectedActivity: false,
  };

  // Register synchronously before the first await so follow-ups sent during
  // server startup are buffered and delivered immediately via `prompt_async`.
  activeOpenCodeSessions.set(processKey, session);

  let capturedSessionId = providerSessionId;
  let sessionCreatedSent = false;
  let completeSent = false;
  let terminalNotificationSent = false;
  let sawError = false;

  const notifyTerminalState = ({ code = null, error = null }: { code?: number | null; error?: unknown } = {}) => {
    if (terminalNotificationSent) {
      return;
    }
    terminalNotificationSent = true;
    const finalSessionId = sessionId || capturedSessionId || processKey;
    if (code === 0 && !error) {
      notifyRunStopped({
        userId: ws?.userId || null,
        provider: 'opencode',
        sessionId: finalSessionId,
        sessionName: sessionSummary,
        stopReason: 'completed',
      });
      return;
    }
    notifyRunFailed({
      userId: ws?.userId || null,
      provider: 'opencode',
      sessionId: finalSessionId,
      sessionName: sessionSummary,
      error: error || `OpenCode CLI exited with code ${code}`,
    });
  };

  const registerSession = (nextSessionId: string | null) => {
    if (!nextSessionId || capturedSessionId === nextSessionId) {
      return;
    }
    capturedSessionId = nextSessionId;
    session.providerSessionId = nextSessionId;
    if (!sessionId && processKey !== capturedSessionId) {
      activeOpenCodeSessions.delete(processKey);
      activeOpenCodeSessions.set(capturedSessionId, session);
    }
    if (ws.setSessionId && typeof ws.setSessionId === 'function') {
      ws.setSessionId(capturedSessionId);
    }
    if (!providerSessionId && !sessionCreatedSent) {
      sessionCreatedSent = true;
      ws.send(createNormalizedMessage({
        kind: 'session_created',
        newSessionId: capturedSessionId,
        sessionId: capturedSessionId,
        provider: 'opencode',
      }));
    }
  };

  let sseReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let serverChild: ChildProcess | null = null;

  try {
    const resolvedModel = await context.resolveResumeModel(sessionId, model);
    let effortModels: ProviderModelsDefinition | null = null;
    try {
      effortModels = await context.getProviderModels();
    } catch (error) {
      console.warn('[OpenCode] Unable to load provider models for effort validation:', error);
    }

    const resolvedEffort = resolveOpenCodeEffort(resolvedModel, effort, effortModels);
    session.model = parseOpenCodeModelSpec(resolvedModel);
    session.variant = resolvedEffort;

    const permissionOptions = resolveOpenCodePermissionOptions(permissionMode);
    const servePermissionEnv: Record<string, string> = { ...permissionOptions.env };
    if (permissionMode === 'bypassPermissions') {
      servePermissionEnv.OPENCODE_PERMISSION = JSON.stringify({ '*': 'allow' });
    }
    const extraEnv = options.extraEnv && typeof options.extraEnv === 'object'
      ? (options.extraEnv as Record<string, string>)
      : undefined;

    const serverEnv: NodeJS.ProcessEnv = {
      ...egressEnvironment('opencode'),
      ...servePermissionEnv,
      ...(extraEnv ?? {}),
    };

    const started = await startOpenCodeServer(workingDir, serverEnv, abortController.signal);
    serverChild = started.child;
    session.child = serverChild;
    session.baseUrl = started.baseUrl;

    if (abortController.signal.aborted || session.status === 'aborted') {
      return;
    }

    if (!capturedSessionId) {
      const createResponse = await fetch(
        buildServerUrl(started.baseUrl, '/session', workingDir),
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...(session.agent ? { agent: session.agent } : {}),
            ...(session.model ? {
              model: {
                providerID: session.model.providerID,
                id: session.model.modelID,
                ...(session.variant ? { variant: session.variant } : {}),
              },
            } : {}),
          }),
          signal: abortController.signal,
        },
      );
      if (!createResponse.ok) {
        const detail = await createResponse.text().catch(() => '');
        throw new Error(`OpenCode failed to create session (${createResponse.status})${detail ? `: ${detail.slice(0, 300)}` : ''}`);
      }
      const created = readObjectRecord(await createResponse.json());
      const newSessionId = typeof created?.id === 'string' ? created.id : null;
      if (!newSessionId) {
        throw new Error('OpenCode session creation returned no session id');
      }
      registerSession(newSessionId);
    }

    // Subscribe to the SSE event stream BEFORE posting the prompt so no early
    // deltas, tool events, or errors are missed.
    const sseResponse = await fetch(
      buildServerUrl(started.baseUrl, '/event', workingDir),
      {
        headers: { Accept: 'text/event-stream' },
        signal: abortController.signal,
      },
    );
    if (!sseResponse.ok || !sseResponse.body) {
      throw new Error(`OpenCode event stream failed (${sseResponse.status})`);
    }
    sseReader = sseResponse.body.getReader();

    const messageRoles = new Map<string, string>();
    const partTextByKey = new Map<string, string>();
    const partTypeByKey = new Map<string, string>();
    const partMetaByKey = new Map<string, { messageID: string; id: string }>();

    const emitNormalized = (rawEvent: AnyRecord) => {
      const targetSid = capturedSessionId || sessionId || null;
      const normalized = context.normalizeMessage(rawEvent, targetSid);
      for (const msg of normalized) {
        if (msg.isStreaming && !ws.acceptsPartialRows) {
          continue;
        }
        ws.send(msg);
      }
    };

    /** Text and reasoning as far as the model has written them. The gateway passes on only what was added. */
    const emitUnfinishedPart = (key: string, text: string) => {
      const type = partTypeByKey.get(key) === 'reasoning' ? 'reasoning' : 'text';
      emitNormalized({
        type,
        sessionID: capturedSessionId,
        part: { ...partMetaByKey.get(key), type, text, time: { start: Date.now() } },
      });
    };

    /** OpenCode sends a broken-off request again and starts new parts for it. The old ones never end. */
    const abandonUnfinishedParts = () => {
      for (const key of partTextByKey.keys()) {
        emitUnfinishedPart(key, '');
      }
      partTextByKey.clear();
    };

    let done = false;
    let promptSent = false;

    const handleSsePayload = (rawJson: string) => {
      if (!rawJson.trim()) {
        return;
      }
      let parsed: AnyRecord | null;
      try {
        parsed = readObjectRecord(JSON.parse(rawJson));
      } catch {
        return;
      }
      if (!parsed) {
        return;
      }
      // `/global/event` wraps in `{ payload }`; `/event` sends `{ type, properties }`.
      const event = readObjectRecord(parsed.payload) ?? parsed;
      const eventType = typeof event.type === 'string' ? event.type : '';
      const props = readObjectRecord(event.properties) ?? {};
      const eventSessionId = typeof props.sessionID === 'string'
        ? props.sessionID
        : (typeof readObjectRecord(props.part)?.sessionID === 'string'
          ? String(readObjectRecord(props.part)?.sessionID)
          : (typeof readObjectRecord(props.info)?.sessionID === 'string'
            ? String(readObjectRecord(props.info)?.sessionID)
            : null));

      if (eventSessionId && capturedSessionId && eventSessionId !== capturedSessionId) {
        return;
      }

      switch (eventType) {
        case 'message.updated': {
          const info = readObjectRecord(props.info);
          const msgId = typeof info?.id === 'string' ? info.id : null;
          const role = typeof info?.role === 'string' ? info.role : null;
          if (msgId && role) {
            messageRoles.set(msgId, role);
          }
          if (role === 'assistant') {
            session.awaitingInjectedActivity = false;
          }
          break;
        }

        case 'message.part.updated': {
          const part = readObjectRecord(props.part);
          if (!part) {
            break;
          }
          const msgId = typeof part.messageID === 'string' ? part.messageID : '';
          const partId = typeof part.id === 'string' ? part.id : '';
          const partType = typeof part.type === 'string' ? part.type : '';
          const key = msgId && partId ? `${msgId}_${partId}` : '';

          if (msgId && messageRoles.get(msgId) === 'user') {
            break;
          }
          if (key) {
            partTypeByKey.set(key, partType);
            partMetaByKey.set(key, { messageID: msgId, id: partId });
            if (readObjectRecord(part.time)?.end) {
              partTextByKey.delete(key);
            } else if (typeof part.text === 'string') {
              partTextByKey.set(key, part.text);
            }
          }

          session.awaitingInjectedActivity = false;

          if (partType === 'text') {
            emitNormalized({
              type: 'text',
              sessionID: capturedSessionId,
              part,
              time: props.time,
            });
          } else if (partType === 'reasoning') {
            emitNormalized({
              type: 'reasoning',
              sessionID: capturedSessionId,
              part,
              time: props.time,
            });
          } else if (partType === 'tool') {
            emitNormalized({
              type: 'tool_use',
              sessionID: capturedSessionId,
              part,
              time: props.time,
            });
          } else if (partType === 'step-finish') {
            emitNormalized({
              type: 'step_finish',
              sessionID: capturedSessionId,
              part,
              time: props.time,
            });
          }
          break;
        }

        case 'message.part.delta': {
          const msgId = typeof props.messageID === 'string' ? props.messageID : '';
          const partId = typeof props.partID === 'string' ? props.partID : '';
          const field = typeof props.field === 'string' ? props.field : '';
          const delta = typeof props.delta === 'string' ? props.delta : '';
          if (!msgId || !partId || !delta || field !== 'text') {
            break;
          }
          if (messageRoles.get(msgId) === 'user') {
            break;
          }
          session.awaitingInjectedActivity = false;
          const key = `${msgId}_${partId}`;
          const nextText = (partTextByKey.get(key) ?? '') + delta;
          partTextByKey.set(key, nextText);
          partMetaByKey.set(key, { messageID: msgId, id: partId });
          emitUnfinishedPart(key, nextText);
          break;
        }

        case 'permission.asked': {
          const requestId = typeof props.id === 'string' ? props.id : '';
          if (requestId && session.baseUrl) {
            const reply = permissionMode === 'bypassPermissions' ? 'always' : 'reject';
            void fetch(
              buildServerUrl(session.baseUrl, `/permission/${encodeURIComponent(requestId)}/reply`, workingDir),
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ reply }),
              },
            ).catch(() => undefined);
          }
          break;
        }

        case 'session.error': {
          sawError = true;
          session.awaitingInjectedActivity = false;
          emitNormalized({
            type: 'error',
            sessionID: capturedSessionId,
            error: props.error,
          });
          break;
        }

        case 'session.status': {
          const status = readObjectRecord(props.status);
          const statusType = typeof status?.type === 'string' ? status.type : '';
          if (statusType === 'busy') {
            session.awaitingInjectedActivity = false;
          } else if (statusType === 'retry') {
            abandonUnfinishedParts();
          } else if (
            statusType === 'idle'
            && promptSent
            && session.inFlightInjections === 0
            && !session.awaitingInjectedActivity
          ) {
            done = true;
          }
          break;
        }

        case 'session.idle': {
          if (promptSent && session.inFlightInjections === 0 && !session.awaitingInjectedActivity) {
            done = true;
          }
          break;
        }

        default:
          break;
      }
    };

    const initialPrompt = buildOpenCodePromptText(command, images, files);
    promptSent = true;
    await postPromptAsync(session, initialPrompt || ' ', abortController.signal);

    if (session.status === 'starting') {
      session.status = 'running';
    }

    // Flush any follow-ups buffered while `opencode serve` was starting up.
    if (session.pendingInjections.length > 0 && session.status === 'running') {
      const buffered = session.pendingInjections.splice(0);
      session.injectChain = session.injectChain.then(async () => {
        for (const promptText of buffered) {
          if (session.status !== 'running' || abortController.signal.aborted) {
            break;
          }
          session.inFlightInjections += 1;
          session.awaitingInjectedActivity = true;
          try {
            await postPromptAsync(session, promptText, abortController.signal);
          } catch (error) {
            session.awaitingInjectedActivity = false;
            console.warn('[OpenCode] Buffered prompt_async failed:', error);
          } finally {
            session.inFlightInjections -= 1;
          }
        }
      });
    }

    const decoder = new TextDecoder();
    let sseBuffer = '';

    const processSseBlock = (block: string) => {
      const dataLines = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart());
      if (dataLines.length > 0) {
        handleSsePayload(dataLines.join('\n'));
      }
    };

    while (!done && !isOpenCodeSessionAborted(session)) {
      const chunk = await sseReader.read();
      if (chunk.value) {
        sseBuffer += decoder.decode(chunk.value, { stream: !chunk.done });
        let boundary: RegExpExecArray | null;
        while ((boundary = /\r?\n\r?\n/.exec(sseBuffer))) {
          processSseBlock(sseBuffer.slice(0, boundary.index));
          sseBuffer = sseBuffer.slice(boundary.index + boundary[0].length);
          if (done) {
            break;
          }
        }
      }
      if (chunk.done) {
        if (!done && sseBuffer.trim()) {
          processSseBlock(sseBuffer);
        }
        break;
      }
    }

    await session.injectChain.catch(() => undefined);

    if (isOpenCodeSessionAborted(session)) {
      return;
    }

    session.status = 'completed';

    const finalSessionId = sessionId || capturedSessionId || processKey;
    const tokenBudget = readOpenCodeTokenUsage(capturedSessionId);
    if (tokenBudget) {
      ws.send(createNormalizedMessage({
        kind: 'status',
        text: 'token_budget',
        tokenBudget,
        sessionId: finalSessionId,
        provider: 'opencode',
      }));
    }

    if (!completeSent) {
      completeSent = true;
      ws.send(createCompleteMessage({
        provider: 'opencode',
        sessionId: finalSessionId,
        exitCode: sawError ? 1 : 0,
      }));
    }

    notifyTerminalState({ code: sawError ? 1 : 0 });
  } catch (error) {
    const runError = error instanceof Error ? error : new Error(String(error));
    const wasAborted =
      session.status === 'aborted'
      || abortController.signal.aborted
      || runError.name === 'AbortError';

    if (!wasAborted) {
      const finalSessionId = sessionId || capturedSessionId || processKey;
      const installed = await context.isProviderInstalled();
      const errorContent = !installed
        ? 'OpenCode CLI is not installed. Install it from https://opencode.ai/docs/'
        : runError.message;

      ws.send(createNormalizedMessage({
        kind: 'error',
        content: errorContent,
        sessionId: finalSessionId,
        provider: 'opencode',
      }));
      if (!completeSent) {
        completeSent = true;
        ws.send(createCompleteMessage({
          provider: 'opencode',
          sessionId: finalSessionId,
          exitCode: 1,
        }));
      }
      notifyTerminalState({ error: runError });
      throw runError;
    }
  } finally {
    try {
      abortController.abort();
    } catch {
      // Ignore abort errors during cleanup.
    }
    try {
      await sseReader?.cancel();
    } catch {
      // Ignore stream cancel errors during cleanup.
    }
    try {
      sseReader?.releaseLock();
    } catch {
      // Ignore already-released reader locks.
    }
    terminateChildProcess(serverChild);
    if (activeOpenCodeSessions.get(processKey) === session) {
      activeOpenCodeSessions.delete(processKey);
    }
    if (capturedSessionId && activeOpenCodeSessions.get(capturedSessionId) === session) {
      activeOpenCodeSessions.delete(capturedSessionId);
    }
  }
}

/**
 * Injects a follow-up user message into an actively running OpenCode session
 * via `POST /session/:id/prompt_async` without stopping or restarting the turn.
 */
async function injectOpenCodeMessage(
  sessionId: string,
  command: string,
  options: AnyRecord = {},
): Promise<boolean> {
  const session = activeOpenCodeSessions.get(sessionId);
  if (
    !session
    || (session.status !== 'starting' && session.status !== 'running')
    || session.abortController.signal.aborted
  ) {
    return false;
  }

  const promptText = buildOpenCodePromptText(command, options.images, options.files);
  if (!promptText.trim()) {
    return false;
  }

  let accepted = false;
  const next = session.injectChain.then(async () => {
    if (
      activeOpenCodeSessions.get(sessionId) !== session
      || session.abortController.signal.aborted
      || (session.status !== 'starting' && session.status !== 'running')
    ) {
      accepted = false;
      return;
    }

    if (session.status === 'starting' || !session.baseUrl || !session.providerSessionId) {
      session.pendingInjections.push(promptText);
      accepted = true;
      return;
    }

    session.inFlightInjections += 1;
    session.awaitingInjectedActivity = true;
    try {
      accepted = await postPromptAsync(session, promptText, session.abortController.signal);
    } catch (error) {
      session.awaitingInjectedActivity = false;
      console.warn(`[OpenCode] Live prompt_async declined for session ${sessionId}:`, error);
      accepted = false;
    } finally {
      session.inFlightInjections -= 1;
    }
  });
  session.injectChain = next.catch(() => undefined);
  await next;
  return accepted;
}

/**
 * Aborts an active OpenCode session via `/session/:id/abort` and terminates its
 * local `opencode serve` process.
 */
async function abortOpenCodeSession(sessionId: string): Promise<boolean> {
  const session = activeOpenCodeSessions.get(sessionId);
  if (!session) {
    return false;
  }

  session.status = 'aborted';
  session.pendingInjections.length = 0;

  if (session.baseUrl && session.providerSessionId) {
    void fetch(
      buildServerUrl(session.baseUrl, `/session/${encodeURIComponent(session.providerSessionId)}/abort`, session.workingDir),
      { method: 'POST' },
    ).catch(() => undefined);
  }

  try {
    session.abortController.abort();
  } catch {
    // Ignore abort errors.
  }

  terminateChildProcess(session.child);

  activeOpenCodeSessions.delete(sessionId);
  if (session.providerSessionId) {
    activeOpenCodeSessions.delete(session.providerSessionId);
  }
  return true;
}

/** Used by OpenCodeSessionsProvider to know whether a session currently has a live run. */
export function isOpenCodeSessionActive(sessionId: string): boolean {
  const session = activeOpenCodeSessions.get(sessionId);
  return Boolean(session && (session.status === 'starting' || session.status === 'running'));
}

/** Used by OpenCodeProvider to run, steer live, and abort OpenCode sessions. */
export const opencodeRuntime = {
  run: spawnOpenCode,
  abort: abortOpenCodeSession,
  injectMessage: injectOpenCodeMessage,
};
