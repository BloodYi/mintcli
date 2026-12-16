import { api } from '@/shared/api';

type WebMcpToolDefinition = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  execute: (args?: Record<string, unknown>) => Promise<unknown>;
};

type ModelContextRegistry = {
  registerTool: (tool: WebMcpToolDefinition) => void;
  unregisterTool?: (name: string) => void;
};

type WebMcpEnvironment = {
  document?: { modelContext?: ModelContextRegistry };
  navigator?: { modelContext?: ModelContextRegistry };
};

let activeCleanup: (() => void) | null = null;

async function readJson(response: Response): Promise<unknown> {
  const payload = (await response.json().catch(() => ({}))) as {
    success?: boolean;
    data?: unknown;
    error?: { message?: string } | string;
  };
  if (!response.ok) {
    const message = typeof payload.error === 'string'
      ? payload.error
      : payload.error?.message || `HTTP ${response.status}`;
    throw new Error(message);
  }
  return payload.data ?? payload;
}

export function detectWebMcpContext(env?: WebMcpEnvironment): {
  supported: boolean;
  source: 'document.modelContext' | 'navigator.modelContext' | null;
  registry: ModelContextRegistry | null;
} {
  const doc = env?.document ?? (typeof document !== 'undefined' ? (document as unknown as WebMcpEnvironment['document']) : undefined);
  if (doc?.modelContext && typeof doc.modelContext.registerTool === 'function') {
    return {
      supported: true,
      source: 'document.modelContext',
      registry: doc.modelContext,
    };
  }
  const nav = env?.navigator ?? (typeof navigator !== 'undefined' ? (navigator as unknown as WebMcpEnvironment['navigator']) : undefined);
  if (nav?.modelContext && typeof nav.modelContext.registerTool === 'function') {
    return {
      supported: true,
      source: 'navigator.modelContext',
      registry: nav.modelContext,
    };
  }
  return { supported: false, source: null, registry: null };
}

