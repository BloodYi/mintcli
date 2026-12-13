import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type Database from 'better-sqlite3';

import { connectionService } from '@/modules/codex-connections/index.js';
import { appConfigDb, getConnection, sessionsDb } from '@/modules/database/index.js';
import {
  providerAuthService,
  providerCapabilitiesService,
  providerMcpService,
  providerModelsService,
  providerRuntimeService,
  sessionsService,
} from '@/modules/providers/index.js';
import {
  broadcastSessionUpserted,
  chatRunRegistry,
  connectedClients,
  queueOrRunDetachedChatTurn,
  runDetachedChatTurn,
  WS_OPEN_STATE,
} from '@/modules/websocket/index.js';
import { worktreeServices } from '@/modules/worktrees/index.js';
import type { LLMProvider } from '@/shared/types.js';
import { AppError, getModuleDirectory } from '@/shared/utils.js';

import {
  buildDelegatedTaskPrompt,
  buildParentQuestionWakeupPrompt,
  buildParentWakeupPrompt,
  buildQuestionAnswersInput,
  buildWorktreeBranchName,
  DEFAULT_ORCHESTRATOR_CONFIG,
  deriveTaskTitle,
  extractAssistantSummaryFromMessages,
  isInteractiveQuestionTool,
  normalizeDelegatedTaskRole,
  normalizeOrchestratorConfig,
  resolveChildPermissionMode,
  SUPPORTED_ORCHESTRATOR_PROVIDERS,
  type DelegatedTaskIsolation,
  type DelegatedTaskMode,
  type DelegatedTaskRecord,
  type DelegatedTaskRole,
  type DelegatedTaskStatus,
  type OrchestratorConfig,
} from './orchestrator-policy.js';

