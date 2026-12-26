import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import readline from 'node:readline';

import { egressEnvironment } from '@/modules/egress/index.js';
import { resolveCodexLauncher as resolveInstalledCodexLauncher } from '@/shared/index.js';
import type {
  CodexAppServerExitInfo,
  CodexAppServerNotification,
  CodexAppServerSession,
  CodexAppServerSessionOptions,
} from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

/**
 * JSON-RPC stdio client for `codex app-server`.
 *
 * Codex's `app-server` subcommand is the same full-duplex JSON-RPC protocol
 * that Codex Desktop and IDE clients use. Unlike one-shot `codex exec`, it
 * supports `thread/fork` as well as streaming turns (`thread/start`,
 * `thread/resume`, `turn/start`, `turn/interrupt`) and live mid-turn steering
 * via `turn/steer` without aborting or restarting the active turn.
 */

/** Default timeout for a single JSON-RPC control request. */
const REQUEST_TIMEOUT_MS = 30_000;

const BARE_TOML_KEY_RE = /^[A-Za-z0-9_-]+$/;

type JsonRpcMessage = {
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string };
};

/**
 * One fork of a Codex thread.
 *
 * `path` is returned by the server rather than reconstructed: the rollout
 * lands in today's date directory, not next to the file it was copied from,
 * so deriving it from the source path would be wrong roughly every day.
 */
export type CodexThreadFork = {
  threadId: string;
  path: string;
};

/**
 * Resolves the same private or bundled Codex launcher that the chat runtime uses.
 * A global PATH installation must never silently change the app-server protocol.
 */
