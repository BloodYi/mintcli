#!/usr/bin/env node

type JsonRpcRequest = {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
};

type ToolDefinition = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

const textResponse = (text: string) => ({
  content: [{ type: 'text', text }],
});

const jsonResponse = (value: unknown) => textResponse(JSON.stringify(value, null, 2));

const readString = (value: unknown, name: string): string => {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${name} is required.`);
  }
  return value.trim();
};

const readOptionalString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined;

const readOptionalNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

const apiUrl = (process.env.MINTCLI_ORCHESTRATOR_API_URL || 'http://127.0.0.1:3001/api/orchestrator-mcp').replace(/\/$/, '');
const apiToken = process.env.MINTCLI_ORCHESTRATOR_TOKEN || '';
// Allow long wait-mode subagent runs (default 11 minutes).
const API_TIMEOUT_MS = Number.parseInt(process.env.MINTCLI_ORCHESTRATOR_API_TIMEOUT_MS || '660000', 10);

async function callOrchestratorApi(toolName: string, input: Record<string, unknown>) {
  if (!apiToken) {
    throw new Error('MINTCLI_ORCHESTRATOR_TOKEN is not configured for this session.');
  }

  const response = await fetch(`${apiUrl}/tools/${encodeURIComponent(toolName)}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(input),
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });

  const data = (await response.json()) as { success?: boolean; data?: unknown; error?: string };
  if (!response.ok || data.success === false) {
    throw new Error(data.error || `Orchestrator API request failed (${response.status})`);
  }
  return data.data;
}