function buildWebMcpTools(): WebMcpToolDefinition[] {
  return [
    {
      name: 'mintcli_list_projects',
      description: 'List registered projects in this mintcli workspace.',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      execute: async () => readJson(await api.externalMcp.listProjects()),
    },
    {
      name: 'mintcli_list_threads',
      description: 'List recent sessions/threads in this mintcli workspace.',
      inputSchema: {
        type: 'object',
        properties: {
          projectPath: { type: 'string' },
          limit: { type: 'number' },
        },
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      execute: async (args) =>
        readJson(
          await api.externalMcp.listThreads({
            projectPath: typeof args?.projectPath === 'string' ? args.projectPath : undefined,
            limit: args?.limit !== undefined ? Number(args.limit) : undefined,
          }),
        ),
    },
    {
      name: 'mintcli_get_thread_status',
      description: 'Get live status, pending approvals, and latest assistant reply for a mintcli thread.',
      inputSchema: {
        type: 'object',
        properties: { sessionId: { type: 'string' } },
        required: ['sessionId'],
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      execute: async (args) => readJson(await api.externalMcp.getThreadStatus(String(args?.sessionId || ''))),
    },
    {
      name: 'mintcli_get_thread_messages',
      description: 'Fetch recent messages and tool results from a mintcli thread.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          limit: { type: 'number' },
          offset: { type: 'number' },
        },
        required: ['sessionId'],
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      execute: async (args) =>
        readJson(
          await api.externalMcp.getThreadMessages(String(args?.sessionId || ''), {
            limit: args?.limit !== undefined ? Number(args.limit) : undefined,
            offset: args?.offset !== undefined ? Number(args.offset) : undefined,
          }),
        ),
    },
    {
      name: 'mintcli_list_pending_approvals',
      description: 'List pending tool permission approvals or interactive questions across threads.',
      inputSchema: {
        type: 'object',
        properties: { sessionId: { type: 'string' } },
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      execute: async (args) =>
        readJson(
          await api.externalMcp.listApprovals(
            typeof args?.sessionId === 'string' ? args.sessionId : undefined,
          ),
        ),
    },
    {
      name: 'mintcli_list_providers_models',
      description: 'List available providers, auth status, models, local ChatGPT accounts, and running sessions.',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      execute: async () => readJson(await api.externalMcp.listProviders()),
    },
    {
      name: 'mintcli_start_thread',
      description: 'Start a new thread in a project and optionally send an initial prompt.',
      inputSchema: {
        type: 'object',
        properties: {
          projectPath: { type: 'string' },
          prompt: { type: 'string' },
          provider: { type: 'string', enum: ['claude', 'codex', 'antigravity', 'cursor', 'opencode'] },
          model: { type: 'string' },
          title: { type: 'string' },
          permissionMode: { type: 'string' },
          wait: { type: 'boolean' },
          timeoutSec: { type: 'number' },
        },
        required: ['projectPath'],
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      execute: async (args) =>
        readJson(
          await api.externalMcp.startThread({
            projectPath: String(args?.projectPath || ''),
            prompt: typeof args?.prompt === 'string' ? args.prompt : undefined,
            provider: typeof args?.provider === 'string' ? args.provider : undefined,
            model: typeof args?.model === 'string' ? args.model : undefined,
            title: typeof args?.title === 'string' ? args.title : undefined,
            permissionMode: typeof args?.permissionMode === 'string' ? args.permissionMode : undefined,
            wait: args?.wait === true,
            timeoutSec: args?.timeoutSec !== undefined ? Number(args.timeoutSec) : undefined,
          }),
        ),
    },
    {
      name: 'mintcli_send_message',
      description: 'Send a prompt to an existing mintcli thread.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          prompt: { type: 'string' },
          permissionMode: { type: 'string' },
          wait: { type: 'boolean' },
          timeoutSec: { type: 'number' },
        },
        required: ['sessionId', 'prompt'],
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      execute: async (args) =>
        readJson(
          await api.externalMcp.sendMessage(String(args?.sessionId || ''), {
            prompt: String(args?.prompt || ''),
            permissionMode: typeof args?.permissionMode === 'string' ? args.permissionMode : undefined,
            wait: args?.wait === true,
            timeoutSec: args?.timeoutSec !== undefined ? Number(args.timeoutSec) : undefined,
          }),
        ),
    },
    {
      name: 'mintcli_abort_thread',
      description: 'Abort an actively running turn in a mintcli thread.',
      inputSchema: {
        type: 'object',
        properties: { sessionId: { type: 'string' } },
        required: ['sessionId'],
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      execute: async (args) => readJson(await api.externalMcp.abortThread(String(args?.sessionId || ''))),
    },
    {
      name: 'mintcli_resolve_approval',
      description: 'Approve or deny a pending tool call or answer an interactive question.',
      inputSchema: {
        type: 'object',
        properties: {
          requestId: { type: 'string' },
          sessionId: { type: 'string' },
          allow: { type: 'boolean' },
          message: { type: 'string' },
          answers: { type: 'object' },
          answerText: { type: 'string' },
        },
        required: ['requestId', 'allow'],
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      execute: async (args) =>
        readJson(
          await api.externalMcp.resolveApproval(String(args?.requestId || ''), {
            sessionId: typeof args?.sessionId === 'string' ? args.sessionId : undefined,
            allow: args?.allow !== false,
            message: typeof args?.message === 'string' ? args.message : undefined,
            answers:
              args?.answers && typeof args.answers === 'object' && !Array.isArray(args.answers)
                ? (args.answers as Record<string, string>)
                : undefined,
            answerText: typeof args?.answerText === 'string' ? args.answerText : undefined,
          }),
        ),
    },
  ];
}

/**
 * Registers mintcli WebMCP Site Tools when the browser exposes `document.modelContext`
 * or `navigator.modelContext` (e.g., ChatGPT Atlas / Dot cloud browser).
 */
export function registerMintcliWebMcp(env?: WebMcpEnvironment): {
  registered: boolean;
  toolNames: string[];
  unregister: () => void;
} {
  if (!env && activeCleanup) {
    return {
      registered: true,
      toolNames: buildWebMcpTools().map((t) => t.name),
      unregister: activeCleanup,
    };
  }

  const detected = detectWebMcpContext(env);
  if (!detected.supported || !detected.registry) {
    return { registered: false, toolNames: [], unregister: () => undefined };
  }

  const tools = buildWebMcpTools();
  const registeredNames: string[] = [];
  for (const tool of tools) {
    try {
      detected.registry.registerTool(tool);
      registeredNames.push(tool.name);
    } catch {
      // Ignore individual tool registration errors so remaining tools still mount.
    }
  }

  const unregister = () => {
    for (const name of registeredNames) {
      try {
        detected.registry?.unregisterTool?.(name);
      } catch {
        // ignore cleanup failures
      }
    }
    if (!env) {
      activeCleanup = null;
    }
  };

  if (!env) {
    activeCleanup = unregister;
  }

  return { registered: registeredNames.length > 0, toolNames: registeredNames, unregister };
}