function resolveCodexLauncher(): string {
  try {
    return resolveInstalledCodexLauncher();
  } catch {
    throw new AppError('The Codex CLI package is not installed, so Codex app-server cannot start.', {
      code: 'CODEX_APP_SERVER_UNAVAILABLE',
      statusCode: 501,
    });
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function formatTomlKey(key: string): string {
  return BARE_TOML_KEY_RE.test(key) ? key : JSON.stringify(key);
}

function toTomlValue(value: unknown, pathLabel: string): string {
  if (typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error(`Codex config override at ${pathLabel} must be a finite number`);
    }
    return String(value);
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }
  if (Array.isArray(value)) {
    const rendered = value.map((item, index) => toTomlValue(item, `${pathLabel}[${index}]`));
    return `[${rendered.join(', ')}]`;
  }
  if (isPlainObject(value)) {
    const entries: string[] = [];
    for (const [key, entryValue] of Object.entries(value)) {
      if (entryValue === undefined) {
        continue;
      }
      entries.push(`${formatTomlKey(key)} = ${toTomlValue(entryValue, `${pathLabel}.${key}`)}`);
    }
    return `{${entries.join(', ')}}`;
  }
  throw new Error(`Unsupported Codex config override value at ${pathLabel}`);
}

function flattenConfigOverrides(
  value: Record<string, unknown>,
  prefix: string,
  overrides: string[],
): void {
  const entries = Object.entries(value);
  if (prefix && entries.length === 0) {
    overrides.push(`${prefix}={}`);
    return;
  }
  for (const [key, entryValue] of entries) {
    if (entryValue === undefined) {
      continue;
    }
    const formattedKey = formatTomlKey(key);
    const nextPath = prefix ? `${prefix}.${formattedKey}` : formattedKey;
    if (isPlainObject(entryValue)) {
      flattenConfigOverrides(entryValue, nextPath, overrides);
    } else {
      overrides.push(`${nextPath}=${toTomlValue(entryValue, nextPath)}`);
    }
  }
}

function buildConfigArgs(config?: Record<string, unknown>): string[] {
  if (!config) {
    return [];
  }
  const overrides: string[] = [];
  flattenConfigOverrides(config, '', overrides);
  const args: string[] = [];
  for (const override of overrides) {
    args.push('-c', override);
  }
  return args;
}

/**
 * Opens a live `codex app-server` JSON-RPC stdio session, completes the
 * `initialize` / `initialized` handshake, and returns a handle for streaming
 * turns, live `turn/steer` injections, and `turn/interrupt`.
 */
async function openSession(options: CodexAppServerSessionOptions = {}): Promise<CodexAppServerSession> {
  if (options.signal?.aborted) {
    const abortError = new Error('Codex app-server startup was aborted.');
    abortError.name = 'AbortError';
    throw abortError;
  }

  const launcher = resolveCodexLauncher();
  const args = [launcher, 'app-server', ...buildConfigArgs(options.config)];
  const child = spawn(process.execPath, args, {
    cwd: options.cwd,
    env: options.env ?? egressEnvironment('codex'),
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });

  // The server logs sandbox and skill warnings to stderr on every start. Keep
  // only the tail to explain crashes or startup failures.
  let stderr = '';
  child.stderr?.on('data', (chunk) => {
    stderr = (stderr + String(chunk)).slice(-4000);
  });

  let nextRequestId = 1;
  let closed = false;
  let exitReason: string | null = null;
  let exitNotified = false;
  const pending = new Map<number, (response: JsonRpcMessage) => void>();
  const notificationHandlers = new Set<(notification: CodexAppServerNotification) => void>();
  const exitHandlers = new Set<(info: CodexAppServerExitInfo) => void>();

  const writeFrame = (payload: unknown): boolean => {
    if (closed || exitReason || !child.stdin || child.stdin.destroyed || child.stdin.writableEnded) {
      return false;
    }
    try {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch {
      return false;
    }
  };

  const failPending = (reason: string) => {
    if (!exitReason) {
      exitReason = reason;
    }
    for (const resolve of pending.values()) {
      resolve({ error: { message: reason } });
    }
    pending.clear();
  };

  const emitExit = (info: CodexAppServerExitInfo) => {
    if (exitNotified) {
      return;
    }
    exitNotified = true;
    closed = true;
    for (const handler of Array.from(exitHandlers)) {
      try {
        handler(info);
      } catch (error) {
        console.error('[CodexAppServer] Exit handler failed:', error);
      }
    }
  };

  const reader = readline.createInterface({ input: child.stdout });
  reader.on('line', (line) => {
    if (!line.trim()) {
      return;
    }
    let message: JsonRpcMessage;
    try {
      message = JSON.parse(line) as JsonRpcMessage;
    } catch {
      return;
    }

    // Server-to-client request: reply immediately so the app-server never stalls.
    if (typeof message.method === 'string' && message.id !== undefined) {
      writeFrame({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32601, message: `Client does not handle server request "${message.method}".` },
      });
      return;
    }

    // JSON-RPC notification (streaming turn/item/token-usage events).
    if (typeof message.method === 'string' && message.id === undefined) {
      const notification: CodexAppServerNotification = {
        method: message.method,
        params: message.params,
      };
      for (const handler of Array.from(notificationHandlers)) {
        try {
          handler(notification);
        } catch (error) {
          console.error('[CodexAppServer] Notification handler failed:', error);
        }
      }
      return;
    }

    // Response to one of our JSON-RPC requests.
    if (typeof message.id === 'number') {
      const resolver = pending.get(message.id);
      if (resolver) {
        pending.delete(message.id);
        resolver(message);
      }
    }
  });

  child.on('error', (error) => {
    failPending(error.message);
    emitExit({ code: null, signal: null, stderr, error });
  });
  child.on('exit', (code, signal) => {
    failPending(`codex app-server exited (code ${code ?? 'null'}, signal ${signal ?? 'null'})`);
    emitExit({ code, signal, stderr });
  });
  // A child that dies mid-request leaves its pipes broken; listen so EPIPE
  // never becomes an unhandled stream error.
  child.stdin?.on('error', (error) => failPending(error.message));
  child.stdout?.on('error', (error) => failPending(error.message));
  child.stderr?.on('error', () => {});

  const call = (method: string, params: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<unknown> =>
    new Promise((resolve, reject) => {
      if (closed || exitReason) {
        reject(new AppError(`Codex app-server is not running: ${exitReason ?? 'closed'}`, {
          code: 'CODEX_APP_SERVER_UNAVAILABLE',
          statusCode: 502,
        }));
        return;
      }

      const id = nextRequestId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new AppError(`Codex app-server did not answer "${method}" within ${timeoutMs}ms.`, {
          code: 'CODEX_APP_SERVER_TIMEOUT',
          statusCode: 504,
        }));
      }, timeoutMs);
      timer.unref?.();

      pending.set(id, (response) => {
        clearTimeout(timer);
        if (response.error) {
          reject(new AppError(response.error.message || `Codex app-server rejected "${method}".`, {
            code: 'CODEX_APP_SERVER_ERROR',
            statusCode: 502,
            details: { method, rpcCode: response.error.code },
          }));
          return;
        }
        resolve(response.result);
      });

      if (!writeFrame({ jsonrpc: '2.0', id, method, params })) {
        clearTimeout(timer);
        pending.delete(id);
        reject(new AppError(`Codex app-server stdin closed before sending "${method}".`, {
          code: 'CODEX_APP_SERVER_UNAVAILABLE',
          statusCode: 502,
        }));
      }
    });

  const close = () => {
    if (closed) {
      return;
    }
    closed = true;
    failPending('codex app-server session closed');
    reader.close();
    try {
      child.stdin?.end();
      child.stdout?.destroy();
      child.stderr?.destroy();
    } catch {
      // Ignore already-closed streams.
    }
    if (child.exitCode === null && child.signalCode === null) {
      if (process.platform !== 'win32' && typeof child.pid === 'number' && child.pid > 0) {
        try {
          process.kill(-child.pid, 'SIGTERM');
          return;
        } catch {
          // Fall back to direct child kill.
        }
      }
      try {
        child.kill('SIGTERM');
      } catch {
        // Process may already have exited.
      }
    }
  };

  const onStartupAbort = () => {
    close();
  };
  options.signal?.addEventListener('abort', onStartupAbort, { once: true });

  try {
    // `capabilities` is deliberately empty: `thread/fork`, `thread/start`,
    // `thread/resume`, `turn/start`, `turn/steer`, and `turn/interrupt` are all
    // part of the stable v2 protocol.
    await call('initialize', {
      clientInfo: { name: 'mintcli', title: 'mintcli', version: '1' },
      capabilities: {},
    });
    writeFrame({ jsonrpc: '2.0', method: 'initialized', params: {} });
  } catch (error) {
    close();
    if (options.signal?.aborted) {
      const abortError = new Error('Codex app-server startup was aborted.');
      abortError.name = 'AbortError';
      throw abortError;
    }
    if (error instanceof AppError && exitReason) {
      const tailLine = stderr.trim().split('\n').slice(-1)[0];
      throw new AppError(`${error.message}${tailLine ? ` — ${tailLine}` : ''}`, {
        code: error.code,
        statusCode: error.statusCode,
      });
    }
    throw error;
  } finally {
    options.signal?.removeEventListener('abort', onStartupAbort);
  }

  return {
    call,
    onNotification(handler) {
      notificationHandlers.add(handler);
      return () => {
        notificationHandlers.delete(handler);
      };
    },
    onExit(handler) {
      exitHandlers.add(handler);
      return () => {
        exitHandlers.delete(handler);
      };
    },
    close,
    getStderr: () => stderr,
    isClosed: () => closed || exitReason !== null,
  };
}