const tools: ToolDefinition[] = [
  {
    name: 'orchestrator_capabilities',
    description:
      'Inspect available coding providers (claude, codex, antigravity, cursor, opencode), configured third-party API connections (apiConnections), their authentication status, available models, supported permission modes, and current delegation limits.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'delegate_task',
    description:
      'Delegate a focused subtask to a cross-provider sub-agent running in its own inspectable mintcli session (optionally in an isolated git worktree). Child sessions enforce the parent permission ceiling and can run asynchronously (waking this session automatically on completion) or synchronously (mode: "wait").',
    inputSchema: {
      type: 'object',
      properties: {
        provider: {
          type: 'string',
          enum: ['claude', 'codex', 'antigravity', 'cursor', 'opencode', 'api'],
          description: 'Target coding agent provider (optional when connectionId is a third-party API like "api:<id>" from orchestrator_capabilities.apiConnections).',
        },
        connectionId: {
          type: 'string',
          description: 'Optional third-party API connectionId (e.g. "api:<id>" from orchestrator_capabilities.apiConnections) or specific account id so the sub-agent runs via that third-party API without changing the global active account.',
        },
        task: {
          type: 'string',
          description: 'Complete self-contained instructions for the sub-agent, including context, files, and acceptance criteria.',
        },
        title: {
          type: 'string',
          description: 'Optional short human-readable title shown in the sub-agents panel.',
        },
        model: {
          type: 'string',
          description: 'Optional model id for the target provider (call orchestrator_capabilities to discover models).',
        },
        effort: {
          type: 'string',
          description: 'Optional reasoning effort level when supported by the target provider/model.',
        },
        role: {
          type: 'string',
          enum: ['general', 'implementation', 'research', 'review', 'design', 'test'],
          description: 'Sub-agent role preset (default: general).',
        },
        isolation: {
          type: 'string',
          enum: ['shared', 'worktree'],
          description: 'Workspace isolation: "shared" uses the current directory; "worktree" creates an isolated git worktree and branch for parallel code edits.',
        },
        mode: {
          type: 'string',
          enum: ['async', 'wait'],
          description: '"async" (default) returns immediately and automatically sends a completion report back to this session; "wait" blocks until completion or timeoutSec.',
        },
        permissionMode: {
          type: 'string',
          enum: ['inherit', 'plan', 'default', 'acceptEdits', 'auto', 'bypassPermissions'],
          description: 'Permission mode for the child session (default: "inherit"). Cannot exceed parent session permission level.',
        },
        timeoutSec: {
          type: 'number',
          description: 'Maximum wait seconds when mode is "wait" (10-600).',
        },
      },
      required: ['task'],
    },
  },
  {
    name: 'task_status',
    description: 'Inspect the current status, worktree info, pending approvals, and latest result summary of a delegated sub-agent task.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: {
          type: 'string',
          description: 'The taskId returned by delegate_task.',
        },
      },
      required: ['taskId'],
    },
  },
  {
    name: 'task_send',
    description: 'Send a follow-up instruction to an existing delegated sub-agent session after its previous turn finished.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: {
          type: 'string',
          description: 'The taskId returned by delegate_task.',
        },
        message: {
          type: 'string',
          description: 'Follow-up prompt for the sub-agent.',
        },
        mode: {
          type: 'string',
          enum: ['async', 'wait'],
          description: '"async" (default) or "wait".',
        },
        timeoutSec: {
          type: 'number',
          description: 'Maximum wait seconds when mode is "wait".',
        },
      },
      required: ['taskId', 'message'],
    },
  },
  {
    name: 'task_cancel',
    description: 'Abort and cancel a running delegated sub-agent task.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: {
          type: 'string',
          description: 'The taskId to cancel.',
        },
        reason: {
          type: 'string',
          description: 'Optional cancellation reason.',
        },
      },
      required: ['taskId'],
    },
  },
  {
    name: 'task_answer_question',
    description:
      'Answer a pending AskUserQuestion / user-input request raised by a delegated sub-agent so it can resume without blocking.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: {
          type: 'string',
          description: 'The taskId of the sub-agent asking the question.',
        },
        requestId: {
          type: 'string',
          description: 'The pending question requestId reported in the wake-up prompt or task_status.',
        },
        answers: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description: 'Optional map from exact question text to chosen answer string.',
        },
        answerText: {
          type: 'string',
          description: 'Optional single plain-text answer applied to the pending question(s) when answers map is omitted.',
        },
      },
      required: ['taskId', 'requestId'],
    },
  },
  {
    name: 'html_render',
    description:
      'Render a self-contained visual HTML artifact (charts, comparisons, UI mockups, tables, diagrams) inline inside the user chat inside a theme-aware sandboxed iframe. Supports embedding workspace-local images via `local://relative/path.png` or `localImages` map. Blocks internal/private network URLs.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short card title for the visual artifact.' },
        html: { type: 'string', description: 'Self-contained HTML/CSS/SVG/inline-JS markup to render.' },
        height: { type: 'number', description: 'Optional initial iframe height in pixels (120-1200).' },
        localImages: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description: 'Optional map of placeholder keys to workspace-relative image paths referenced as {{img:key}}.',
        },
      },
      required: ['html'],
    },
  },
  {
    name: 'request_secret',
    description:
      'Prompt the user for a sensitive credential (API key, password, token) via a private in-chat secret card. The value is NEVER persisted in chat history or logs. Defaults to deliveryMode="file" (writes a 0600 temp file that auto-expires after 24h and returns its path) or deliveryMode="direct".',
    inputSchema: {
      type: 'object',
      properties: {
        label: { type: 'string', description: 'Short label for the secret being requested (e.g. "NPM_TOKEN").' },
        description: { type: 'string', description: 'Optional explanation of why the credential is needed.' },
        deliveryMode: {
          type: 'string',
          enum: ['file', 'direct'],
          description: '"file" (default, safer for CLI commands via 24h auto-expiring 0600 file) or "direct".',
        },
        envVarName: { type: 'string', description: 'Optional environment variable name hint.' },
        timeoutSec: { type: 'number', description: 'Timeout seconds waiting for user input (15-600).' },
      },
      required: ['label'],
    },
  },
  {
    name: 'delegate_acp',
    description:
      'Delegate a task to a registered ACP (Agent Client Protocol v1/v2) local CLI agent such as Kiro CLI, Gemini CLI, Pi, Devin, or a custom ACP command configured in mintcli.',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'ACP agent ID (e.g., "kiro", "gemini-cli", "pi", "devin", or custom ID).' },
        prompt: { type: 'string', description: 'Self-contained instructions for the ACP agent.' },
        timeoutSec: { type: 'number', description: 'Timeout seconds (15-600).' },
      },
      required: ['agentId', 'prompt'],
    },
  },
];

