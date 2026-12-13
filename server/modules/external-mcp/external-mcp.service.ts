import { randomUUID } from 'node:crypto';

import { appConfigDb, projectsDb, sessionsDb } from '@/modules/database/index.js';
import {
  providerModelsService,
  providerRuntimeService,
  sessionsService,
} from '@/modules/providers/index.js';
import {
  broadcastSessionUpserted,
  chatRunRegistry,
  queueOrRunDetachedChatTurn,
  runDetachedChatTurn,
} from '@/modules/websocket/index.js';
import type { LLMProvider } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

export type ExternalWebhookRecord = {
  id: string;
  url: string;
  events: string[];
  secret: string | null;
  createdAt: string;
};

const WEBHOOKS_CONFIG_KEY = 'external_mcp_webhooks_v1';
const ALLOWED_PROVIDERS: readonly LLMProvider[] = ['claude', 'codex', 'antigravity', 'cursor', 'opencode'];
let memoryWebhooks: ExternalWebhookRecord[] = [];

function shouldUseMemoryOnly(): boolean {
  const isNodeTest =
    process.env.NODE_ENV === 'test'
    || Boolean(process.env.NODE_TEST_CONTEXT)
    || process.execArgv.includes('--test')
    || process.argv.includes('--test');
  return isNodeTest && !process.env.DATABASE_PATH;
}

function readWebhooks(): ExternalWebhookRecord[] {
  if (shouldUseMemoryOnly()) return [...memoryWebhooks];
  try {
    const raw = appConfigDb.get(WEBHOOKS_CONFIG_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as ExternalWebhookRecord[]) : [];
  } catch {
    return [];
  }
}

function writeWebhooks(hooks: ExternalWebhookRecord[]): void {
  if (shouldUseMemoryOnly()) {
    memoryWebhooks = [...hooks];
    return;
  }
  appConfigDb.set(WEBHOOKS_CONFIG_KEY, JSON.stringify(hooks));
}

function validateWebhookUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl.trim());
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new AppError('Webhook URL must use http or https.', { code: 'INVALID_WEBHOOK_URL', statusCode: 400 });
  }
  return parsed.toString();
}

export type ExternalMcpToolDef = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

export const EXTERNAL_MCP_TOOLS: ExternalMcpToolDef[] = [
  {
    name: 'mintcli_list_projects',
    description: 'List registered projects in this mintcli workspace.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'mintcli_list_threads',
    description: 'List recent sessions/threads, optionally filtered by projectPath.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string' },
        limit: { type: 'number' },
      },
    },
  },
  {
    name: 'mintcli_start_thread',
    description: 'Create a new thread in a project and optionally send an initial prompt.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string' },
        prompt: { type: 'string' },
        provider: { type: 'string', enum: ['claude', 'codex', 'antigravity', 'cursor', 'opencode'] },
        model: { type: 'string' },
        title: { type: 'string' },
        wait: { type: 'boolean' },
        timeoutSec: { type: 'number' },
      },
      required: ['projectPath'],
    },
  },
  {
    name: 'mintcli_send_message',
    description: 'Send a prompt message to an existing mintcli thread and optionally wait for completion.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        prompt: { type: 'string' },
        wait: { type: 'boolean' },
        timeoutSec: { type: 'number' },
      },
      required: ['sessionId', 'prompt'],
    },
  },
  {
    name: 'mintcli_get_thread_status',
    description: 'Get live run status, pending approvals, and recent assistant message for a thread.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
      },
      required: ['sessionId'],
    },
  },
  {
    name: 'mintcli_wait_thread',
    description: 'Wait until a running thread settles (completed, failed, or waiting for user input/approval).',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        timeoutSec: { type: 'number' },
      },
      required: ['sessionId'],
    },
  },
  {
    name: 'mintcli_register_webhook',
    description: 'Subscribe a webhook URL to mintcli thread events (turn_completed, permission_requested).',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        events: { type: 'array', items: { type: 'string' } },
        secret: { type: 'string' },
      },
      required: ['url'],
    },
  },
  {
    name: 'mintcli_list_webhooks',
    description: 'List registered event webhooks.',
    inputSchema: { type: 'object', properties: {} },
  },
];

