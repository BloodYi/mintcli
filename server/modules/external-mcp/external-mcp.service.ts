import { randomUUID } from 'node:crypto';

import { appConfigDb, projectsDb, sessionsDb } from '@/modules/database/index.js';
import {
  providerAuthService,
  providerModelsService,
  providerRuntimeService,
  sessionsService,
} from '@/modules/providers/index.js';
import {
  abortChatRun,
  broadcastSessionUpserted,
  chatRunRegistry,
  lastTurnSettings,
  queueOrRunDetachedChatTurn,
  runDetachedChatTurn,
} from '@/modules/websocket/index.js';
import type { LLMProvider, NormalizedMessage } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

import { listLocalChatgptAccounts } from './oauth/oauth.store.js';
import {
  clampPermissionMode,
  type ExternalMcpScope,
  type PermissionCeiling,
} from './oauth/oauth.types.js';
import { opsMonitorService } from './ops-monitor.service.js';

export type ExternalWebhookRecord = {
  id: string;
  url: string;
  events: string[];
  secret: string | null;
  createdAt: string;
};

export type ExternalMcpToolAnnotations = {
  title?: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
};

export type ExternalMcpToolDef = {
  name: string;
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: ExternalMcpToolAnnotations;
};

export type ExternalMcpCallContext = {
  authKind?: 'oauth' | 'api_key' | 'jwt';
  scopes?: Set<ExternalMcpScope>;
  permissionCeiling?: PermissionCeiling;
  surface?: 'all' | 'vps';
};

export type PendingApprovalSummary = {
  requestId: string;
  sessionId: string;
  toolName: string;
  input: unknown;
  context?: unknown;
  receivedAt: string;
  isQuestion: boolean;
};

const WEBHOOKS_CONFIG_KEY = 'external_mcp_webhooks_v1';
const ALLOWED_PROVIDERS: readonly LLMProvider[] = ['claude', 'codex', 'antigravity', 'cursor', 'opencode'];
const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;
const INTERACTIVE_QUESTION_TOOLS = new Set([
  'AskUserQuestion',
  'ask_user_question',
  'request_user_input',
]);

/**
 * Concise cross-tool guidance read by ChatGPT Dots / Codex on MCP initialize
 * (kept strictly under 512 characters per OpenAI Custom MCP guidance).
 */
export const MCP_SERVER_INSTRUCTIONS =
  'Control mintcli workspaces & all VPS nodes via this host. '
  + '1) Workspace: mintcli_list_projects/threads, mintcli_start_thread (wait=false), mintcli_send_message, mintcli_get_thread_status/messages, mintcli_resolve_approval. '
  + '2) VPS Control: mintcli_vps_ssh_hosts, mintcli_vps_exec/batch_exec, mintcli_vps_service_action, mintcli_vps_logs, mintcli_vps_read_file/write_file/transfer. '
  + '3) Monitor: mintcli_vps_overview/detail, mintcli_host_resources, mintcli_local_services.';

export const MCP_VPS_INSTRUCTIONS =
  'Direct VPS Control Hub for this local VPS (Bero) and all managed remote VPS nodes over SSH. '
  + 'Start with mintcli_vps_ssh_hosts (full fleet aliases/IPs/labels) or mintcli_vps_overview (Komari live health). '
  + 'Control any node (vps="local" or alias/Chinese name/IP) via mintcli_vps_exec, mintcli_vps_batch_exec (targets="all"/"remote"/list), '
  + 'mintcli_vps_service_action (systemd/docker), mintcli_vps_logs, mintcli_vps_read_file, mintcli_vps_write_file, and mintcli_vps_transfer.';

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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isInteractiveQuestionTool(toolName?: string | null): boolean {
  return Boolean(toolName && INTERACTIVE_QUESTION_TOOLS.has(toolName.trim()));
}

function clipText(value: string | undefined | null, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length <= maxLen ? trimmed : `${trimmed.slice(0, maxLen)}… [truncated]`;
}

function clipUnknown(value: unknown, maxChars: number): unknown {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return clipText(value, maxChars);
  try {
    const serialized = JSON.stringify(value);
    if (!serialized || serialized.length <= maxChars) return value;
    return `${serialized.slice(0, maxChars)}… [truncated]`;
  } catch {
    return '[unserializable]';
  }
}

function buildQuestionAnswersInput(
  originalInput: unknown,
  answers?: Record<string, string>,
  answerText?: string,
): Record<string, unknown> {
  const base = isPlainObject(originalInput) ? { ...originalInput } : {};
  const resolvedAnswers: Record<string, string> = {};

  if (isPlainObject(answers)) {
    for (const [key, val] of Object.entries(answers)) {
      if (typeof val === 'string' && val.trim()) {
        resolvedAnswers[key] = val.trim();
      }
    }
  }

  const trimmedText = typeof answerText === 'string' ? answerText.trim() : '';
  if (trimmedText && Object.keys(resolvedAnswers).length === 0) {
    const rawQuestions = Array.isArray(base.questions) ? base.questions : [];
    const questionTexts = rawQuestions
      .map((item) => (isPlainObject(item) && typeof item.question === 'string' ? item.question.trim() : ''))
      .filter(Boolean);
    if (questionTexts.length > 0) {
      for (const question of questionTexts) {
        resolvedAnswers[question] = trimmedText;
      }
    } else {
      resolvedAnswers.answer = trimmedText;
    }
  }

  return {
    ...base,
    answers: resolvedAnswers,
  };
}

function normalizePendingApproval(entry: unknown, fallbackSessionId: string): PendingApprovalSummary | null {
  if (!isPlainObject(entry)) return null;
  const requestId = typeof entry.requestId === 'string' ? entry.requestId.trim() : '';
  if (!requestId) return null;
  const toolName = typeof entry.toolName === 'string' && entry.toolName.trim()
    ? entry.toolName.trim()
    : 'UnknownTool';
  const sessionId = typeof entry.sessionId === 'string' && entry.sessionId.trim()
    ? entry.sessionId.trim()
    : fallbackSessionId;
  const rawTime = entry.receivedAt;
  const receivedAt = rawTime instanceof Date
    ? rawTime.toISOString()
    : typeof rawTime === 'string' && rawTime
      ? rawTime
      : new Date().toISOString();

  return {
    requestId,
    sessionId,
    toolName,
    input: clipUnknown(entry.input, 4000),
    ...(entry.context !== undefined ? { context: clipUnknown(entry.context, 1000) } : {}),
    receivedAt,
    isQuestion: isInteractiveQuestionTool(toolName),
  };
}

export function negotiateMcpProtocolVersion(requested: unknown): string {
  if (typeof requested === 'string' && (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)) {
    return requested;
  }
  return SUPPORTED_PROTOCOL_VERSIONS[0];
}