async function callTool(name: string, args: Record<string, unknown>) {
  switch (name) {
    case 'orchestrator_capabilities':
      return jsonResponse(await callOrchestratorApi(name, {}));
    case 'delegate_task':
      return jsonResponse(await callOrchestratorApi(name, {
        provider: readOptionalString(args.provider),
        connectionId: readOptionalString(args.connectionId),
        task: readString(args.task, 'task'),
        title: readOptionalString(args.title),
        model: readOptionalString(args.model),
        effort: readOptionalString(args.effort),
        role: readOptionalString(args.role),
        isolation: readOptionalString(args.isolation),
        mode: readOptionalString(args.mode),
        permissionMode: readOptionalString(args.permissionMode),
        timeoutSec: readOptionalNumber(args.timeoutSec),
      }));
    case 'task_status':
      return jsonResponse(await callOrchestratorApi(name, {
        taskId: readString(args.taskId, 'taskId'),
      }));
    case 'task_send':
      return jsonResponse(await callOrchestratorApi(name, {
        taskId: readString(args.taskId, 'taskId'),
        message: readString(args.message, 'message'),
        mode: readOptionalString(args.mode),
        timeoutSec: readOptionalNumber(args.timeoutSec),
      }));
    case 'task_cancel':
      return jsonResponse(await callOrchestratorApi(name, {
        taskId: readString(args.taskId, 'taskId'),
        reason: readOptionalString(args.reason),
      }));
    case 'task_answer_question':
      return jsonResponse(await callOrchestratorApi(name, {
        taskId: readString(args.taskId, 'taskId'),
        requestId: readString(args.requestId, 'requestId'),
        answers: args.answers && typeof args.answers === 'object' ? args.answers : undefined,
        answerText: readOptionalString(args.answerText),
      }));
    case 'html_render':
      return jsonResponse(await callOrchestratorApi(name, {
        title: readOptionalString(args.title),
        html: readString(args.html, 'html'),
        height: readOptionalNumber(args.height),
        localImages: args.localImages && typeof args.localImages === 'object' ? args.localImages : undefined,
      }));
    case 'request_secret':
      return jsonResponse(await callOrchestratorApi(name, {
        label: readString(args.label, 'label'),
        description: readOptionalString(args.description),
        deliveryMode: readOptionalString(args.deliveryMode),
        envVarName: readOptionalString(args.envVarName),
        timeoutSec: readOptionalNumber(args.timeoutSec),
      }));
    case 'delegate_acp':
      return jsonResponse(await callOrchestratorApi(name, {
        agentId: readString(args.agentId, 'agentId'),
        prompt: readString(args.prompt, 'prompt'),
        timeoutSec: readOptionalNumber(args.timeoutSec),
      }));
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

async function handleMessage(message: JsonRpcRequest) {
  if (message.method === 'initialize') {
    return {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'mintcli-orchestrator', version: '1.0.0' },
    };
  }

  if (message.method === 'tools/list') {
    return { tools };
  }

  if (message.method === 'tools/call') {
    const params = message.params || {};
    const name = readString(params.name, 'name');
    const args = (params.arguments && typeof params.arguments === 'object'
      ? params.arguments
      : {}) as Record<string, unknown>;
    return callTool(name, args);
  }

  if (message.method.startsWith('notifications/')) {
    return undefined;
  }

  throw new Error(`Unsupported method: ${message.method}`);
}

function writeMessage(message: Record<string, unknown>) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendResult(id: string | number | null | undefined, result: unknown) {
  if (id === undefined) {
    return;
  }
  writeMessage({ jsonrpc: '2.0', id, result });
}

function sendError(id: string | number | null | undefined, error: unknown) {
  if (id === undefined) {
    return;
  }
  writeMessage({
    jsonrpc: '2.0',
    id,
    error: {
      code: -32000,
      message: error instanceof Error ? error.message : String(error),
    },
  });
}

let buffer = '';

process.stdin.on('data', (chunk) => {
  buffer += chunk.toString('utf8');
  let newlineIndex: number;
  while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
    const rawMessage = buffer.slice(0, newlineIndex).trim();
    buffer = buffer.slice(newlineIndex + 1);
    if (!rawMessage) {
      continue;
    }

    void (async () => {
      let request: JsonRpcRequest;
      try {
        request = JSON.parse(rawMessage) as JsonRpcRequest;
      } catch (error) {
        sendError(null, error);
        return;
      }
      try {
        const result = await handleMessage(request);
        sendResult(request.id, result);
      } catch (error) {
        sendError(request.id, error);
      }
    })();
  }
});