/**
 * Used by the Codex provider runtime, fork provider, and sessions provider for
 * streaming turns, mid-turn steering (`turn/steer`), and thread forking.
 */
export const codexAppServer = {
  openSession,

  /**
   * Copies a thread into a new one that ends at `lastTurnId`, or copies the
   * whole thread when it is omitted.
   *
   * `lastTurnId` is inclusive of the turn it names, which is the same
   * convention the app's edit anchor uses ("the last row to keep").
   *
   * `cwd` decides the working directory recorded in the copy's `session_meta`,
   * and that field is what the session indexer keys a session's project off —
   * omitting it would file every fork under whatever directory this server
   * happens to be running from.
   */
  async forkThread(input: {
    threadId: string;
    lastTurnId?: string;
    cwd: string;
  }): Promise<CodexThreadFork> {
    const session = await openSession({ cwd: input.cwd || undefined });
    try {
      const result = await session.call('thread/fork', {
        threadId: input.threadId,
        ...(input.lastTurnId ? { lastTurnId: input.lastTurnId } : {}),
        ...(input.cwd ? { cwd: input.cwd } : {}),
      }) as { thread?: { id?: unknown; path?: unknown } } | undefined;

      const threadId = typeof result?.thread?.id === 'string' ? result.thread.id : '';
      const path = typeof result?.thread?.path === 'string' ? result.thread.path : '';
      if (!threadId || !path) {
        throw new AppError('Codex reported a fork without a thread id or transcript path.', {
          code: 'FORK_FAILED',
          statusCode: 502,
        });
      }

      // Confirmed rather than trusted: both callers are about to point a
      // database row at this file, and a row naming a transcript that is not
      // there is a session that can never be opened.
      try {
        await stat(path);
      } catch {
        throw new AppError('Codex reported a fork but wrote no transcript for it.', {
          code: 'FORK_FAILED',
          statusCode: 502,
        });
      }

      return { threadId, path };
    } finally {
      session.close();
    }
  },
};