export const TOOL_REQUIRED_SCOPE: Record<string, ExternalMcpScope> = {
  mintcli_list_projects: 'mintcli:read',
  mintcli_list_threads: 'mintcli:read',
  mintcli_get_thread_status: 'mintcli:read',
  mintcli_get_thread_messages: 'mintcli:read',
  mintcli_list_pending_approvals: 'mintcli:read',
  mintcli_list_providers_models: 'mintcli:read',
  mintcli_wait_thread: 'mintcli:read',
  mintcli_list_webhooks: 'mintcli:read',
  mintcli_start_thread: 'mintcli:write',
  mintcli_send_message: 'mintcli:write',
  mintcli_abort_thread: 'mintcli:write',
  mintcli_register_webhook: 'mintcli:write',
  mintcli_delete_webhook: 'mintcli:write',
  mintcli_resolve_approval: 'mintcli:approve',
  mintcli_vps_overview: 'mintcli:read',
  mintcli_vps_detail: 'mintcli:read',
  mintcli_host_resources: 'mintcli:read',
  mintcli_local_services: 'mintcli:read',
  mintcli_service_logs: 'mintcli:read',
  mintcli_remote_projects: 'mintcli:read',
  mintcli_manage_remote_project: 'mintcli:write',
  mintcli_remote_project_logs: 'mintcli:read',
  mintcli_monitor_status: 'mintcli:read',
  mintcli_configure_monitor: 'mintcli:write',
  mintcli_vps_ssh_hosts: 'mintcli:read',
  mintcli_vps_service_action: 'mintcli:write',
  mintcli_vps_exec: 'mintcli:write',
  mintcli_vps_batch_exec: 'mintcli:write',
  mintcli_vps_logs: 'mintcli:read',
  mintcli_vps_read_file: 'mintcli:read',
  mintcli_vps_write_file: 'mintcli:write',
  mintcli_vps_transfer: 'mintcli:write',
};

export const VPS_MCP_TOOL_NAMES = new Set<string>([
  'mintcli_vps_ssh_hosts',
  'mintcli_vps_exec',
  'mintcli_vps_batch_exec',
  'mintcli_vps_service_action',
  'mintcli_vps_logs',
  'mintcli_vps_read_file',
  'mintcli_vps_write_file',
  'mintcli_vps_transfer',
  'mintcli_vps_overview',
  'mintcli_vps_detail',
  'mintcli_host_resources',
  'mintcli_local_services',
  'mintcli_remote_projects',
  'mintcli_monitor_status',
  'mintcli_configure_monitor',
]);