async function waitForThreadSettlement(sessionId: string, timeoutSec = 180): Promise<{
  sessionId: string;
  state: 'completed' | 'waiting_for_input' | 'timeout';
  pendingApprovals: number;
  latestReply: string | null;
}> {
  const deadline = Date.now() + Math.min(600, Math.max(5, Math.round(timeoutSec))) * 1000;
  while (Date.now() < deadline) {
    const pending = providerRuntimeService.getPendingApprovalsForSession(sessionId);
    if (pending.length > 0) {
      return {
        sessionId,
        state: 'waiting_for_input',
        pendingApprovals: pending.length,
        latestReply: null,
      };
    }
    if (!chatRunRegistry.isProcessing(sessionId)) {
      let latestReply: string | null = null;
      try {
        const hist = await sessionsService.fetchHistory(sessionId, { limit: 15, offset: 0 });
        for (let i = hist.messages.length - 1; i >= 0; i -= 1) {
          const msg = hist.messages[i];
          if (msg.kind === 'text' && msg.role === 'assistant' && typeof msg.content === 'string' && msg.content.trim()) {
            latestReply = msg.content.trim().slice(0, 6000);
            break;
          }
        }
      } catch {
        latestReply = null;
      }
      return {
        sessionId,
        state: 'completed',
        pendingApprovals: 0,
        latestReply,
      };
    }
    await new Promise((r) => setTimeout(r, 750));
  }
  return {
    sessionId,
    state: 'timeout',
    pendingApprovals: providerRuntimeService.getPendingApprovalsForSession(sessionId).length,
    latestReply: null,
  };
}