const __dirname = getModuleDirectory(import.meta.url);
const ORCHESTRATOR_CONFIG_KEY = 'orchestrator_settings';
const ORCHESTRATOR_ANTIGRAVITY_TOKEN_KEY = 'orchestrator_antigravity_bridge_token';
const ORCHESTRATOR_MCP_SERVER_NAME = 'mintcli_orchestrator';
const MAX_ACTIVE_TOKENS = 500;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS delegated_tasks (
  id TEXT PRIMARY KEY,
  parent_session_id TEXT NOT NULL,
  child_session_id TEXT NOT NULL,
  root_session_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  connection_id TEXT,
  connection_name TEXT,
  model TEXT,
  effort TEXT,
  role TEXT NOT NULL DEFAULT 'general',
  title TEXT NOT NULL,
  task_prompt TEXT NOT NULL,
  isolation TEXT NOT NULL DEFAULT 'shared',
  worktree_path TEXT,
  branch_name TEXT,
  permission_mode TEXT NOT NULL DEFAULT 'default',
  mode TEXT NOT NULL DEFAULT 'async',
  status TEXT NOT NULL DEFAULT 'running',
  depth INTEGER NOT NULL DEFAULT 1,
  result_summary TEXT,
  error TEXT,
  wakeup_sent INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_delegated_tasks_parent ON delegated_tasks(parent_session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_delegated_tasks_child ON delegated_tasks(child_session_id);
`;

type DelegatedTaskRow = {
  id: string;
  parent_session_id: string;
  child_session_id: string;
  root_session_id: string;
  provider: string;
  connection_id: string | null;
  connection_name: string | null;
  model: string | null;
  effort: string | null;
  role: string;
  title: string;
  task_prompt: string;
  isolation: string;
  worktree_path: string | null;
  branch_name: string | null;
  permission_mode: string;
  mode: string;
  status: string;
  depth: number;
  result_summary: string | null;
  error: string | null;
  wakeup_sent: number;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
};

export type OrchestratorSessionScope = {
  token: string;
  parentSessionId: string;
  rootSessionId: string;
  provider: LLMProvider;
  permissionMode: string;
  userId: string | number | null;
  projectPath: string | null;
  connectionId?: string | null;
  depth: number;
  updatedAt: number;
};

export type ChildPendingApprovalSummary = {
  taskId: string;
  childSessionId: string;
  childTitle: string;
  childProvider: LLMProvider;
  requestId: string;
  toolName: string;
  input: unknown;
  isQuestion?: boolean;
  parentWoken?: boolean;
  receivedAt?: string;
};

export type SessionTreeRelation = {
  taskId: string;
  parentSessionId: string;
  childSessionId: string;
  rootSessionId: string;
  provider: LLMProvider;
  connectionId?: string | null;
  connectionName?: string | null;
  model: string | null;
  role: DelegatedTaskRole;
  title: string;
  status: DelegatedTaskStatus;
  branchName: string | null;
  createdAt: string;
};

export type DelegateTaskInput = {
  provider?: LLMProvider | 'api';
  connectionId?: string;
  task: string;
  title?: string;
  model?: string;
  effort?: string;
  role?: DelegatedTaskRole | string;
  isolation?: DelegatedTaskIsolation;
  mode?: DelegatedTaskMode;
  permissionMode?: string;
  timeoutSec?: number;
};

export type OrchestratorApiConnectionSummary = {
  id: string;
  connectionId: string;
  name: string;
  agent: 'codex' | 'claude' | 'antigravity' | 'chat';
  provider: LLMProvider;
  protocol: string;
  baseUrl: string;
  defaultModel: string | null;
  authorized: boolean;
  supportsTools: boolean;
};

export type ProviderCapabilitySummary = {
  provider: LLMProvider;
  installed: boolean;
  authenticated: boolean;
  defaultModel: string | null;
  models: Array<{ value: string; label: string }>;
  permissionModes: string[];
  supportsEffort: boolean;
  effortLevels: string[];
};

const initializedDbs = new WeakSet<Database.Database>();
const memoryTasks = new Map<string, DelegatedTaskRecord>();
let memoryConfig: OrchestratorConfig = { ...DEFAULT_ORCHESTRATOR_CONFIG };

const sessionTokens = new Map<string, OrchestratorSessionScope>();
const sessionIdToToken = new Map<string, string>();
const activeTaskPromises = new Map<string, Promise<DelegatedTaskRecord>>();
const cancelledTaskIds = new Set<string>();
const questionWakeSentRequests = new Set<string>();
const pendingChildQuestions = new Map<string, ChildPendingApprovalSummary>();
let latestAntigravitySessionId: string | null = null;
let memoryAntigravityBridgeToken: string | null = null;

function getOrCreateAntigravityBridgeToken(): string {
  if (shouldUseMemoryOnly()) {
    if (!memoryAntigravityBridgeToken) {
      memoryAntigravityBridgeToken = `agy-${randomBytes(24).toString('hex')}`;
    }
    return memoryAntigravityBridgeToken;
  }
  const existing = appConfigDb.get(ORCHESTRATOR_ANTIGRAVITY_TOKEN_KEY);
  if (existing && existing.trim()) {
    return existing.trim();
  }
  const token = `agy-${randomBytes(24).toString('hex')}`;
  appConfigDb.set(ORCHESTRATOR_ANTIGRAVITY_TOKEN_KEY, token);
  return token;
}

function resolveAntigravityMcpConfigPath(): string {
  const custom = process.env.MINTCLI_ANTIGRAVITY_MCP_CONFIG?.trim();
  if (custom) {
    return custom;
  }
  const agyHome = process.env.AGY_HOME?.trim();
  if (agyHome) {
    return path.join(agyHome, 'mcp_config.json');
  }
  return path.join(os.homedir(), '.gemini', 'antigravity', 'mcp_config.json');
}

function shouldUseMemoryOnly(): boolean {
  const isNodeTest =
    process.env.NODE_ENV === 'test'
    || Boolean(process.env.NODE_TEST_CONTEXT)
    || process.execArgv.includes('--test')
    || process.argv.includes('--test');
  return isNodeTest && !process.env.DATABASE_PATH;
}

function openDb(): Database.Database | null {
  if (shouldUseMemoryOnly()) {
    return null;
  }
  try {
    const db = getConnection();
    if (!db.open) {
      return null;
    }
    if (!initializedDbs.has(db)) {
      db.exec(SCHEMA_SQL);
      const columns = db.prepare('PRAGMA table_info(delegated_tasks)').all() as Array<{ name: string }>;
      const columnNames = new Set(columns.map((column) => column.name));
      if (!columnNames.has('connection_id')) {
        db.exec('ALTER TABLE delegated_tasks ADD COLUMN connection_id TEXT');
      }
      if (!columnNames.has('connection_name')) {
        db.exec('ALTER TABLE delegated_tasks ADD COLUMN connection_name TEXT');
      }
      initializedDbs.add(db);
    }
    return db;
  } catch {
    return null;
  }
}

function mapApiAgentToProvider(agent: string): LLMProvider {
  if (agent === 'claude') return 'claude';
  if (agent === 'antigravity') return 'antigravity';
  return 'codex';
}

function listApiConnections(): OrchestratorApiConnectionSummary[] {
  try {
    const listed = connectionService.list();
    return listed.connections
      .filter((item) => item.kind === 'api')
      .map((item) => {
        const agent = (item.agent || (item.protocol === 'chat_completions' ? 'chat' : 'codex')) as
          | 'codex'
          | 'claude'
          | 'antigravity'
          | 'chat';
        return {
          id: item.id,
          connectionId: `api:${item.id}`,
          name: item.name,
          agent,
          provider: mapApiAgentToProvider(agent),
          protocol: item.protocol || 'responses',
          baseUrl: item.baseUrl || '',
          defaultModel: item.model || null,
          authorized: Boolean(item.authorized),
          supportsTools: agent !== 'chat',
        };
      });
  } catch {
    return [];
  }
}

function resolveDelegationTarget(
  rawProvider?: string | null,
  rawConnectionId?: string | null,
): {
  provider: LLMProvider;
  connectionId: string | null;
  connectionName: string | null;
  defaultModel: string | null;
} {
  const normalizedProvider = typeof rawProvider === 'string' ? rawProvider.trim().toLowerCase() : '';
  const trimmedConnectionId = typeof rawConnectionId === 'string' ? rawConnectionId.trim() : '';

  if (trimmedConnectionId) {
    const apiConnections = listApiConnections();
    const isExplicitApi = trimmedConnectionId.startsWith('api:') || normalizedProvider === 'api';
    const rawId = trimmedConnectionId.startsWith('api:') ? trimmedConnectionId.slice(4) : trimmedConnectionId;
    const matchedApi = apiConnections.find((item) => item.connectionId === trimmedConnectionId || item.id === rawId);

    if (matchedApi) {
      if (!matchedApi.authorized) {
        throw new AppError(`Third-party API "${matchedApi.name}" does not have an API key configured.`, {
          code: 'CONNECTION_UNAUTHORIZED',
          statusCode: 400,
        });
      }
      if (normalizedProvider && normalizedProvider !== 'api' && normalizedProvider !== matchedApi.provider) {
        throw new AppError(
          `Third-party API "${matchedApi.name}" runs on provider "${matchedApi.provider}" (agent: ${matchedApi.agent}), not "${normalizedProvider}".`,
          { code: 'PROVIDER_CONNECTION_MISMATCH', statusCode: 400 },
        );
      }
      return {
        provider: matchedApi.provider,
        connectionId: matchedApi.connectionId,
        connectionName: matchedApi.name,
        defaultModel: matchedApi.defaultModel,
      };
    }

    if (isExplicitApi) {
      throw new AppError(`Third-party API connection "${trimmedConnectionId}" was not found.`, {
        code: 'CONNECTION_NOT_FOUND',
        statusCode: 404,
      });
    }

    if (!(SUPPORTED_ORCHESTRATOR_PROVIDERS as readonly string[]).includes(normalizedProvider)) {
      throw new AppError(
        `Unsupported provider "${rawProvider ?? ''}". Choose one of: ${SUPPORTED_ORCHESTRATOR_PROVIDERS.join(', ')}, or pass a third-party API connectionId (e.g. "api:<id>").`,
        { code: 'UNSUPPORTED_PROVIDER', statusCode: 400 },
      );
    }

    const prefix = `${normalizedProvider}:`;
    const accountId = trimmedConnectionId.startsWith(prefix)
      ? trimmedConnectionId.slice(prefix.length)
      : trimmedConnectionId;

    return {
      provider: normalizedProvider as LLMProvider,
      connectionId: accountId || null,
      connectionName: null,
      defaultModel: null,
    };
  }

  if (!(SUPPORTED_ORCHESTRATOR_PROVIDERS as readonly string[]).includes(normalizedProvider)) {
    throw new AppError(
      `Unsupported provider "${rawProvider ?? ''}". Choose one of: ${SUPPORTED_ORCHESTRATOR_PROVIDERS.join(', ')}, or pass a third-party API connectionId (e.g. "api:<id>").`,
      { code: 'UNSUPPORTED_PROVIDER', statusCode: 400 },
    );
  }

  return {
    provider: normalizedProvider as LLMProvider,
    connectionId: null,
    connectionName: null,
    defaultModel: null,
  };
}

function rowToRecord(row: DelegatedTaskRow): DelegatedTaskRecord {
  return {
    id: row.id,
    parentSessionId: row.parent_session_id,
    childSessionId: row.child_session_id,
    rootSessionId: row.root_session_id,
    provider: row.provider as LLMProvider,
    connectionId: row.connection_id ?? null,
    connectionName: row.connection_name ?? null,
    model: row.model,
    effort: row.effort,
    role: normalizeDelegatedTaskRole(row.role),
    title: row.title,
    taskPrompt: row.task_prompt,
    isolation: row.isolation === 'worktree' ? 'worktree' : 'shared',
    worktreePath: row.worktree_path,
    branchName: row.branch_name,
    permissionMode: row.permission_mode || 'default',
    mode: row.mode === 'wait' ? 'wait' : 'async',
    status: row.status as DelegatedTaskStatus,
    depth: Number(row.depth) || 1,
    resultSummary: row.result_summary,
    error: row.error,
    wakeupSent: row.wakeup_sent === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  };
}

function insertTask(record: DelegatedTaskRecord): void {
  const db = openDb();
  if (!db) {
    memoryTasks.set(record.id, { ...record });
    return;
  }
  db.prepare(`
    INSERT INTO delegated_tasks (
      id, parent_session_id, child_session_id, root_session_id,
      provider, connection_id, connection_name, model, effort, role, title, task_prompt,
      isolation, worktree_path, branch_name, permission_mode, mode,
      status, depth, result_summary, error, wakeup_sent,
      created_at, updated_at, completed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    record.id,
    record.parentSessionId,
    record.childSessionId,
    record.rootSessionId,
    record.provider,
    record.connectionId,
    record.connectionName,
    record.model,
    record.effort,
    record.role,
    record.title,
    record.taskPrompt,
    record.isolation,
    record.worktreePath,
    record.branchName,
    record.permissionMode,
    record.mode,
    record.status,
    record.depth,
    record.resultSummary,
    record.error,
    record.wakeupSent ? 1 : 0,
    record.createdAt,
    record.updatedAt,
    record.completedAt,
  );
}

function updateTask(
  taskId: string,
  patch: Partial<Pick<DelegatedTaskRecord, 'status' | 'resultSummary' | 'error' | 'wakeupSent' | 'completedAt' | 'mode'>>,
): DelegatedTaskRecord | null {
  const existing = getTaskById(taskId);
  if (!existing) {
    return null;
  }
  const now = new Date().toISOString();
  const next: DelegatedTaskRecord = {
    ...existing,
    ...patch,
    updatedAt: now,
  };

  const db = openDb();
  if (!db) {
    memoryTasks.set(taskId, next);
    return next;
  }
  db.prepare(`
    UPDATE delegated_tasks
    SET status = ?, result_summary = ?, error = ?, wakeup_sent = ?, completed_at = ?, mode = ?, updated_at = ?
    WHERE id = ?
  `).run(
    next.status,
    next.resultSummary,
    next.error,
    next.wakeupSent ? 1 : 0,
    next.completedAt,
    next.mode,
    next.updatedAt,
    taskId,
  );
  return next;
}

function getTaskById(taskId: string): DelegatedTaskRecord | null {
  const db = openDb();
  if (!db) {
    const record = memoryTasks.get(taskId);
    return record ? { ...record } : null;
  }
  const row = db.prepare('SELECT * FROM delegated_tasks WHERE id = ? LIMIT 1').get(taskId) as DelegatedTaskRow | undefined;
  return row ? rowToRecord(row) : null;
}

function getTaskByChildSessionId(childSessionId: string): DelegatedTaskRecord | null {
  const db = openDb();
  if (!db) {
    for (const record of memoryTasks.values()) {
      if (record.childSessionId === childSessionId) {
        return { ...record };
      }
    }
    return null;
  }
  const row = db
    .prepare('SELECT * FROM delegated_tasks WHERE child_session_id = ? ORDER BY created_at DESC LIMIT 1')
    .get(childSessionId) as DelegatedTaskRow | undefined;
  return row ? rowToRecord(row) : null;
}

function listTasksByParentSessionId(parentSessionId: string): DelegatedTaskRecord[] {
  const db = openDb();
  if (!db) {
    return Array.from(memoryTasks.values())
      .filter((record) => record.parentSessionId === parentSessionId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((record) => ({ ...record }));
  }
  const rows = db
    .prepare('SELECT * FROM delegated_tasks WHERE parent_session_id = ? ORDER BY created_at DESC LIMIT 50')
    .all(parentSessionId) as DelegatedTaskRow[];
  return rows.map(rowToRecord);
}

function countRunningTasksForParent(parentSessionId: string): number {
  const db = openDb();
  if (!db) {
    let count = 0;
    for (const record of memoryTasks.values()) {
      if (record.parentSessionId === parentSessionId && (record.status === 'running' || record.status === 'queued')) {
        count += 1;
      }
    }
    return count;
  }
  const row = db
    .prepare(`SELECT COUNT(*) AS count FROM delegated_tasks WHERE parent_session_id = ? AND status IN ('queued', 'running')`)
    .get(parentSessionId) as { count: number } | undefined;
  return Number(row?.count ?? 0);
}

function broadcastEvent(payload: Record<string, unknown>): void {
  const serialized = JSON.stringify(payload);
  connectedClients.forEach((client) => {
    if (client.readyState === WS_OPEN_STATE) {
      try {
        client.send(serialized);
      } catch {
        // Ignore broken client sockets.
      }
    }
  });
}

function broadcastTaskUpdated(task: DelegatedTaskRecord): void {
  broadcastEvent({
    kind: 'orchestrator_task_updated',
    parentSessionId: task.parentSessionId,
    childSessionId: task.childSessionId,
    task,
    timestamp: new Date().toISOString(),
  });
}

function getMcpApiUrl(): string {
  const port = process.env.SERVER_PORT || process.env.PORT || '3001';
  return `http://127.0.0.1:${port}/api/orchestrator-mcp`;
}

function getMcpCommand(): { command: string; args: string[] } {
  const compiledScriptPath = path.join(__dirname, 'orchestrator-mcp.js');
  if (fs.existsSync(compiledScriptPath)) {
    return {
      command: process.execPath,
      args: [compiledScriptPath],
    };
  }
  return {
    command: 'mintcli',
    args: ['orchestrator-mcp'],
  };
}

function pruneSessionTokens(): void {
  if (sessionTokens.size <= MAX_ACTIVE_TOKENS) {
    return;
  }
  const entries = Array.from(sessionTokens.entries()).sort((a, b) => a[1].updatedAt - b[1].updatedAt);
  const toDelete = entries.length - MAX_ACTIVE_TOKENS;
  for (let index = 0; index < toDelete; index += 1) {
    const [token, scope] = entries[index];
    sessionTokens.delete(token);
    if (sessionIdToToken.get(scope.parentSessionId) === token) {
      sessionIdToToken.delete(scope.parentSessionId);
    }
  }
}

async function readChildAssistantSummary(childSessionId: string): Promise<string | null> {
  const run = chatRunRegistry.getRun(childSessionId);
  if (run && run.events.length > 0) {
    const fromLive = extractAssistantSummaryFromMessages(run.events);
    if (fromLive) {
      return fromLive;
    }
  }
  try {
    const history = await sessionsService.fetchHistory(childSessionId, { limit: 40, offset: 0 });
    return extractAssistantSummaryFromMessages(history.messages);
  } catch {
    return null;
  }
}

function buildPendingApprovalsForChildren(parentSessionId: string): ChildPendingApprovalSummary[] {
  const children = listTasksByParentSessionId(parentSessionId);
  const results: ChildPendingApprovalSummary[] = [];

  for (const child of children) {
    if (child.status !== 'running' && child.status !== 'queued') {
      continue;
    }
    const pending = providerRuntimeService.getPendingApprovalsForSession(child.childSessionId);
    for (const raw of pending) {
      if (!raw || typeof raw !== 'object') continue;
      const entry = raw as Record<string, unknown>;
      const requestId = typeof entry.requestId === 'string' ? entry.requestId : '';
      const toolName = typeof entry.toolName === 'string' ? entry.toolName : '';
      if (!requestId || !toolName) continue;
      results.push({
        taskId: child.id,
        childSessionId: child.childSessionId,
        childTitle: child.title,
        childProvider: child.provider,
        requestId,
        toolName,
        input: entry.input,
        isQuestion: isInteractiveQuestionTool(toolName),
        parentWoken: questionWakeSentRequests.has(requestId),
        receivedAt: entry.receivedAt instanceof Date
          ? entry.receivedAt.toISOString()
          : typeof entry.receivedAt === 'string'
            ? entry.receivedAt
            : undefined,
      });
    }
  }

  return results;
}

export const orchestratorService = {
  getConfig(): OrchestratorConfig {
    if (shouldUseMemoryOnly()) {
      return { ...memoryConfig };
    }
    try {
      const raw = appConfigDb.get(ORCHESTRATOR_CONFIG_KEY);
      if (!raw) {
        return { ...DEFAULT_ORCHESTRATOR_CONFIG };
      }
      return normalizeOrchestratorConfig(JSON.parse(raw) as Partial<OrchestratorConfig>);
    } catch {
      return { ...DEFAULT_ORCHESTRATOR_CONFIG };
    }
  },

  updateConfig(patch: Partial<OrchestratorConfig>): OrchestratorConfig {
    const merged = normalizeOrchestratorConfig({ ...this.getConfig(), ...patch });
    if (shouldUseMemoryOnly()) {
      memoryConfig = merged;
      return { ...merged };
    }
    appConfigDb.set(ORCHESTRATOR_CONFIG_KEY, JSON.stringify(merged));
    return merged;
  },

  /**
   * Marks stale `running` / `queued` delegated tasks from a previous server
   * process as failed on startup so the UI never displays zombie spinners.
   */
  recoverStaleTasks(): number {
    const db = openDb();
    if (!db) {
      return 0;
    }
    const now = new Date().toISOString();
    const info = db.prepare(`
      UPDATE delegated_tasks
      SET status = 'failed',
          error = COALESCE(error, 'Server restarted while sub-agent was running.'),
          completed_at = COALESCE(completed_at, ?),
          updated_at = ?
      WHERE status IN ('queued', 'running')
    `).run(now, now);
    return Number(info.changes ?? 0);
  },

  /**
   * Issues or refreshes the per-session ephemeral MCP token and returns runtime
   * injection options for Claude, Codex, Cursor, and OpenCode.
   *
   * Leaf sub-agents that have reached `maxDepth` receive no orchestrator MCP
   * injection, saving context tokens and preventing unbounded recursion.
   */
  prepareRunForSession(input: {
    sessionId: string;
    provider: LLMProvider;
    userId: string | number | null;
    permissionMode?: string;
    projectPath?: string;
    connectionId?: string;
  }) {
    const config = this.getConfig();
    if (!config.enabled) {
      return null;
    }

    const parentTask = getTaskByChildSessionId(input.sessionId);
    const depth = parentTask ? parentTask.depth : 0;
    const rootSessionId = parentTask ? parentTask.rootSessionId : input.sessionId;
    if (depth >= config.maxDepth) {
      return null;
    }

    const existingToken = sessionIdToToken.get(input.sessionId);
    const token = existingToken || randomBytes(32).toString('hex');
    const fallbackPermissionMode =
      providerCapabilitiesService.getProviderCapabilities(input.provider).defaultPermissionMode || 'default';
    const scope: OrchestratorSessionScope = {
      token,
      parentSessionId: input.sessionId,
      rootSessionId,
      provider: input.provider,
      permissionMode: input.permissionMode || fallbackPermissionMode,
      userId: input.userId,
      projectPath: input.projectPath || null,
      connectionId: input.connectionId ?? null,
      depth,
      updatedAt: Date.now(),
    };
    sessionTokens.set(token, scope);
    sessionIdToToken.set(input.sessionId, token);
    if (input.provider === 'antigravity') {
      latestAntigravitySessionId = input.sessionId;
    }
    pruneSessionTokens();

    const apiUrl = getMcpApiUrl();
    const { command, args } = getMcpCommand();
    const env = {
      MINTCLI_ORCHESTRATOR_API_URL: apiUrl,
      MINTCLI_ORCHESTRATOR_TOKEN: token,
    };

    return {
      extraMcpServers: {
        [ORCHESTRATOR_MCP_SERVER_NAME]: {
          command,
          args,
          env,
        },
      },
      extraEnv: env,
      orchestratorAutoAllow: true,
    };
  },

  resolveSessionToken(token: string): OrchestratorSessionScope | null {
    if (!token) {
      return null;
    }
    const direct = sessionTokens.get(token);
    if (direct) {
      return direct;
    }
    // Support Antigravity native static MCP fallback bridge token by binding
    // to the active or most recently prepared Antigravity session.
    const bridgeToken = getOrCreateAntigravityBridgeToken();
    if (token === bridgeToken) {
      return this.resolveAntigravityFallbackScope();
    }
    return null;
  },

  resolveAntigravityFallbackScope(): OrchestratorSessionScope | null {
    const runningAgy = Array.from(sessionTokens.values())
      .filter((scope) => scope.provider === 'antigravity' && chatRunRegistry.isProcessing(scope.parentSessionId))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    if (runningAgy.length > 0) {
      return runningAgy[0];
    }
    if (latestAntigravitySessionId) {
      const token = sessionIdToToken.get(latestAntigravitySessionId);
      const scope = token ? sessionTokens.get(token) : null;
      if (scope) {
        return scope;
      }
    }
    const recentAgy = Array.from(sessionTokens.values())
      .filter((scope) => scope.provider === 'antigravity')
      .sort((a, b) => b.updatedAt - a.updatedAt);
    return recentAgy[0] ?? null;
  },

  listParentChildRelations(limit = 200): SessionTreeRelation[] {
    const safeLimit = Math.min(500, Math.max(1, Math.round(limit)));
    const db = openDb();
    const records: DelegatedTaskRecord[] = db
      ? (db
          .prepare('SELECT * FROM delegated_tasks ORDER BY created_at DESC LIMIT ?')
          .all(safeLimit) as DelegatedTaskRow[]
        ).map(rowToRecord)
      : Array.from(memoryTasks.values())
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
          .slice(0, safeLimit);

    return records.map((record) => ({
      taskId: record.id,
      parentSessionId: record.parentSessionId,
      childSessionId: record.childSessionId,
      rootSessionId: record.rootSessionId,
      provider: record.provider,
      connectionId: record.connectionId,
      connectionName: record.connectionName,
      model: record.model,
      role: record.role,
      title: record.title,
      status: record.status,
      branchName: record.branchName,
      createdAt: record.createdAt,
    }));
  },

  answerChildQuestion(
    scope: OrchestratorSessionScope | null,
    input: {
      taskId: string;
      requestId: string;
      answers?: Record<string, string>;
      answerText?: string;
      allow?: boolean;
      message?: string;
    },
  ): {
    resolved: boolean;
    alreadyResolved?: boolean;
    taskId: string;
    requestId: string;
    note?: string;
  } {
    const task = getTaskById(input.taskId);
    if (!task) {
      throw new AppError(`Delegated task "${input.taskId}" was not found.`, {
        code: 'TASK_NOT_FOUND',
        statusCode: 404,
      });
    }
    if (scope && task.parentSessionId !== scope.parentSessionId) {
      throw new AppError(`Delegated task "${input.taskId}" does not belong to this session.`, {
        code: 'TASK_ACCESS_DENIED',
        statusCode: 403,
      });
    }
    const requestId = String(input.requestId || '').trim();
    if (!requestId) {
      throw new AppError('requestId is required.', {
        code: 'REQUEST_ID_REQUIRED',
        statusCode: 400,
      });
    }

    const pending = providerRuntimeService.getPendingApprovalsForSession(task.childSessionId);
    const matching = pending.find(
      (entry) => entry && typeof entry === 'object' && (entry as Record<string, unknown>).requestId === requestId,
    ) as Record<string, unknown> | undefined;
    const cached = pendingChildQuestions.get(requestId);

    if (!matching && !cached) {
      return {
        resolved: false,
        alreadyResolved: true,
        taskId: task.id,
        requestId,
        note: 'This question is no longer pending (it may have already been answered by the user or cancelled).',
      };
    }

    const originalInput = matching ? matching.input : cached?.input;
    const allow = input.allow !== false;
    const updatedInput = allow
      ? buildQuestionAnswersInput(originalInput, input.answers, input.answerText)
      : undefined;

    providerRuntimeService.resolveToolApproval(requestId, {
      allow,
      ...(updatedInput ? { updatedInput } : {}),
      ...(input.message ? { message: input.message } : {}),
    });

    questionWakeSentRequests.delete(requestId);
    pendingChildQuestions.delete(requestId);
    broadcastEvent({
      kind: 'orchestrator_child_permission',
      parentSessionId: task.parentSessionId,
      taskId: task.id,
      childSessionId: task.childSessionId,
      childTitle: task.title,
      childProvider: task.provider,
      eventKind: 'permission_resolved',
      requestId,
      toolName: (matching?.toolName as string | undefined) ?? cached?.toolName ?? 'AskUserQuestion',
      isQuestion: true,
      timestamp: new Date().toISOString(),
    });

    return {
      resolved: true,
      taskId: task.id,
      requestId,
      note: 'Answer delivered to the delegated sub-agent.',
    };
  },

  /**
   * Builds a scope for an authenticated human UI call acting on a session.
   */
  buildUiScopeForSession(
    sessionId: string,
    userId: string | number | null,
    permissionMode = 'default',
  ): OrchestratorSessionScope {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }
    const parentTask = getTaskByChildSessionId(sessionId);
    const existingToken = sessionIdToToken.get(sessionId);
    const existingScope = existingToken ? sessionTokens.get(existingToken) : undefined;
    return {
      token: existingToken ?? 'ui',
      parentSessionId: sessionId,
      rootSessionId: parentTask ? parentTask.rootSessionId : sessionId,
      provider: session.provider as LLMProvider,
      permissionMode: existingScope?.permissionMode || permissionMode,
      userId,
      projectPath: session.project_path ?? null,
      connectionId: existingScope?.connectionId ?? null,
      depth: parentTask ? parentTask.depth : 0,
      updatedAt: Date.now(),
    };
  },

  async getCapabilities(scope?: OrchestratorSessionScope): Promise<{
    enabled: boolean;
    limits: {
      maxConcurrencyPerParent: number;
      maxDepth: number;
      currentDepth: number;
      canDelegate: boolean;
      defaultWaitTimeoutSec: number;
    };
    providers: ProviderCapabilitySummary[];
    apiConnections: OrchestratorApiConnectionSummary[];
  }> {
    const config = this.getConfig();
    const currentDepth = scope?.depth ?? 0;

    const providers = await Promise.all(
      SUPPORTED_ORCHESTRATOR_PROVIDERS.map(async (provider): Promise<ProviderCapabilitySummary> => {
        let installed = false;
        let authenticated = false;
        try {
          const auth = await providerAuthService.getProviderAuthStatus(provider);
          installed = Boolean(auth.installed);
          authenticated = Boolean(auth.authenticated);
        } catch {
          // Keep defaults if probe fails.
        }

        let defaultModel: string | null = null;
        let models: Array<{ value: string; label: string }> = [];
        try {
          const catalog = await providerModelsService.getProviderModels(provider);
          defaultModel = catalog.DEFAULT ?? null;
          models = (catalog.OPTIONS ?? []).map((option) => ({
            value: option.value,
            label: option.label || option.value,
          }));
        } catch {
          // Keep empty catalog if unavailable.
        }

        const caps = providerCapabilitiesService.getProviderCapabilities(provider);
        return {
          provider,
          installed,
          authenticated,
          defaultModel,
          models,
          permissionModes: [...caps.permissionModes],
          supportsEffort: caps.supportsEffort,
          effortLevels: [...caps.effortLevels],
        };
      }),
    );

    return {
      enabled: config.enabled,
      limits: {
        maxConcurrencyPerParent: config.maxConcurrencyPerParent,
        maxDepth: config.maxDepth,
        currentDepth,
        canDelegate: config.enabled && currentDepth < config.maxDepth,
        defaultWaitTimeoutSec: config.defaultWaitTimeoutSec,
      },
      providers,
      apiConnections: listApiConnections(),
    };
  },

  async delegateTask(
    scope: OrchestratorSessionScope,
    input: DelegateTaskInput,
  ): Promise<{ task: DelegatedTaskRecord; timedOut?: boolean; note?: string }> {
    const config = this.getConfig();
    if (!config.enabled) {
      throw new AppError('Cross-provider sub-agent delegation is disabled in settings.', {
        code: 'ORCHESTRATOR_DISABLED',
        statusCode: 403,
      });
    }

    if (scope.depth >= config.maxDepth) {
      throw new AppError(
        `Maximum sub-agent nesting depth (${config.maxDepth}) reached; nested delegation is not permitted.`,
        { code: 'MAX_DEPTH_EXCEEDED', statusCode: 403 },
      );
    }

    const activeCount = countRunningTasksForParent(scope.parentSessionId);
    if (activeCount >= config.maxConcurrencyPerParent) {
      throw new AppError(
        `Parent session already has ${activeCount} active sub-agents (limit: ${config.maxConcurrencyPerParent}). Wait for one to finish or cancel an existing task.`,
        { code: 'MAX_CONCURRENCY_EXCEEDED', statusCode: 429 },
      );
    }

    const resolvedTarget = resolveDelegationTarget(input.provider, input.connectionId);
    const targetProvider = resolvedTarget.provider;
    if (!providerRuntimeService.hasRuntime(targetProvider)) {
      throw new AppError(`Provider runtime "${targetProvider}" is not registered.`, {
        code: 'PROVIDER_UNAVAILABLE',
        statusCode: 400,
      });
    }

    const taskPrompt = String(input.task || '').trim();
    if (!taskPrompt) {
      throw new AppError('task is required and must be a non-empty string.', {
        code: 'TASK_REQUIRED',
        statusCode: 400,
      });
    }

    const caps = providerCapabilitiesService.getProviderCapabilities(targetProvider);
    const childPermissionMode = resolveChildPermissionMode({
      parentMode: scope.permissionMode,
      requestedMode: input.permissionMode,
      supportedModes: caps.permissionModes,
      targetProvider,
    });

    const parentSession = sessionsDb.getSessionById(scope.parentSessionId);
    const baseProjectPath = scope.projectPath || parentSession?.project_path || '';
    if (!baseProjectPath) {
      throw new AppError('Unable to resolve workspace project path for parent session.', {
        code: 'PROJECT_PATH_REQUIRED',
        statusCode: 400,
      });
    }

    const taskId = `task_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const role = normalizeDelegatedTaskRole(input.role);
    const title = deriveTaskTitle(taskPrompt, input.title);
    const isolation: DelegatedTaskIsolation = input.isolation === 'worktree' ? 'worktree' : 'shared';
    const mode: DelegatedTaskMode = input.mode === 'wait' ? 'wait' : 'async';

    let targetProjectPath = baseProjectPath;
    let worktreePath: string | null = null;
    let branchName: string | null = null;

    if (isolation === 'worktree') {
      const candidateBranch = buildWorktreeBranchName(title, taskId);
      try {
        const created = await worktreeServices.createAndOpen({
          projectPath: baseProjectPath,
          branch: candidateBranch,
        });
        targetProjectPath = created.worktreePath;
        worktreePath = created.worktreePath;
        branchName = created.branch;
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new AppError(
          `Failed to create isolated git worktree: ${reason}. Retry with isolation: "shared" if this workspace is not a git repository.`,
          { code: 'WORKTREE_CREATE_FAILED', statusCode: 400 },
        );
      }
    }

    const childSessionTitle = `[${role}${resolvedTarget.connectionName ? ` · ${resolvedTarget.connectionName}` : ''}] ${title}`.slice(0, 80);
    const createdSession = sessionsService.createAppSession(
      targetProvider,
      targetProjectPath,
      childSessionTitle,
    );

    const requestedModel = (typeof input.model === 'string' && input.model.trim() ? input.model.trim() : null)
      ?? resolvedTarget.defaultModel;
    const requestedEffort = typeof input.effort === 'string' && input.effort.trim() ? input.effort.trim() : null;
    if (requestedModel) {
      providerModelsService.setSessionModel(targetProvider, createdSession.sessionId, requestedModel);
    }
    if (requestedEffort) {
      providerModelsService.setSessionEffort(targetProvider, createdSession.sessionId, requestedEffort);
    }
    void broadcastSessionUpserted(createdSession.sessionId).catch(() => undefined);

    const now = new Date().toISOString();
    const record: DelegatedTaskRecord = {
      id: taskId,
      parentSessionId: scope.parentSessionId,
      childSessionId: createdSession.sessionId,
      rootSessionId: scope.rootSessionId,
      provider: targetProvider,
      connectionId: resolvedTarget.connectionId,
      connectionName: resolvedTarget.connectionName,
      model: requestedModel,
      effort: requestedEffort,
      role,
      title,
      taskPrompt,
      isolation,
      worktreePath,
      branchName,
      permissionMode: childPermissionMode,
      mode,
      status: 'running',
      depth: scope.depth + 1,
      resultSummary: null,
      error: null,
      wakeupSent: false,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    };

    insertTask(record);
    broadcastTaskUpdated(record);

    const childPrompt = buildDelegatedTaskPrompt({
      task: taskPrompt,
      role,
      title,
      worktreePath,
      branchName,
    });

    const completionPromise = this._launchChildTurn(record, scope, childPrompt, {
      suppressWakeupOnFinish: mode === 'wait',
    });

    if (mode === 'wait') {
      const timeoutSec = Number.isFinite(Number(input.timeoutSec))
        ? Math.min(600, Math.max(10, Math.round(Number(input.timeoutSec))))
        : config.defaultWaitTimeoutSec;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const raceResult = await Promise.race([
        completionPromise.then((finished) => ({ timedOut: false as const, task: finished })),
        new Promise<{ timedOut: true; task: DelegatedTaskRecord }>((resolve) => {
          timer = setTimeout(() => {
            // Switch to async wake-up so the parent still receives the result when it finishes later.
            const latest = updateTask(taskId, { mode: 'async', wakeupSent: false }) ?? getTaskById(taskId) ?? record;
            resolve({ timedOut: true, task: latest });
          }, timeoutSec * 1000);
          timer.unref?.();
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });

      if (raceResult.timedOut) {
        return {
          task: raceResult.task,
          timedOut: true,
          note: `Sub-agent is still running after ${timeoutSec}s. It will continue in the background and report back automatically when complete; you can also inspect it with task_status.`,
        };
      }

      return { task: raceResult.task };
    }

    return {
      task: record,
      note: 'Sub-agent started asynchronously. You will receive an automatic completion report in this session once it finishes, or you can inspect progress via task_status.',
    };
  },

  _launchChildTurn(
    record: DelegatedTaskRecord,
    scope: OrchestratorSessionScope,
    prompt: string,
    opts: { suppressWakeupOnFinish: boolean },
  ): Promise<DelegatedTaskRecord> {
    const turnPromise = (async (): Promise<DelegatedTaskRecord> => {
      let runError: string | null = null;
      try {
        const result = await runDetachedChatTurn(
          {
            sessionId: record.childSessionId,
            userId: scope.userId,
            content: prompt,
            options: {
              ...(record.connectionId ? { connectionId: record.connectionId } : {}),
              ...(record.model ? { model: record.model } : {}),
              ...(record.effort ? { effort: record.effort } : {}),
              permissionMode: record.permissionMode,
              cwd: record.worktreePath || scope.projectPath || undefined,
              projectPath: record.worktreePath || scope.projectPath || undefined,
            },
          },
          { runtime: providerRuntimeService },
        );
        if (!result.started || result.error) {
          runError = result.error || 'Failed to start sub-agent turn.';
        }
      } catch (error) {
        runError = error instanceof Error ? error.message : String(error);
      }

      const current = getTaskById(record.id);
      if (!current || cancelledTaskIds.has(record.id) || current.status === 'cancelled') {
        cancelledTaskIds.delete(record.id);
        return current ?? { ...record, status: 'cancelled' };
      }

      const summary = await readChildAssistantSummary(record.childSessionId);
      const finalStatus: DelegatedTaskStatus = runError ? 'failed' : 'completed';
      const shouldWakeup =
        current.mode === 'async'
        && !current.wakeupSent
        && !(opts.suppressWakeupOnFinish && current.mode !== 'async');

      const updated = updateTask(record.id, {
        status: finalStatus,
        resultSummary: summary,
        error: runError,
        completedAt: new Date().toISOString(),
        wakeupSent: shouldWakeup ? true : current.wakeupSent,
      }) ?? {
        ...current,
        status: finalStatus,
        resultSummary: summary,
        error: runError,
        completedAt: new Date().toISOString(),
      };

      broadcastTaskUpdated(updated);

      if (shouldWakeup) {
        void queueOrRunDetachedChatTurn(
          {
            sessionId: updated.parentSessionId,
            userId: scope.userId,
            content: buildParentWakeupPrompt(updated),
            options: {
              permissionMode: scope.permissionMode,
              ...(scope.connectionId ? { connectionId: scope.connectionId } : {}),
            },
          },
          { runtime: providerRuntimeService },
        ).catch((error) => {
          console.warn('[Orchestrator] Failed to wake parent session:', error instanceof Error ? error.message : error);
        });
      }

      return updated;
    })().finally(() => {
      if (activeTaskPromises.get(record.id) === turnPromise) {
        activeTaskPromises.delete(record.id);
      }
    });

    activeTaskPromises.set(record.id, turnPromise);
    return turnPromise;
  },

  async getTaskStatus(taskId: string, parentSessionId?: string): Promise<{
    task: DelegatedTaskRecord;
    isProcessing: boolean;
    pendingApprovals: unknown[];
    latestSummary: string | null;
  }> {
    const task = getTaskById(taskId);
    if (!task) {
      throw new AppError(`Delegated task "${taskId}" was not found.`, {
        code: 'TASK_NOT_FOUND',
        statusCode: 404,
      });
    }
    if (parentSessionId && task.parentSessionId !== parentSessionId) {
      throw new AppError(`Delegated task "${taskId}" does not belong to this session.`, {
        code: 'TASK_ACCESS_DENIED',
        statusCode: 403,
      });
    }

    const isProcessing = chatRunRegistry.isProcessing(task.childSessionId);
    const pendingApprovals = providerRuntimeService.getPendingApprovalsForSession(task.childSessionId);
    const latestSummary = task.resultSummary ?? (await readChildAssistantSummary(task.childSessionId));

    return {
      task,
      isProcessing,
      pendingApprovals,
      latestSummary,
    };
  },

  getSessionTasksPayload(sessionId: string): {
    tasks: DelegatedTaskRecord[];
    parentTask: DelegatedTaskRecord | null;
    childApprovals: ChildPendingApprovalSummary[];
  } {
    return {
      tasks: listTasksByParentSessionId(sessionId),
      parentTask: getTaskByChildSessionId(sessionId),
      childApprovals: buildPendingApprovalsForChildren(sessionId),
    };
  },

  async sendToTask(
    scope: OrchestratorSessionScope,
    input: { taskId: string; message: string; mode?: DelegatedTaskMode; timeoutSec?: number },
  ): Promise<{ task: DelegatedTaskRecord; timedOut?: boolean; note?: string }> {
    const task = getTaskById(input.taskId);
    if (!task) {
      throw new AppError(`Delegated task "${input.taskId}" was not found.`, {
        code: 'TASK_NOT_FOUND',
        statusCode: 404,
      });
    }
    if (task.parentSessionId !== scope.parentSessionId) {
      throw new AppError(`Delegated task "${input.taskId}" does not belong to this session.`, {
        code: 'TASK_ACCESS_DENIED',
        statusCode: 403,
      });
    }

    const message = String(input.message || '').trim();
    if (!message) {
      throw new AppError('message is required.', { code: 'MESSAGE_REQUIRED', statusCode: 400 });
    }

    if (chatRunRegistry.isProcessing(task.childSessionId)) {
      throw new AppError('Sub-agent is currently busy running a turn. Wait for completion or cancel it first.', {
        code: 'TASK_BUSY',
        statusCode: 409,
      });
    }

    const nextMode: DelegatedTaskMode = input.mode === 'wait' ? 'wait' : 'async';
    cancelledTaskIds.delete(task.id);
    const updated = updateTask(task.id, {
      status: 'running',
      error: null,
      completedAt: null,
      wakeupSent: false,
      mode: nextMode,
    }) ?? task;
    broadcastTaskUpdated(updated);

    const completionPromise = this._launchChildTurn(updated, scope, message, {
      suppressWakeupOnFinish: nextMode === 'wait',
    });

    if (nextMode === 'wait') {
      const config = this.getConfig();
      const timeoutSec = Number.isFinite(Number(input.timeoutSec))
        ? Math.min(600, Math.max(10, Math.round(Number(input.timeoutSec))))
        : config.defaultWaitTimeoutSec;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const raceResult = await Promise.race([
        completionPromise.then((finished) => ({ timedOut: false as const, task: finished })),
        new Promise<{ timedOut: true; task: DelegatedTaskRecord }>((resolve) => {
          timer = setTimeout(() => {
            const latest = updateTask(task.id, { mode: 'async', wakeupSent: false }) ?? getTaskById(task.id) ?? updated;
            resolve({ timedOut: true, task: latest });
          }, timeoutSec * 1000);
          timer.unref?.();
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });

      if (raceResult.timedOut) {
        return {
          task: raceResult.task,
          timedOut: true,
          note: `Sub-agent follow-up is still running after ${timeoutSec}s and will report back automatically when done.`,
        };
      }
      return { task: raceResult.task };
    }

    return {
      task: updated,
      note: 'Follow-up sent to sub-agent asynchronously.',
    };
  },

  async cancelTask(
    taskId: string,
    opts?: { parentSessionId?: string; reason?: string },
  ): Promise<DelegatedTaskRecord> {
    const task = getTaskById(taskId);
    if (!task) {
      throw new AppError(`Delegated task "${taskId}" was not found.`, {
        code: 'TASK_NOT_FOUND',
        statusCode: 404,
      });
    }
    if (opts?.parentSessionId && task.parentSessionId !== opts.parentSessionId) {
      throw new AppError(`Delegated task "${taskId}" does not belong to this session.`, {
        code: 'TASK_ACCESS_DENIED',
        statusCode: 403,
      });
    }

    cancelledTaskIds.add(task.id);

    // Cascade cancel any nested grandchildren first.
    await this.cancelChildrenForParent(task.childSessionId, 'Parent sub-agent was cancelled.');

    if (chatRunRegistry.isProcessing(task.childSessionId)) {
      try {
        await providerRuntimeService.abort(task.provider, task.childSessionId);
      } catch {
        // Proceed with synthetic completion below.
      }
      chatRunRegistry.completeRun(task.childSessionId, { exitCode: 0, aborted: true });
    }

    const updated = updateTask(task.id, {
      status: 'cancelled',
      error: opts?.reason || 'Cancelled.',
      completedAt: new Date().toISOString(),
      wakeupSent: true,
    }) ?? { ...task, status: 'cancelled' as const };

    broadcastTaskUpdated(updated);
    return updated;
  },

  /**
   * Cascade-aborts all active sub-agents spawned by a parent session when the
   * user clicks Stop on the parent.
   */
  async cancelChildrenForParent(parentSessionId: string, reason = 'Parent session stopped.'): Promise<number> {
    const children = listTasksByParentSessionId(parentSessionId).filter(
      (task) => task.status === 'running' || task.status === 'queued',
    );
    let cancelled = 0;
    for (const child of children) {
      try {
        await this.cancelTask(child.id, { reason });
        cancelled += 1;
      } catch {
        // Best-effort cascade abort.
      }
    }
    return cancelled;
  },

  /**
   * Bubbles child session tool permission requests and resolutions up to
   * connected WebSocket clients watching the parent session.
   */
  handlePermissionEvent(input: {
    sessionId: string;
    provider: LLMProvider;
    kind: 'permission_request' | 'permission_resolved' | 'permission_cancelled';
    requestId: string;
    toolName?: string;
    input?: unknown;
    reason?: string;
  }): void {
    const task = getTaskByChildSessionId(input.sessionId);
    if (!task) {
      return;
    }

    const isQuestion = isInteractiveQuestionTool(input.toolName);
    let parentWoken = false;

    if (input.kind === 'permission_request' && isQuestion) {
      const config = this.getConfig();
      const shouldWake =
        config.autoWakeParentOnQuestion
        && !questionWakeSentRequests.has(input.requestId)
        && task.status === 'running';

      if (shouldWake) {
        questionWakeSentRequests.add(input.requestId);
        parentWoken = true;
      }

      pendingChildQuestions.set(input.requestId, {
        taskId: task.id,
        childSessionId: task.childSessionId,
        childTitle: task.title,
        childProvider: task.provider,
        requestId: input.requestId,
        toolName: input.toolName || 'AskUserQuestion',
        input: input.input,
        isQuestion: true,
        parentWoken,
        receivedAt: new Date().toISOString(),
      });

      if (shouldWake) {
        const parentToken = sessionIdToToken.get(task.parentSessionId);
        const parentScope = parentToken ? sessionTokens.get(parentToken) : null;
        void queueOrRunDetachedChatTurn(
          {
            sessionId: task.parentSessionId,
            userId: parentScope?.userId ?? null,
            content: buildParentQuestionWakeupPrompt({
              task,
              requestId: input.requestId,
              toolName: input.toolName || 'AskUserQuestion',
              toolInput: input.input,
            }),
            options: {
              ...(parentScope?.permissionMode ? { permissionMode: parentScope.permissionMode } : {}),
              ...(parentScope?.connectionId ? { connectionId: parentScope.connectionId } : {}),
            },
          },
          { runtime: providerRuntimeService },
        ).catch((error) => {
          console.warn(
            '[Orchestrator] Failed to wake parent for child question:',
            error instanceof Error ? error.message : error,
          );
        });
      }
    } else if (input.kind === 'permission_resolved' || input.kind === 'permission_cancelled') {
      questionWakeSentRequests.delete(input.requestId);
      pendingChildQuestions.delete(input.requestId);
    }

    broadcastEvent({
      kind: 'orchestrator_child_permission',
      parentSessionId: task.parentSessionId,
      taskId: task.id,
      childSessionId: task.childSessionId,
      childTitle: task.title,
      childProvider: task.provider,
      eventKind: input.kind,
      requestId: input.requestId,
      toolName: input.toolName,
      input: input.input,
      isQuestion,
      parentWoken,
      reason: input.reason,
      timestamp: new Date().toISOString(),
    });
  },

  /**
   * Registers or removes the static stdio MCP entry for CLI providers (Cursor /
   * OpenCode) and Antigravity native `mcp_config.json`.
   * (Claude, Codex, and Antigravity bridge turns also receive dynamic per-session
   * MCP injection automatically.)
   */
  async syncExternalProviderMcp(register: boolean): Promise<Array<{ provider: string; ok: boolean; error?: string }>> {
    const targets: LLMProvider[] = ['cursor', 'opencode'];
    const { command, args } = getMcpCommand();
    const results: Array<{ provider: string; ok: boolean; error?: string }> = [];

    for (const provider of targets) {
      try {
        if (register) {
          await providerMcpService.upsertProviderMcpServer(provider, {
            name: ORCHESTRATOR_MCP_SERVER_NAME,
            scope: 'user',
            transport: 'stdio',
            command,
            args,
            env: {},
          });
        } else {
          await providerMcpService.removeProviderMcpServer(provider, {
            name: ORCHESTRATOR_MCP_SERVER_NAME,
            scope: 'user',
          });
        }
        results.push({ provider, ok: true });
      } catch (error) {
        results.push({
          provider,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    // Also sync Antigravity's native mcp_config.json with the persistent fallback bridge token
    // so direct Antigravity sessions can invoke mintcli_orchestrator even outside bridge injection.
    try {
      const agyConfigPath = resolveAntigravityMcpConfigPath();
      let parsed: Record<string, unknown> = {};
      if (fs.existsSync(agyConfigPath)) {
        try {
          parsed = JSON.parse(fs.readFileSync(agyConfigPath, 'utf8')) as Record<string, unknown>;
        } catch {
          parsed = {};
        }
      }
      const mcpServers = (
        parsed.mcpServers && typeof parsed.mcpServers === 'object' && !Array.isArray(parsed.mcpServers)
          ? { ...(parsed.mcpServers as Record<string, unknown>) }
          : {}
      ) as Record<string, unknown>;

      if (register) {
        mcpServers[ORCHESTRATOR_MCP_SERVER_NAME] = {
          command,
          args,
          env: {
            MINTCLI_ORCHESTRATOR_API_URL: getMcpApiUrl(),
            MINTCLI_ORCHESTRATOR_TOKEN: getOrCreateAntigravityBridgeToken(),
          },
        };
      } else {
        delete mcpServers[ORCHESTRATOR_MCP_SERVER_NAME];
      }

      fs.mkdirSync(path.dirname(agyConfigPath), { recursive: true });
      fs.writeFileSync(
        agyConfigPath,
        `${JSON.stringify({ ...parsed, mcpServers }, null, 2)}\n`,
        'utf8',
      );
      results.push({ provider: 'antigravity', ok: true });
    } catch (error) {
      results.push({
        provider: 'antigravity',
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    return results;
  },

  /**
   * Dispatches the same prompt to multiple providers/models concurrently from
   * the Composer, optionally spinning up an isolated git worktree per target.
   */
  async multiLaunch(input: {
    projectPath: string;
    prompt: string;
    userId: string | number | null;
    isolation?: 'shared' | 'worktree';
    targets: Array<{
      provider?: LLMProvider | 'api';
      connectionId?: string;
      model?: string;
      effort?: string;
      permissionMode?: string;
    }>;
  }): Promise<{
    groupId: string;
    sessions: Array<{
      sessionId: string;
      provider: LLMProvider;
      connectionId: string | null;
      connectionName: string | null;
      model: string | null;
      projectPath: string;
      branchName: string | null;
      error?: string;
    }>;
  }> {
    const prompt = String(input.prompt || '').trim();
    if (!prompt) {
      throw new AppError('prompt is required for multi-model launch.', {
        code: 'PROMPT_REQUIRED',
        statusCode: 400,
      });
    }
    const targets = Array.isArray(input.targets) ? input.targets.slice(0, 6) : [];
    if (targets.length === 0) {
      throw new AppError('At least one target provider/model is required.', {
        code: 'TARGETS_REQUIRED',
        statusCode: 400,
      });
    }

    const groupId = randomUUID().slice(0, 8);
    const shortTitle = deriveTaskTitle(prompt);
    const wantsWorktree = input.isolation === 'worktree';
    const results: Array<{
      sessionId: string;
      provider: LLMProvider;
      connectionId: string | null;
      connectionName: string | null;
      model: string | null;
      projectPath: string;
      branchName: string | null;
      error?: string;
    }> = [];

    for (let index = 0; index < targets.length; index += 1) {
      const target = targets[index];
      let resolvedTarget: ReturnType<typeof resolveDelegationTarget>;
      try {
        resolvedTarget = resolveDelegationTarget(target.provider, target.connectionId);
      } catch {
        continue;
      }
      const targetProvider = resolvedTarget.provider;
      let targetPath = input.projectPath;
      let branchName: string | null = null;
      if (wantsWorktree && input.projectPath) {
        const candidateBranch = `multi/${groupId}-${targetProvider}-${index + 1}`;
        try {
          const wt = await worktreeServices.createAndOpen({
            projectPath: input.projectPath,
            branch: candidateBranch,
          });
          targetPath = wt.worktreePath;
          branchName = wt.branch;
        } catch {
          // Non-git repo or worktree error: gracefully fall back to shared path.
          targetPath = input.projectPath;
          branchName = null;
        }
      }

      const model = target.model?.trim() || resolvedTarget.defaultModel || null;
      const effort = target.effort?.trim() || null;
      const label = resolvedTarget.connectionName
        ? `${resolvedTarget.connectionName}${model ? `/${model}` : ''}`
        : `${targetProvider}${model ? `/${model}` : ''}`;
      const title = `[多模型 · ${label}] ${shortTitle}`.slice(0, 120);
      const created = sessionsService.createAppSession(targetProvider, targetPath, title);
      if (model) {
        providerModelsService.setSessionModel(targetProvider, created.sessionId, model);
      }
      if (effort) {
        providerModelsService.setSessionEffort(targetProvider, created.sessionId, effort);
      }
      void broadcastSessionUpserted(created.sessionId).catch(() => undefined);

      void runDetachedChatTurn(
        {
          sessionId: created.sessionId,
          userId: input.userId,
          content: prompt,
          options: {
            ...(resolvedTarget.connectionId ? { connectionId: resolvedTarget.connectionId } : {}),
            ...(model ? { model } : {}),
            ...(effort ? { effort } : {}),
            ...(target.permissionMode ? { permissionMode: target.permissionMode } : {}),
            cwd: targetPath,
            projectPath: targetPath,
          },
        },
        { runtime: providerRuntimeService },
      ).catch((error) => {
        console.warn('[Orchestrator] multi-launch turn failed:', error instanceof Error ? error.message : error);
      });

      results.push({
        sessionId: created.sessionId,
        provider: targetProvider,
        connectionId: resolvedTarget.connectionId,
        connectionName: resolvedTarget.connectionName,
        model,
        projectPath: targetPath,
        branchName,
      });
    }

    return { groupId, sessions: results };
  },

  /** Test-only reset helper. */
  _resetForTests(): void {
    memoryTasks.clear();
    memoryConfig = { ...DEFAULT_ORCHESTRATOR_CONFIG };
    sessionTokens.clear();
    sessionIdToToken.clear();
    activeTaskPromises.clear();
    cancelledTaskIds.clear();
    questionWakeSentRequests.clear();
    pendingChildQuestions.clear();
    latestAntigravitySessionId = null;
    memoryAntigravityBridgeToken = null;
  },
};