export const EXTERNAL_MCP_TOOLS: ExternalMcpToolDef[] = [
  {
    name: 'mintcli_list_projects',
    title: 'List Projects',
    description: 'List registered projects and workspace paths in this mintcli instance.',
    inputSchema: { type: 'object', properties: {} },
    annotations: {
      title: 'List Projects',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'mintcli_list_threads',
    title: 'List Threads',
    description: 'List recent sessions/threads with provider, model, and live running state, optionally filtered by projectPath.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string', description: 'Optional absolute project path filter.' },
        limit: { type: 'number', description: 'Max threads to return (1-100, default 30).' },
      },
    },
    annotations: {
      title: 'List Threads',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'mintcli_get_thread_status',
    title: 'Get Thread Status',
    description: 'Get live run state (running/waiting_for_input/idle), pending approval count, and latest assistant reply for a thread.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'mintcli session/thread ID.' },
      },
      required: ['sessionId'],
    },
    annotations: {
      title: 'Get Thread Status',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'mintcli_get_thread_messages',
    title: 'Get Thread Messages',
    description: 'Fetch recent normalized messages, tool calls, and results from a mintcli thread.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'mintcli session/thread ID.' },
        limit: { type: 'number', description: 'Number of recent messages to fetch (1-100, default 20).' },
        offset: { type: 'number', description: 'Pagination offset from the tail (default 0).' },
      },
      required: ['sessionId'],
    },
    annotations: {
      title: 'Get Thread Messages',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'mintcli_list_pending_approvals',
    title: 'List Pending Approvals',
    description: 'List pending tool permission approvals or interactive agent questions for a thread or across all active threads.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Optional session ID; omit to scan all active/recent threads.' },
      },
    },
    annotations: {
      title: 'List Pending Approvals',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'mintcli_list_providers_models',
    title: 'List Providers & Models',
    description: 'List available coding providers, auth status, default/supported models, local ChatGPT account status, and currently running sessions.',
    inputSchema: { type: 'object', properties: {} },
    annotations: {
      title: 'List Providers & Models',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'mintcli_start_thread',
    title: 'Start Thread',
    description: 'Create a new thread in a project and optionally dispatch an initial prompt (use wait=false for long tasks).',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string', description: 'Absolute path to the target project directory.' },
        prompt: { type: 'string', description: 'Optional initial instruction to execute.' },
        provider: { type: 'string', enum: ['claude', 'codex', 'antigravity', 'cursor', 'opencode'] },
        model: { type: 'string', description: 'Optional model override.' },
        title: { type: 'string', description: 'Optional human-readable session title.' },
        permissionMode: {
          type: 'string',
          enum: ['plan', 'default', 'acceptEdits', 'dontAsk', 'bypassPermissions'],
          description: 'Optional requested permission mode (clamped by server ceiling for OAuth callers).',
        },
        wait: { type: 'boolean', description: 'Wait briefly for completion (default false; keep false for long tasks).' },
        timeoutSec: { type: 'number', description: 'Wait timeout in seconds when wait=true (5-300).' },
      },
      required: ['projectPath'],
    },
    annotations: {
      title: 'Start Thread',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: 'mintcli_send_message',
    title: 'Send Message',
    description: 'Send a follow-up prompt to an existing mintcli thread and optionally wait for settlement.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Target session/thread ID.' },
        prompt: { type: 'string', description: 'Instruction or follow-up message.' },
        permissionMode: {
          type: 'string',
          enum: ['plan', 'default', 'acceptEdits', 'dontAsk', 'bypassPermissions'],
        },
        wait: { type: 'boolean', description: 'Wait for turn completion (default false).' },
        timeoutSec: { type: 'number', description: 'Wait timeout in seconds when wait=true (5-300).' },
      },
      required: ['sessionId', 'prompt'],
    },
    annotations: {
      title: 'Send Message',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: 'mintcli_wait_thread',
    title: 'Wait For Thread',
    description: 'Poll until a running thread completes, pauses for approval/input, or reaches timeoutSec.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Session/thread ID to wait on.' },
        timeoutSec: { type: 'number', description: 'Maximum seconds to wait (5-300, default 45).' },
      },
      required: ['sessionId'],
    },
    annotations: {
      title: 'Wait For Thread',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'mintcli_abort_thread',
    title: 'Abort Thread',
    description: 'Abort an actively running turn in a mintcli thread.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Session/thread ID to abort.' },
      },
      required: ['sessionId'],
    },
    annotations: {
      title: 'Abort Thread',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'mintcli_resolve_approval',
    title: 'Resolve Approval',
    description: 'Approve or deny a pending tool execution request, or answer an interactive agent question.',
    inputSchema: {
      type: 'object',
      properties: {
        requestId: { type: 'string', description: 'Pending approval requestId from mintcli_list_pending_approvals.' },
        sessionId: { type: 'string', description: 'Optional session ID owning the pending request.' },
        allow: { type: 'boolean', description: 'True to approve / submit answer, false to deny.' },
        message: { type: 'string', description: 'Optional reason shown to the agent when denying or approving.' },
        answers: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description: 'Optional map of question text to answer string for AskUserQuestion prompts.',
        },
        answerText: { type: 'string', description: 'Optional single plain-text answer for AskUserQuestion prompts.' },
      },
      required: ['requestId', 'allow'],
    },
    annotations: {
      title: 'Resolve Approval',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: 'mintcli_register_webhook',
    title: 'Register Webhook',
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
    annotations: {
      title: 'Register Webhook',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: 'mintcli_list_webhooks',
    title: 'List Webhooks',
    description: 'List registered outbound event webhooks.',
    inputSchema: { type: 'object', properties: {} },
    annotations: {
      title: 'List Webhooks',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'mintcli_delete_webhook',
    title: 'Delete Webhook',
    description: 'Delete a registered outbound event webhook by ID.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Webhook ID to remove.' },
      },
      required: ['id'],
    },
    annotations: {
      title: 'Delete Webhook',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'mintcli_vps_overview',
    title: 'All VPS Overview (Komari)',
    description: 'Read live status of all VPS servers from Komari monitor (online/offline, CPU, RAM, disk, load, network speed, total traffic, warnings).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional filter by VPS name, region, group, or UUID.' },
        onlyIssues: { type: 'boolean', description: 'Return only offline or warning VPS nodes when true.' },
      },
    },
    annotations: {
      title: 'All VPS Overview',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'mintcli_vps_detail',
    title: 'VPS Node Detail',
    description: 'Get hardware specs and recent metric trend samples for one VPS node from Komari by name or UUID.',
    inputSchema: {
      type: 'object',
      properties: {
        node: { type: 'string', description: 'VPS node name (partial match allowed) or UUID.' },
      },
      required: ['node'],
    },
    annotations: {
      title: 'VPS Node Detail',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'mintcli_host_resources',
    title: 'Local Host Resources',
    description: 'Inspect local VPS CPU, memory, disk usage, pressure warnings, and top processes mapped to mintcli projects.',
    inputSchema: { type: 'object', properties: {} },
    annotations: {
      title: 'Local Host Resources',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'mintcli_local_services',
    title: 'Local Services & Docker',
    description: 'List local systemd running/failed services, Docker containers, and listening TCP ports on this VPS.',
    inputSchema: {
      type: 'object',
      properties: {
        filter: { type: 'string', description: 'Optional substring filter for service, container, or port/process name.' },
        includeDocker: { type: 'boolean', description: 'Include Docker containers (default true).' },
        includePorts: { type: 'boolean', description: 'Include listening TCP ports (default true).' },
      },
    },
    annotations: {
      title: 'Local Services & Docker',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'mintcli_service_logs',
    title: 'Local Service / Container Logs',
    description: 'Read recent redacted logs from a local systemd service (journalctl) or Docker container.',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Systemd unit name (e.g. mintcli.service, nginx) or Docker container name (e.g. komari, new-api).' },
        source: { type: 'string', enum: ['auto', 'systemd', 'docker'], description: 'Log source (default auto).' },
        lines: { type: 'number', description: 'Number of tail lines (1-300, default 60).' },
        since: { type: 'string', description: 'Optional time window such as "30m" or "1 hour ago".' },
        grep: { type: 'string', description: 'Optional case-insensitive keyword filter.' },
      },
      required: ['target'],
    },
    annotations: {
      title: 'Local Service Logs',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'mintcli_remote_projects',
    title: 'Remote VPS Projects',
    description: 'List and optionally run live health checks on all monitored projects across VPSes (from configured navigation catalog or custom registrations).',
    inputSchema: {
      type: 'object',
      properties: {
        check: { type: 'boolean', description: 'Run live health checks (default true).' },
        syncFromNav: { type: 'boolean', description: 'Re-sync project list from configured catalog.json before checking (default false).' },
      },
    },
    annotations: {
      title: 'Remote VPS Projects',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: 'mintcli_manage_remote_project',
    title: 'Manage Remote Project Target',
    description: 'Register, update, or remove a project on another VPS for HTTP health monitoring or restricted read-only SSH inspection.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'remove'], description: 'Add/update or remove a remote project monitor target.' },
        id: { type: 'string', description: 'Optional target ID (used when updating or removing).' },
        name: { type: 'string', description: 'Project name (e.g. maibot-qq, xray-panel).' },
        vpsName: { type: 'string', description: 'VPS name label (e.g. 华为云广州, 亚马逊东京).' },
        kind: { type: 'string', enum: ['http', 'ssh_readonly'], description: 'Check mode: http URL or restricted read-only SSH.' },
        url: { type: 'string', description: 'Health check URL when kind=http.' },
        expectedStatus: { type: 'number', description: 'Expected HTTP status code (default 200).' },
        sshHost: { type: 'string', description: 'Remote host/IP when kind=ssh_readonly.' },
        sshPort: { type: 'number', description: 'SSH port (default 22).' },
        sshUser: { type: 'string', description: 'SSH username.' },
        sshKeyPath: { type: 'string', description: 'Absolute path to read-only SSH private key on this server.' },
        serviceName: { type: 'string', description: 'Systemd service name to inspect on remote VPS.' },
        dockerContainer: { type: 'string', description: 'Docker container name to inspect on remote VPS.' },
        notes: { type: 'string', description: 'Optional notes.' },
      },
      required: ['action'],
    },
    annotations: {
      title: 'Manage Remote Project Target',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: 'mintcli_remote_project_logs',
    title: 'Remote Project Logs',
    description: 'Read redacted service/container logs or HTTP diagnostics for a registered remote VPS project.',
    inputSchema: {
      type: 'object',
      properties: {
        targetId: { type: 'string', description: 'Remote project ID.' },
        name: { type: 'string', description: 'Remote project name (if targetId omitted).' },
        lines: { type: 'number', description: 'Number of log lines (1-200, default 50).' },
      },
    },
    annotations: {
      title: 'Remote Project Logs',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: 'mintcli_monitor_status',
    title: 'Scheduled Monitor Patrol Status',
    description: 'Get scheduled VPS/service/remote-project patrol settings, active alerts, recent history, or run an immediate full patrol with runNow=true.',
    inputSchema: {
      type: 'object',
      properties: {
        runNow: { type: 'boolean', description: 'Trigger an immediate full patrol before returning status.' },
      },
    },
    annotations: {
      title: 'Monitor Patrol Status',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'mintcli_configure_monitor',
    title: 'Configure Scheduled Monitor Patrol',
    description: 'Enable/disable or tune the background scheduled patrol interval, resource thresholds, watched services/containers, and webhook alerts.',
    inputSchema: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean' },
        intervalMinutes: { type: 'number', description: 'Patrol interval in minutes (1-1440).' },
        cpuThreshold: { type: 'number', description: 'CPU warning threshold percent (30-100).' },
        memThreshold: { type: 'number', description: 'Memory warning threshold percent (30-100).' },
        diskThreshold: { type: 'number', description: 'Disk warning threshold percent (30-100).' },
        offlineSec: { type: 'number', description: 'Seconds without Komari report before marking offline (30-3600).' },
        komariBaseUrl: { type: 'string', description: 'Komari API base URL (default http://127.0.0.1:25774).' },
        checkLocalServices: { type: 'boolean' },
        checkRemoteProjects: { type: 'boolean' },
        watchedLocalServices: { type: 'array', items: { type: 'string' } },
        watchedDockerContainers: { type: 'array', items: { type: 'string' } },
        notifyWebhooks: { type: 'boolean' },
      },
    },
    annotations: {
      title: 'Configure Monitor Patrol',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'mintcli_vps_ssh_hosts',
    title: 'List Controllable VPS Hosts',
    description: 'List this local control VPS (Bero) and all managed remote SSH VPS aliases, IPs, Chinese names, auth methods, and sudo flags available for direct control.',
    inputSchema: { type: 'object', properties: {} },
    annotations: {
      title: 'Controllable VPS Hosts',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'mintcli_vps_service_action',
    title: 'VPS Service / Docker Action',
    description: 'Check status, start, stop, restart, reload, enable, or disable a systemd service or Docker container on local VPS or any managed remote VPS via SSH (auto-uses sudo on non-root hosts).',
    inputSchema: {
      type: 'object',
      properties: {
        vps: { type: 'string', description: 'Target VPS: "local" (default) or any SSH alias / IP / label from mintcli_vps_ssh_hosts (e.g. web-01, worker-eu, db-us).' },
        target: { type: 'string', description: 'Systemd service name (e.g. nginx, xray, hysteria-hop) or Docker container name (e.g. komari, new-api).' },
        action: { type: 'string', enum: ['status', 'start', 'stop', 'restart', 'reload', 'enable', 'disable'], description: 'Action to execute.' },
        source: { type: 'string', enum: ['auto', 'systemd', 'docker'], description: 'Service manager type (default auto).' },
      },
      required: ['target', 'action'],
    },
    annotations: {
      title: 'VPS Service Action',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: 'mintcli_vps_exec',
    title: 'Execute Command on VPS',
    description: 'Execute a shell command directly on local VPS (Bero) or any managed remote VPS via SSH (supports sudo, cwd, timeout, secret redaction; blocked when permission ceiling is plan).',
    inputSchema: {
      type: 'object',
      properties: {
        vps: { type: 'string', description: 'Target VPS: "local" (default) or any SSH alias / IP / label from mintcli_vps_ssh_hosts (e.g. web-01, worker-eu, db-us).' },
        command: { type: 'string', description: 'Shell command to run on the target VPS.' },
        cwd: { type: 'string', description: 'Optional working directory on the target VPS.' },
        timeoutSec: { type: 'number', description: 'Command timeout in seconds (5-180, default 30).' },
        sudo: { type: 'boolean', description: 'Run with sudo -n on non-root remote VPS (e.g. gcp-taiwan, aws-tokyo).' },
        redact: { type: 'boolean', description: 'Redact detected tokens/secrets in stdout/stderr (default true).' },
      },
      required: ['command'],
    },
    annotations: {
      title: 'Execute VPS Command',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: 'mintcli_vps_batch_exec',
    title: 'Batch Execute Command Across VPS Fleet',
    description: 'Execute a shell command in parallel across "all" (local + all active remote VPSes), "remote" (all active remote VPSes), or a specific list of VPS aliases/names.',
    inputSchema: {
      type: 'object',
      properties: {
        targets: {
          oneOf: [
            { type: 'string', enum: ['all', 'remote'] },
            { type: 'array', items: { type: 'string' }, minItems: 1 },
          ],
          description: 'Target selector: "all", "remote", or array of VPS aliases/Chinese names/IPs.',
        },
        command: { type: 'string', description: 'Shell command to run on every targeted VPS.' },
        cwd: { type: 'string', description: 'Optional working directory.' },
        timeoutSec: { type: 'number', description: 'Per-host timeout in seconds (5-120, default 25).' },
        concurrency: { type: 'number', description: 'Parallel SSH worker count (1-10, default 6).' },
        sudo: { type: 'boolean', description: 'Run with sudo -n on non-root remote VPS hosts.' },
        redact: { type: 'boolean', description: 'Redact detected tokens/secrets in output (default true).' },
      },
      required: ['targets', 'command'],
    },
    annotations: {
      title: 'Batch Execute VPS Command',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: 'mintcli_vps_logs',
    title: 'Fetch Logs on Any VPS',
    description: 'Read recent systemd (journalctl), Docker container, or file logs from local VPS or any managed remote VPS via SSH with secret redaction.',
    inputSchema: {
      type: 'object',
      properties: {
        vps: { type: 'string', description: 'Target VPS: "local" (default) or any SSH alias / IP / Chinese name.' },
        target: { type: 'string', description: 'Systemd unit name, Docker container name, or absolute log file path (e.g. /var/log/nginx/error.log).' },
        source: { type: 'string', enum: ['auto', 'systemd', 'docker', 'file'], description: 'Log source type (default auto).' },
        lines: { type: 'number', description: 'Number of tail lines (1-400, default 80).' },
        since: { type: 'string', description: 'Optional journalctl/docker --since filter (e.g. "30 min ago", "1 hour ago").' },
        grep: { type: 'string', description: 'Optional case-insensitive substring filter.' },
      },
      required: ['target'],
    },
    annotations: {
      title: 'Fetch VPS Logs',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: 'mintcli_vps_read_file',
    title: 'Read File on Any VPS',
    description: 'Read a text/config file directly from local VPS or any managed remote VPS via SSH (supports line slicing and optional redaction).',
    inputSchema: {
      type: 'object',
      properties: {
        vps: { type: 'string', description: 'Target VPS: "local" (default) or any SSH alias / IP / Chinese name.' },
        path: { type: 'string', description: 'Absolute file path on the target VPS.' },
        startLine: { type: 'number', description: 'Optional 1-based start line.' },
        maxLines: { type: 'number', description: 'Optional max lines to return (1-2000).' },
        maxBytes: { type: 'number', description: 'Max bytes to read (256-262144, default 65536).' },
        sudo: { type: 'boolean', description: 'Use sudo -n on non-root remote VPS (default auto).' },
        redact: { type: 'boolean', description: 'Redact detected secrets/tokens (default false).' },
      },
      required: ['path'],
    },
    annotations: {
      title: 'Read VPS File',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: 'mintcli_vps_write_file',
    title: 'Write File on Any VPS',
    description: 'Write or append UTF-8 content to a file on local VPS or any managed remote VPS via SSH (supports automatic timestamped .bak backup and chmod mode).',
    inputSchema: {
      type: 'object',
      properties: {
        vps: { type: 'string', description: 'Target VPS: "local" (default) or any SSH alias / IP / Chinese name.' },
        path: { type: 'string', description: 'Absolute destination file path on the target VPS.' },
        content: { type: 'string', description: 'UTF-8 file content to write or append.' },
        append: { type: 'boolean', description: 'Append instead of overwriting (default false).' },
        backup: { type: 'boolean', description: 'Create timestamped .bak copy before overwriting (default true).' },
        mode: { type: 'string', description: 'Optional octal permission mode (e.g. "0644", "0600", "0755").' },
        sudo: { type: 'boolean', description: 'Use sudo -n on non-root remote VPS.' },
      },
      required: ['path', 'content'],
    },
    annotations: {
      title: 'Write VPS File',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: 'mintcli_vps_transfer',
    title: 'Transfer File Between Local & Remote VPS',
    description: 'Push a file from this local control VPS (Bero) to a remote VPS, or pull a file from a remote VPS to this local VPS, with SHA-256 verification (max 8MB).',
    inputSchema: {
      type: 'object',
      properties: {
        direction: { type: 'string', enum: ['push', 'pull'], description: '"push" (local -> remote) or "pull" (remote -> local).' },
        vps: { type: 'string', description: 'Target remote VPS alias / IP / Chinese name.' },
        localPath: { type: 'string', description: 'Absolute path on this local control VPS (Bero).' },
        remotePath: { type: 'string', description: 'Absolute path on the target remote VPS.' },
        mode: { type: 'string', description: 'Optional octal permission mode on destination (e.g. "0644", "0755").' },
        sudo: { type: 'boolean', description: 'Use sudo -n on non-root remote VPS.' },
      },
      required: ['direction', 'vps', 'localPath', 'remotePath'],
    },
    annotations: {
      title: 'Transfer VPS File',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
];

export const VPS_MCP_TOOLS: ExternalMcpToolDef[] = EXTERNAL_MCP_TOOLS.filter((tool) => VPS_MCP_TOOL_NAMES.has(tool.name));

async function waitForThreadSettlement(sessionId: string, timeoutSec = 45): Promise<{
  sessionId: string;
  state: 'completed' | 'waiting_for_input' | 'timeout';
  pendingApprovalsCount: number;
  pendingApprovals: PendingApprovalSummary[];
  latestReply: string | null;
}> {
  const deadline = Date.now() + Math.min(300, Math.max(5, Math.round(timeoutSec))) * 1000;
  while (Date.now() < deadline) {
    const rawPending = providerRuntimeService.getPendingApprovalsForSession(sessionId);
    const pending = rawPending
      .map((entry) => normalizePendingApproval(entry, sessionId))
      .filter((item): item is PendingApprovalSummary => Boolean(item));
    if (pending.length > 0) {
      return {
        sessionId,
        state: 'waiting_for_input',
        pendingApprovalsCount: pending.length,
        pendingApprovals: pending,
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
        pendingApprovalsCount: 0,
        pendingApprovals: [],
        latestReply,
      };
    }
    await new Promise((r) => setTimeout(r, 750));
  }
  const trailingPending = providerRuntimeService
    .getPendingApprovalsForSession(sessionId)
    .map((entry) => normalizePendingApproval(entry, sessionId))
    .filter((item): item is PendingApprovalSummary => Boolean(item));
  return {
    sessionId,
    state: 'timeout',
    pendingApprovalsCount: trailingPending.length,
    pendingApprovals: trailingPending,
    latestReply: null,
  };
}

function summarizeMessage(msg: NormalizedMessage) {
  return {
    id: msg.id,
    kind: msg.kind,
    ...(msg.role ? { role: msg.role } : {}),
    timestamp: msg.timestamp,
    ...(msg.model ? { model: msg.model } : {}),
    ...(clipText(msg.content, 4000) ? { content: clipText(msg.content, 4000) } : {}),
    ...(msg.toolName ? { toolName: msg.toolName } : {}),
    ...(msg.toolInput !== undefined ? { toolInput: clipUnknown(msg.toolInput, 2000) } : {}),
    ...(msg.toolResult !== undefined
      ? {
          toolResult: {
            ...(clipText(msg.toolResult.content, 2000) ? { content: clipText(msg.toolResult.content, 2000) } : {}),
            ...(msg.toolResult.isError ? { isError: true } : {}),
          },
        }
      : {}),
    ...(msg.isError ? { isError: true } : {}),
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
      pendingApprovalsCount: providerRuntimeService.getPendingApprovalsForSession(row.session_id).length,
    }));
  },

  async getThreadStatus(sessionId: string) {
    const row = sessionsDb.getSessionById(sessionId);
    if (!row) {
      throw new AppError(`Thread "${sessionId}" not found.`, { code: 'THREAD_NOT_FOUND', statusCode: 404 });
    }
    const isProcessing = chatRunRegistry.isProcessing(sessionId);
    const pendingApprovals = providerRuntimeService
      .getPendingApprovalsForSession(sessionId)
      .map((entry) => normalizePendingApproval(entry, sessionId))
      .filter((item): item is PendingApprovalSummary => Boolean(item));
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
      model: row.model,
      state,
      isProcessing,
      pendingApprovalsCount: pendingApprovals.length,
      pendingApprovals,
      latestReply,
      updatedAt: row.updated_at,
    };
  },

  async getThreadMessages(sessionId: string, options?: { limit?: number; offset?: number }) {
    const normalizedId = String(sessionId || '').trim();
    if (!normalizedId) {
      throw new AppError('sessionId is required.', { code: 'SESSION_ID_REQUIRED', statusCode: 400 });
    }
    const row = sessionsDb.getSessionById(normalizedId);
    if (!row) {
      throw new AppError(`Thread "${normalizedId}" not found.`, { code: 'THREAD_NOT_FOUND', statusCode: 404 });
    }
    const limit = Math.min(100, Math.max(1, Math.round(options?.limit ?? 20)));
    const offset = Math.max(0, Math.round(options?.offset ?? 0));
    const history = await sessionsService.fetchHistory(normalizedId, { limit, offset });
    return {
      sessionId: row.session_id,
      provider: row.provider,
      projectPath: row.project_path,
      title: row.custom_name || row.session_id,
      total: history.total,
      hasMore: history.hasMore,
      messages: history.messages.map(summarizeMessage),
    };
  },

  async listPendingApprovals(sessionId?: string): Promise<{ approvals: PendingApprovalSummary[] }> {
    const normalizedId = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (normalizedId) {
      const entries = providerRuntimeService
        .getPendingApprovalsForSession(normalizedId)
        .map((entry) => normalizePendingApproval(entry, normalizedId))
        .filter((item): item is PendingApprovalSummary => Boolean(item));
      return { approvals: entries };
    }

    const candidateIds = new Set<string>();
    try {
      const running = await sessionsService.listRunningSessions();
      for (const entry of running) {
        if (entry.sessionId) candidateIds.add(entry.sessionId);
      }
    } catch {
      // fall back to recent sessions scan
    }
    try {
      const recent = sessionsDb.getRecentSessionsPage(30, 0);
      for (const row of recent.sessions) {
        if (row.session_id) candidateIds.add(row.session_id);
      }
    } catch {
      // ignore in pure memory test environments without DB
    }

    const seenRequestIds = new Set<string>();
    const approvals: PendingApprovalSummary[] = [];
    for (const sid of candidateIds) {
      const raw = providerRuntimeService.getPendingApprovalsForSession(sid);
      for (const entry of raw) {
        const normalized = normalizePendingApproval(entry, sid);
        if (normalized && !seenRequestIds.has(normalized.requestId)) {
          seenRequestIds.add(normalized.requestId);
          approvals.push(normalized);
        }
      }
    }
    return { approvals };
  },

  async abortThread(sessionId: string) {
    const normalizedId = String(sessionId || '').trim();
    if (!normalizedId) {
      throw new AppError('sessionId is required.', { code: 'SESSION_ID_REQUIRED', statusCode: 400 });
    }
    const row = sessionsDb.getSessionById(normalizedId);
    if (!row) {
      throw new AppError(`Thread "${normalizedId}" not found.`, { code: 'THREAD_NOT_FOUND', statusCode: 404 });
    }
    const provider = row.provider as LLMProvider;
    const stopped = await abortChatRun(normalizedId, { runtime: providerRuntimeService });
    const wasRunning = stopped !== null;
    // Between turns the session can still hold a process open for background work.
    const aborted = stopped ?? await providerRuntimeService.abort(provider, normalizedId);
    if (aborted || wasRunning) {
      try {
        await chatRunRegistry.getTurnHooks()?.onAbortSession?.(normalizedId);
      } catch {
        // abort hook failure must not obscure abort outcome
      }
    }
    return {
      sessionId: normalizedId,
      provider,
      aborted: Boolean(aborted),
      wasRunning,
      isProcessing: chatRunRegistry.isProcessing(normalizedId),
    };
  },

  async resolveApproval(input: {
    sessionId?: string;
    requestId: string;
    allow: boolean;
    message?: string;
    answers?: Record<string, string>;
    answerText?: string;
  }) {
    const requestId = String(input.requestId || '').trim();
    if (!requestId) {
      throw new AppError('requestId is required.', { code: 'REQUEST_ID_REQUIRED', statusCode: 400 });
    }
    const { approvals } = await this.listPendingApprovals(input.sessionId);
    const matching = approvals.find((entry) => entry.requestId === requestId);
    if (!matching) {
      return {
        resolved: false,
        alreadyResolved: true,
        requestId,
        sessionId: input.sessionId?.trim() || null,
        note: 'This approval request is no longer pending (already resolved, expired, or cancelled).',
      };
    }

    const allow = input.allow !== false;
    const updatedInput = allow && matching.isQuestion
      ? buildQuestionAnswersInput(matching.input, input.answers, input.answerText)
      : undefined;

    providerRuntimeService.resolveToolApproval(requestId, {
      allow,
      ...(updatedInput ? { updatedInput } : {}),
      ...(typeof input.message === 'string' && input.message.trim() ? { message: input.message.trim() } : {}),
    });

    return {
      resolved: true,
      requestId,
      sessionId: matching.sessionId,
      toolName: matching.toolName,
      isQuestion: matching.isQuestion,
      allow,
    };
  },

  async listProvidersAndModels() {
    const providers = await Promise.all(
      ALLOWED_PROVIDERS.map(async (provider) => {
        const [authRes, modelsRes] = await Promise.allSettled([
          providerAuthService.getProviderAuthStatus(provider),
          providerModelsService.getProviderModels(provider),
        ]);
        const auth = authRes.status === 'fulfilled'
          ? {
              installed: Boolean(authRes.value.installed),
              authenticated: Boolean(authRes.value.authenticated),
              ...(authRes.value.email ? { email: authRes.value.email } : {}),
              ...(authRes.value.method ? { method: authRes.value.method } : {}),
            }
          : { installed: false, authenticated: false };
        const models = modelsRes.status === 'fulfilled'
          ? {
              defaultModel: modelsRes.value.DEFAULT,
              options: modelsRes.value.OPTIONS.slice(0, 25).map((opt) => ({
                value: opt.value,
                label: opt.label,
              })),
            }
          : { defaultModel: null, options: [] };
        return {
          provider,
          ...auth,
          ...models,
        };
      }),
    );

    let runningSessions: Array<{ sessionId: string; provider: LLMProvider; startedAt: number; background?: boolean }> = [];
    try {
      const live = await sessionsService.listRunningSessions();
      runningSessions = live.map((entry) => ({
        sessionId: entry.sessionId,
        provider: entry.provider,
        startedAt: entry.startedAt,
        ...(entry.background ? { background: true } : {}),
      }));
    } catch {
      runningSessions = [];
    }

    return {
      providers,
      localChatgpt: listLocalChatgptAccounts(),
      runningSessions,
    };
  },

  async startThread(input: {
    projectPath: string;
    prompt?: string;
    provider?: string;
    model?: string;
    title?: string;
    permissionMode?: string;
    permissionCeiling?: PermissionCeiling;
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

    const effectivePermissionMode = input.permissionCeiling
      ? clampPermissionMode(input.permissionMode, input.permissionCeiling)
      : (typeof input.permissionMode === 'string' && input.permissionMode.trim() ? input.permissionMode.trim() : undefined);

    const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
    if (prompt) {
      const turnPromise = runDetachedChatTurn(
        {
          sessionId: created.sessionId,
          userId: input.userId,
          content: prompt,
          options: {
            ...(input.model?.trim() ? { model: input.model.trim() } : {}),
            ...(effectivePermissionMode ? { permissionMode: effectivePermissionMode } : {}),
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
          ...(effectivePermissionMode ? { permissionMode: effectivePermissionMode } : {}),
        };
      }
      void turnPromise.catch(() => undefined);
    }

    return {
      sessionId: created.sessionId,
      provider,
      projectPath,
      ...(effectivePermissionMode ? { permissionMode: effectivePermissionMode } : {}),
      state: prompt ? 'running' : 'idle',
    };
  },

  async sendMessage(input: {
    sessionId: string;
    prompt: string;
    permissionMode?: string;
    permissionCeiling?: PermissionCeiling;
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

    const effectivePermissionMode = input.permissionCeiling
      ? clampPermissionMode(input.permissionMode, input.permissionCeiling)
      : (typeof input.permissionMode === 'string' && input.permissionMode.trim() ? input.permissionMode.trim() : undefined);

    const dispatchPromise = queueOrRunDetachedChatTurn(
      {
        sessionId,
        userId: input.userId,
        content: prompt,
        options: {
          ...lastTurnSettings(sessionId, { permissions: false }),
          ...(row.project_path ? { cwd: row.project_path, projectPath: row.project_path } : {}),
          ...(effectivePermissionMode ? { permissionMode: effectivePermissionMode } : {}),
        },
      },
      { runtime: providerRuntimeService },
    );

    if (input.wait) {
      await dispatchPromise.catch(() => undefined);
      return waitForThreadSettlement(sessionId, input.timeoutSec);
    }
    void dispatchPromise.catch(() => undefined);
    return {
      sessionId,
      ...(effectivePermissionMode ? { permissionMode: effectivePermissionMode } : {}),
      state: 'queued_or_running',
    };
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
    context?: ExternalMcpCallContext,
  ) {
    const isVpsSurface = context?.surface === 'vps';
    if (message.method === 'initialize') {
      const protocolVersion = negotiateMcpProtocolVersion(message.params?.protocolVersion);
      return {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: {
          name: isVpsSurface ? 'mintcli-vps-control-mcp' : 'mintcli-external-mcp',
          version: '1.2.0',
        },
        instructions: isVpsSurface ? MCP_VPS_INSTRUCTIONS : MCP_SERVER_INSTRUCTIONS,
      };
    }
    if (message.method === 'ping') {
      return {};
    }
    if (message.method === 'tools/list') {
      return { tools: isVpsSurface ? VPS_MCP_TOOLS : EXTERNAL_MCP_TOOLS };
    }
    if (message.method === 'tools/call') {
      const name = String(message.params?.name || '');
      if (isVpsSurface && !VPS_MCP_TOOL_NAMES.has(name)) {
        throw new AppError(`Tool "${name}" is not exposed on the /mcp/vps control endpoint.`, {
          code: 'UNKNOWN_TOOL',
          statusCode: 404,
        });
      }
      const requiredScope = TOOL_REQUIRED_SCOPE[name];
      if (!requiredScope) {
        throw new AppError(`Unknown External MCP tool "${name}".`, { code: 'UNKNOWN_TOOL', statusCode: 404 });
      }
      if (context?.scopes && !context.scopes.has(requiredScope)) {
        throw new AppError(`Tool "${name}" requires scope "${requiredScope}".`, {
          code: 'INSUFFICIENT_SCOPE',
          statusCode: 403,
          details: { requiredScope },
        });
      }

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
        case 'mintcli_get_thread_status':
          data = await this.getThreadStatus(String(args.sessionId || ''));
          break;
        case 'mintcli_get_thread_messages':
          data = await this.getThreadMessages(String(args.sessionId || ''), {
            limit: args.limit !== undefined ? Number(args.limit) : undefined,
            offset: args.offset !== undefined ? Number(args.offset) : undefined,
          });
          break;
        case 'mintcli_list_pending_approvals':
          data = await this.listPendingApprovals(
            typeof args.sessionId === 'string' ? args.sessionId : undefined,
          );
          break;
        case 'mintcli_list_providers_models':
          data = await this.listProvidersAndModels();
          break;
        case 'mintcli_start_thread':
          data = await this.startThread({
            projectPath: String(args.projectPath || ''),
            prompt: typeof args.prompt === 'string' ? args.prompt : undefined,
            provider: typeof args.provider === 'string' ? args.provider : undefined,
            model: typeof args.model === 'string' ? args.model : undefined,
            title: typeof args.title === 'string' ? args.title : undefined,
            permissionMode: typeof args.permissionMode === 'string' ? args.permissionMode : undefined,
            permissionCeiling: context?.permissionCeiling,
            wait: args.wait === true,
            timeoutSec: args.timeoutSec !== undefined ? Number(args.timeoutSec) : undefined,
            userId,
          });
          break;
        case 'mintcli_send_message':
          data = await this.sendMessage({
            sessionId: String(args.sessionId || ''),
            prompt: String(args.prompt || ''),
            permissionMode: typeof args.permissionMode === 'string' ? args.permissionMode : undefined,
            permissionCeiling: context?.permissionCeiling,
            wait: args.wait === true,
            timeoutSec: args.timeoutSec !== undefined ? Number(args.timeoutSec) : undefined,
            userId,
          });
          break;
        case 'mintcli_wait_thread':
          data = await waitForThreadSettlement(
            String(args.sessionId || ''),
            args.timeoutSec !== undefined ? Number(args.timeoutSec) : 45,
          );
          break;
        case 'mintcli_abort_thread':
          data = await this.abortThread(String(args.sessionId || ''));
          break;
        case 'mintcli_resolve_approval':
          data = await this.resolveApproval({
            sessionId: typeof args.sessionId === 'string' ? args.sessionId : undefined,
            requestId: String(args.requestId || ''),
            allow: args.allow !== false,
            message: typeof args.message === 'string' ? args.message : undefined,
            answers: isPlainObject(args.answers)
              ? Object.fromEntries(
                  Object.entries(args.answers).filter(([, v]) => typeof v === 'string') as Array<[string, string]>,
                )
              : undefined,
            answerText: typeof args.answerText === 'string' ? args.answerText : undefined,
          });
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
        case 'mintcli_delete_webhook':
          data = { id: String(args.id || ''), deleted: this.deleteWebhook(String(args.id || '')) };
          break;
        case 'mintcli_vps_overview':
          data = await opsMonitorService.getVpsOverview({
            query: typeof args.query === 'string' ? args.query : undefined,
            onlyIssues: args.onlyIssues === true,
          });
          break;
        case 'mintcli_vps_detail':
          data = await opsMonitorService.getVpsDetail(String(args.node || ''));
          break;
        case 'mintcli_host_resources':
          data = opsMonitorService.getHostResources();
          break;
        case 'mintcli_local_services':
          data = await opsMonitorService.getLocalServices({
            filter: typeof args.filter === 'string' ? args.filter : undefined,
            includeDocker: args.includeDocker !== false,
            includePorts: args.includePorts !== false,
          });
          break;
        case 'mintcli_service_logs':
          data = await opsMonitorService.getServiceLogs({
            target: String(args.target || ''),
            source: args.source === 'docker' || args.source === 'systemd' ? args.source : 'auto',
            lines: args.lines !== undefined ? Number(args.lines) : undefined,
            since: typeof args.since === 'string' ? args.since : undefined,
            grep: typeof args.grep === 'string' ? args.grep : undefined,
          });
          break;
        case 'mintcli_remote_projects':
          data = await opsMonitorService.listRemoteProjects({
            check: args.check !== false,
            syncFromNav: args.syncFromNav === true,
          });
          break;
        case 'mintcli_manage_remote_project':
          data = opsMonitorService.manageRemoteProject({
            action: args.action === 'remove' ? 'remove' : 'add',
            id: typeof args.id === 'string' ? args.id : undefined,
            name: typeof args.name === 'string' ? args.name : undefined,
            vpsName: typeof args.vpsName === 'string' ? args.vpsName : undefined,
            kind: args.kind === 'ssh_readonly' ? 'ssh_readonly' : 'http',
            url: typeof args.url === 'string' ? args.url : undefined,
            expectedStatus: args.expectedStatus !== undefined ? Number(args.expectedStatus) : undefined,
            sshHost: typeof args.sshHost === 'string' ? args.sshHost : undefined,
            sshPort: args.sshPort !== undefined ? Number(args.sshPort) : undefined,
            sshUser: typeof args.sshUser === 'string' ? args.sshUser : undefined,
            sshKeyPath: typeof args.sshKeyPath === 'string' ? args.sshKeyPath : undefined,
            serviceName: typeof args.serviceName === 'string' ? args.serviceName : undefined,
            dockerContainer: typeof args.dockerContainer === 'string' ? args.dockerContainer : undefined,
            notes: typeof args.notes === 'string' ? args.notes : undefined,
          });
          break;
        case 'mintcli_remote_project_logs':
          data = await opsMonitorService.getRemoteProjectLogs({
            targetId: typeof args.targetId === 'string' ? args.targetId : undefined,
            name: typeof args.name === 'string' ? args.name : undefined,
            lines: args.lines !== undefined ? Number(args.lines) : undefined,
          });
          break;
        case 'mintcli_monitor_status':
          data = await opsMonitorService.getMonitorStatus({
            runNow: args.runNow === true,
          });
          break;
        case 'mintcli_configure_monitor':
          data = opsMonitorService.configureMonitor(args);
          break;
        case 'mintcli_vps_ssh_hosts':
          data = opsMonitorService.listControllableVpsHosts();
          break;
        case 'mintcli_vps_service_action':
          data = await opsMonitorService.vpsServiceAction({
            vps: typeof args.vps === 'string' ? args.vps : 'local',
            target: String(args.target || ''),
            action: String(args.action || 'status') as 'status' | 'start' | 'stop' | 'restart' | 'reload' | 'enable' | 'disable',
            source: args.source === 'docker' || args.source === 'systemd' ? args.source : 'auto',
            permissionCeiling: context?.permissionCeiling,
          });
          break;
        case 'mintcli_vps_exec':
          data = await opsMonitorService.vpsExec({
            vps: typeof args.vps === 'string' ? args.vps : 'local',
            command: String(args.command || ''),
            cwd: typeof args.cwd === 'string' ? args.cwd : undefined,
            timeoutSec: args.timeoutSec !== undefined ? Number(args.timeoutSec) : undefined,
            sudo: typeof args.sudo === 'boolean' ? args.sudo : undefined,
            redact: typeof args.redact === 'boolean' ? args.redact : undefined,
            permissionCeiling: context?.permissionCeiling,
          });
          break;
        case 'mintcli_vps_batch_exec':
          data = await opsMonitorService.vpsBatchExec({
            targets: args.targets === 'all' || args.targets === 'remote'
              ? args.targets
              : Array.isArray(args.targets)
                ? args.targets.map(String)
                : [],
            command: String(args.command || ''),
            cwd: typeof args.cwd === 'string' ? args.cwd : undefined,
            timeoutSec: args.timeoutSec !== undefined ? Number(args.timeoutSec) : undefined,
            concurrency: args.concurrency !== undefined ? Number(args.concurrency) : undefined,
            sudo: typeof args.sudo === 'boolean' ? args.sudo : undefined,
            redact: typeof args.redact === 'boolean' ? args.redact : undefined,
            permissionCeiling: context?.permissionCeiling,
          });
          break;
        case 'mintcli_vps_logs':
          data = await opsMonitorService.vpsLogs({
            vps: typeof args.vps === 'string' ? args.vps : 'local',
            target: String(args.target || ''),
            source:
              args.source === 'docker' || args.source === 'systemd' || args.source === 'file'
                ? args.source
                : 'auto',
            lines: args.lines !== undefined ? Number(args.lines) : undefined,
            since: typeof args.since === 'string' ? args.since : undefined,
            grep: typeof args.grep === 'string' ? args.grep : undefined,
          });
          break;
        case 'mintcli_vps_read_file':
          data = await opsMonitorService.vpsReadFile({
            vps: typeof args.vps === 'string' ? args.vps : 'local',
            path: String(args.path || ''),
            startLine: args.startLine !== undefined ? Number(args.startLine) : undefined,
            maxLines: args.maxLines !== undefined ? Number(args.maxLines) : undefined,
            maxBytes: args.maxBytes !== undefined ? Number(args.maxBytes) : undefined,
            sudo: typeof args.sudo === 'boolean' ? args.sudo : undefined,
            redact: args.redact === true,
          });
          break;
        case 'mintcli_vps_write_file':
          data = await opsMonitorService.vpsWriteFile({
            vps: typeof args.vps === 'string' ? args.vps : 'local',
            path: String(args.path || ''),
            content: typeof args.content === 'string' ? args.content : '',
            append: args.append === true,
            backup: args.backup !== false,
            mode: typeof args.mode === 'string' ? args.mode : undefined,
            sudo: typeof args.sudo === 'boolean' ? args.sudo : undefined,
            permissionCeiling: context?.permissionCeiling,
          });
          break;
        case 'mintcli_vps_transfer':
          data = await opsMonitorService.vpsTransferFile({
            direction: args.direction === 'pull' ? 'pull' : 'push',
            vps: String(args.vps || ''),
            localPath: String(args.localPath || ''),
            remotePath: String(args.remotePath || ''),
            mode: typeof args.mode === 'string' ? args.mode : undefined,
            sudo: typeof args.sudo === 'boolean' ? args.sudo : undefined,
            permissionCeiling: context?.permissionCeiling,
          });
          break;
        default:
          throw new AppError(`Unknown External MCP tool "${name}".`, { code: 'UNKNOWN_TOOL', statusCode: 404 });
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
        structuredContent: isPlainObject(data) ? data : { items: data },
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