export const externalMcpService = {
  listProjects() {
    return projectsDb.getProjectPaths().map((p) => ({
      projectId: p.project_id,
      path: p.project_path,
      displayName: p.custom_project_name || p.project_path,
    }));
  },

  listThreads(options?: { projectPath?: string; limit?: number }) {
    const limit = Math.min(100, Math.max(1, Math.round(options?.limit ?? 30)));
    const page = sessionsDb.getRecentSessionsPage(limit, 0);
    const rows = options?.projectPath
      ? page.sessions.filter((s) => s.project_path === options.projectPath)
      : page.sessions;
    return rows.map((row) => ({
      sessionId: row.session_id,
      provider: row.provider,
      projectPath: row.project_path,
      title: row.custom_name || row.session_id,
      model: row.model,
      updatedAt: row.updated_at,
      isProcessing: chatRunRegistry.isProcessing(row.session_id),
    }));
  },

  async getThreadStatus(sessionId: string) {
    const row = sessionsDb.getSessionById(sessionId);
    if (!row) {
      throw new AppError(`Thread "${sessionId}" not found.`, { code: 'THREAD_NOT_FOUND', statusCode: 404 });
    }
    const isProcessing = chatRunRegistry.isProcessing(sessionId);
    const pendingApprovals = providerRuntimeService.getPendingApprovalsForSession(sessionId);
    let latestReply: string | null = null;
    try {
      const hist = await sessionsService.fetchHistory(sessionId, { limit: 15, offset: 0 });
      for (let i = hist.messages.length - 1; i >= 0; i -= 1) {
        const msg = hist.messages[i];
        if (msg.kind === 'text' && msg.role === 'assistant' && typeof msg.content === 'string' && msg.content.trim()) {
          latestReply = msg.content.trim().slice(0, 6000);
          break;
        }
      }
    } catch {
      latestReply = null;
    }

    const state = pendingApprovals.length > 0
      ? 'waiting_for_input'
      : isProcessing
        ? 'running'
        : 'idle';

    return {
      sessionId: row.session_id,
      provider: row.provider,
      projectPath: row.project_path,
      title: row.custom_name || row.session_id,
      state,
      isProcessing,
      pendingApprovalsCount: pendingApprovals.length,
      latestReply,
      updatedAt: row.updated_at,
    };
  },

  async startThread(input: {
    projectPath: string;
    prompt?: string;
    provider?: string;
    model?: string;
    title?: string;
    wait?: boolean;
    timeoutSec?: number;
    userId: string | number | null;
  }) {
    const projectPath = String(input.projectPath || '').trim();
    if (!projectPath) {
      throw new AppError('projectPath is required.', { code: 'PROJECT_PATH_REQUIRED', statusCode: 400 });
    }
    const provider = ALLOWED_PROVIDERS.includes(input.provider as LLMProvider)
      ? (input.provider as LLMProvider)
      : 'claude';
    const title = (input.title || input.prompt?.slice(0, 64) || `External ${provider} thread`).trim();
    const created = sessionsService.createAppSession(provider, projectPath, title);
    if (input.model?.trim()) {
      providerModelsService.setSessionModel(provider, created.sessionId, input.model.trim());
    }
    void broadcastSessionUpserted(created.sessionId).catch(() => undefined);

    const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
    if (prompt) {
      const turnPromise = runDetachedChatTurn(
        {
          sessionId: created.sessionId,
          userId: input.userId,
          content: prompt,
          options: {
            ...(input.model?.trim() ? { model: input.model.trim() } : {}),
            cwd: projectPath,
            projectPath,
          },
        },
        { runtime: providerRuntimeService },
      );
      if (input.wait) {
        await Promise.race([
          turnPromise.catch(() => undefined),
          waitForThreadSettlement(created.sessionId, input.timeoutSec),
        ]);
        const settled = await waitForThreadSettlement(created.sessionId, input.timeoutSec ?? 15);
        return {
          ...settled,
          sessionId: created.sessionId,
          provider,
          projectPath,
        };
      }
      void turnPromise.catch(() => undefined);
    }

    return {
      sessionId: created.sessionId,
      provider,
      projectPath,
      state: prompt ? 'running' : 'idle',
    };
  },

  async sendMessage(input: {
    sessionId: string;
    prompt: string;
    wait?: boolean;
    timeoutSec?: number;
    userId: string | number | null;
  }) {
    const sessionId = String(input.sessionId || '').trim();
    const prompt = String(input.prompt || '').trim();
    if (!sessionId || !prompt) {
      throw new AppError('sessionId and prompt are required.', { code: 'INVALID_SEND_INPUT', statusCode: 400 });
    }
    const row = sessionsDb.getSessionById(sessionId);
    if (!row) {
      throw new AppError(`Thread "${sessionId}" not found.`, { code: 'THREAD_NOT_FOUND', statusCode: 404 });
    }

    const dispatchPromise = queueOrRunDetachedChatTurn(
      {
        sessionId,
        userId: input.userId,
        content: prompt,
        options: {
          ...(row.project_path ? { cwd: row.project_path, projectPath: row.project_path } : {}),
        },
      },
      { runtime: providerRuntimeService },
    );

    if (input.wait) {
      await dispatchPromise.catch(() => undefined);
      return waitForThreadSettlement(sessionId, input.timeoutSec);
    }
    void dispatchPromise.catch(() => undefined);
    return { sessionId, state: 'queued_or_running' };
  },

  registerWebhook(input: { url: string; events?: string[]; secret?: string }): ExternalWebhookRecord {
    const url = validateWebhookUrl(input.url);
    const events = Array.isArray(input.events) && input.events.length > 0
      ? input.events.map(String)
      : ['turn_completed', 'permission_requested'];
    const record: ExternalWebhookRecord = {
      id: randomUUID(),
      url,
      events,
      secret: input.secret?.trim() || null,
      createdAt: new Date().toISOString(),
    };
    const hooks = readWebhooks();
    hooks.push(record);
    writeWebhooks(hooks);
    return record;
  },

  listWebhooks(): ExternalWebhookRecord[] {
    return readWebhooks().map((h) => ({ ...h, secret: h.secret ? '***' : null }));
  },

  deleteWebhook(id: string): boolean {
    const hooks = readWebhooks();
    const next = hooks.filter((h) => h.id !== id);
    if (next.length === hooks.length) return false;
    writeWebhooks(next);
    return true;
  },

  emitWebhookEvent(eventType: string, payload: Record<string, unknown>): void {
    const hooks = readWebhooks().filter((h) => h.events.includes('*') || h.events.includes(eventType));
    if (hooks.length === 0) return;
    const body = JSON.stringify({
      event: eventType,
      timestamp: new Date().toISOString(),
      payload,
    });
    for (const hook of hooks) {
      void fetch(hook.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(hook.secret ? { 'X-Mintcli-Webhook-Secret': hook.secret } : {}),
        },
        body,
        signal: AbortSignal.timeout(5000),
      }).catch(() => undefined);
    }
  },

  async handleJsonRpc(
    message: { jsonrpc?: string; id?: string | number | null; method: string; params?: Record<string, unknown> },
    userId: string | number | null,
  ) {
    if (message.method === 'initialize') {
      return {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'mintcli-external-mcp', version: '1.0.0' },
      };
    }
    if (message.method === 'tools/list') {
      return { tools: EXTERNAL_MCP_TOOLS };
    }
    if (message.method === 'tools/call') {
      const name = String(message.params?.name || '');
      const args = (message.params?.arguments && typeof message.params.arguments === 'object'
        ? message.params.arguments
        : {}) as Record<string, unknown>;
      let data: unknown;
      switch (name) {
        case 'mintcli_list_projects':
          data = this.listProjects();
          break;
        case 'mintcli_list_threads':
          data = this.listThreads({
            projectPath: typeof args.projectPath === 'string' ? args.projectPath : undefined,
            limit: args.limit !== undefined ? Number(args.limit) : undefined,
          });
          break;
        case 'mintcli_start_thread':
          data = await this.startThread({
            projectPath: String(args.projectPath || ''),
            prompt: typeof args.prompt === 'string' ? args.prompt : undefined,
            provider: typeof args.provider === 'string' ? args.provider : undefined,
            model: typeof args.model === 'string' ? args.model : undefined,
            title: typeof args.title === 'string' ? args.title : undefined,
            wait: args.wait === true,
            timeoutSec: args.timeoutSec !== undefined ? Number(args.timeoutSec) : undefined,
            userId,
          });
          break;
        case 'mintcli_send_message':
          data = await this.sendMessage({
            sessionId: String(args.sessionId || ''),
            prompt: String(args.prompt || ''),
            wait: args.wait === true,
            timeoutSec: args.timeoutSec !== undefined ? Number(args.timeoutSec) : undefined,
            userId,
          });
          break;
        case 'mintcli_get_thread_status':
          data = await this.getThreadStatus(String(args.sessionId || ''));
          break;
        case 'mintcli_wait_thread':
          data = await waitForThreadSettlement(
            String(args.sessionId || ''),
            args.timeoutSec !== undefined ? Number(args.timeoutSec) : 180,
          );
          break;
        case 'mintcli_register_webhook':
          data = this.registerWebhook({
            url: String(args.url || ''),
            events: Array.isArray(args.events) ? args.events.map(String) : undefined,
            secret: typeof args.secret === 'string' ? args.secret : undefined,
          });
          break;
        case 'mintcli_list_webhooks':
          data = this.listWebhooks();
          break;
        default:
          throw new AppError(`Unknown External MCP tool "${name}".`, { code: 'UNKNOWN_TOOL', statusCode: 404 });
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
      };
    }
    if (message.method?.startsWith('notifications/')) {
      return {};
    }
    throw new AppError(`Unsupported MCP method "${message.method}".`, { code: 'METHOD_NOT_FOUND', statusCode: 400 });
  },

  _resetForTests(): void {
    memoryWebhooks = [];
  },
};
