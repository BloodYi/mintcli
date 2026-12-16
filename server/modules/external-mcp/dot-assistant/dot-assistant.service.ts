import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import {
  connectionService,
  getCodexModelCatalog,
  refreshOfficialAccount,
  resolveCodexConnection,
  validateConnectionEndpoint,
} from '@/modules/codex-connections/index.js';
import { appConfigDb } from '@/modules/database/index.js';
import { egressFetch } from '@/modules/egress/index.js';
import { AppError } from '@/shared/utils.js';

import {
  EXTERNAL_MCP_TOOLS,
  TOOL_REQUIRED_SCOPE,
  externalMcpService,
  type ExternalMcpToolDef,
} from '../external-mcp.service.js';
import { oauthStore } from '../oauth/oauth.store.js';
import { isPermissionCeiling, type ExternalMcpScope } from '../oauth/oauth.types.js';
import {
  DEFAULT_DOT_ASSISTANT_CONFIG,
  DEFAULT_DOT_SYSTEM_PROMPT,
  type DotAssistantConfig,
  type DotChatMessage,
  type DotConnectionSummary,
  type DotProtocol,
  type DotStreamEvent,
  type DotToolStep,
  type DotToolSummary,
  type DotWorkspaceContext,
  type PublicDotAssistantConfig,
} from './dot-assistant.types.js';

const CONFIG_KEY = 'dot_assistant_config_v1';
const HISTORY_KEY_PREFIX = 'dot_assistant_history_v1:';
const MAX_HISTORY_MESSAGES = 60;
const MAX_TOOL_ROUNDS = 8;
const MAX_TOOL_OUTPUT_CHARS = 24_000;
const DEFAULT_CHATGPT_MODEL = 'gpt-5.4';
const DEFAULT_API_MODEL = 'gpt-4o';

let memoryConfig: DotAssistantConfig | null = null;
const memoryHistories = new Map<string, DotChatMessage[]>();
const activeControllers = new Map<string, AbortController>();
let customFetchForTests: typeof fetch | null = null;

function shouldUseMemoryOnly(): boolean {
  const isNodeTest =
    process.env.NODE_ENV === 'test'
    || Boolean(process.env.NODE_TEST_CONTEXT)
    || process.execArgv.includes('--test')
    || process.argv.includes('--test');
  return isNodeTest && !process.env.DATABASE_PATH;
}

function historyKey(userId: string | number | null | undefined): string {
  return `${HISTORY_KEY_PREFIX}${String(userId ?? 'owner')}`;
}

function normalizeProtocol(value: unknown): DotProtocol {
  return value === 'chat_completions' ? 'chat_completions' : 'responses';
}

function normalizeConfig(raw: unknown): DotAssistantConfig {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
  const name = typeof input.name === 'string' && input.name.trim()
    ? input.name.trim().slice(0, 60)
    : DEFAULT_DOT_ASSISTANT_CONFIG.name;
  const systemPrompt = typeof input.systemPrompt === 'string' && input.systemPrompt.trim()
    ? input.systemPrompt.trim().slice(0, 12_000)
    : DEFAULT_DOT_SYSTEM_PROMPT;

  return {
    name,
    connectionId: typeof input.connectionId === 'string' ? input.connectionId.trim().slice(0, 160) : '',
    model: typeof input.model === 'string' ? input.model.trim().slice(0, 160) : '',
    systemPrompt,
    maxPermissionMode: isPermissionCeiling(input.maxPermissionMode)
      ? input.maxPermissionMode
      : DEFAULT_DOT_ASSISTANT_CONFIG.maxPermissionMode,
    allowWriteTools: input.allowWriteTools !== false,
    allowApproveTools: input.allowApproveTools !== false,
    customBaseUrl: typeof input.customBaseUrl === 'string' ? input.customBaseUrl.trim().slice(0, 1000) : '',
    customApiKey: typeof input.customApiKey === 'string' ? input.customApiKey.trim().slice(0, 4000) : '',
    customProtocol: normalizeProtocol(input.customProtocol),
  };
}

function readConfig(): DotAssistantConfig {
  if (shouldUseMemoryOnly()) {
    return memoryConfig ? { ...memoryConfig } : { ...DEFAULT_DOT_ASSISTANT_CONFIG };
  }
  try {
    const raw = appConfigDb.get(CONFIG_KEY);
    if (!raw) return { ...DEFAULT_DOT_ASSISTANT_CONFIG };
    return normalizeConfig(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_DOT_ASSISTANT_CONFIG };
  }
}

function writeConfig(config: DotAssistantConfig): void {
  memoryConfig = { ...config };
  if (shouldUseMemoryOnly()) return;
  appConfigDb.set(CONFIG_KEY, JSON.stringify(config));
}

function toPublicConfig(config: DotAssistantConfig): PublicDotAssistantConfig {
  const { customApiKey, ...rest } = config;
  return {
    ...rest,
    hasCustomApiKey: Boolean(customApiKey),
  };
}

function readHistory(userId: string | number | null | undefined): DotChatMessage[] {
  const key = historyKey(userId);
  if (shouldUseMemoryOnly()) {
    return [...(memoryHistories.get(key) || [])];
  }
  try {
    const raw = appConfigDb.get(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as DotChatMessage[]) : [];
  } catch {
    return [];
  }
}

function writeHistory(userId: string | number | null | undefined, messages: DotChatMessage[]): void {
  const trimmed = messages.slice(-MAX_HISTORY_MESSAGES);
  const key = historyKey(userId);
  memoryHistories.set(key, trimmed);
  if (shouldUseMemoryOnly()) return;
  appConfigDb.set(key, JSON.stringify(trimmed));
}

function normalizeCustomBaseUrl(rawUrl: string): string {
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    throw new AppError('请填写有效的自定义 HTTPS API 地址', { code: 'INVALID_DOT_BASE_URL', statusCode: 400 });
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new AppError('自定义 API 地址必须为 HTTPS 且不能包含凭据或查询参数', {
      code: 'INVALID_DOT_BASE_URL',
      statusCode: 400,
    });
  }
  if (!url.pathname || url.pathname === '/') {
    url.pathname = '/v1';
  }
  url.pathname = url.pathname.replace(/\/(chat\/completions|responses)\/?$/, '').replace(/\/$/, '');
  return url.toString().replace(/\/$/, '');
}

function listAvailableConnections(): { activeId: string; connections: DotConnectionSummary[] } {
  try {
    const list = connectionService.list();
    const filtered = list.connections
      .filter((item) => item.kind === 'chatgpt' || ['codex', 'chat'].includes(item.agent))
      .map((item) => ({
        id: item.id,
        name: item.name,
        kind: item.kind,
        protocol: item.kind === 'chatgpt' ? 'responses' : item.protocol,
        model: item.model,
        authorized: item.authorized,
        email: item.email,
        ...(item.subscriptionTier ? { subscriptionTier: item.subscriptionTier } : {}),
      }));
    return { activeId: list.activeId || '', connections: filtered };
  } catch {
    return { activeId: '', connections: [] };
  }
}

function buildAllowedScopes(config: DotAssistantConfig): Set<ExternalMcpScope> {
  const scopes = new Set<ExternalMcpScope>(['mintcli:read']);
  if (config.allowWriteTools) scopes.add('mintcli:write');
  if (config.allowApproveTools) scopes.add('mintcli:approve');
  return scopes;
}

function buildToolSummaries(config: DotAssistantConfig): DotToolSummary[] {
  const scopes = buildAllowedScopes(config);
  return EXTERNAL_MCP_TOOLS.map((tool) => {
    const scope = TOOL_REQUIRED_SCOPE[tool.name] || 'mintcli:read';
    return {
      name: tool.name,
      title: tool.title || tool.name,
      description: tool.description,
      scope,
      readOnlyHint: tool.annotations.readOnlyHint,
      destructiveHint: tool.annotations.destructiveHint,
      enabled: scopes.has(scope),
    };
  });
}

function getEnabledTools(config: DotAssistantConfig): ExternalMcpToolDef[] {
  const scopes = buildAllowedScopes(config);
  return EXTERNAL_MCP_TOOLS.filter((tool) => scopes.has(TOOL_REQUIRED_SCOPE[tool.name] || 'mintcli:read'));
}

function buildSystemInstructions(
  config: DotAssistantConfig,
  context: DotWorkspaceContext | undefined,
  scopes: Set<ExternalMcpScope>,
): string {
  const lines: string[] = [config.systemPrompt.trim() || DEFAULT_DOT_SYSTEM_PROMPT];

  lines.push('\n[mintcli 运行环境上下文]');
  lines.push(`- 助手名称: ${config.name}`);
  lines.push(`- 允许工具范围: ${Array.from(scopes).join(', ')}`);
  lines.push(`- 远程派发权限上限: ${config.maxPermissionMode}`);

  const projPath = context?.currentProject?.fullPath || context?.currentProject?.path;
  if (projPath) {
    const projName = context?.currentProject?.displayName || context?.currentProject?.name || projPath;
    lines.push(`- 用户当前打开的项目: ${projName} (projectPath: ${projPath})`);
  }
  if (context?.currentSession?.id) {
    lines.push(
      `- 用户当前打开的会话: sessionId=${context.currentSession.id}`
      + `${context.currentSession.provider ? `, provider=${context.currentSession.provider}` : ''}`
      + `${context.currentSession.summary ? `, title=${context.currentSession.summary}` : ''}`,
    );
  }
  lines.push(
    '- 当用户说“当前项目/这个项目”或“当前会话/这个任务”时，优先使用上面提供的 projectPath / sessionId；若不确定可调用 mintcli_list_projects / mintcli_list_threads 确认。',
  );
  lines.push(
    '- 当调用 mintcli_start_thread 或 mintcli_send_message 触发耗时编码任务时，默认传 wait=false 并将返回的 sessionId 与状态清晰汇报给用户。',
  );

  return lines.join('\n');
}

type ResolvedTarget = {
  kind: 'chatgpt' | 'api' | 'custom';
  connectionId: string;
  connectionName: string;
  protocol: DotProtocol;
  model: string;
  baseUrl: string;
  apiKey?: string;
  home?: string;
  env?: Record<string, string>;
  egressTarget: string;
};

async function resolveTarget(
  config: DotAssistantConfig,
  overrideConnectionId?: string,
  overrideModel?: string,
): Promise<ResolvedTarget> {
  const requestedConnId = (overrideConnectionId ?? config.connectionId).trim();

  if (requestedConnId === 'custom' || (!requestedConnId && config.customBaseUrl && config.customApiKey)) {
    if (!config.customBaseUrl || !config.customApiKey) {
      throw new AppError('请先在 Dot 设置中填写自定义 API 地址和 API Key，或选择已绑定的 GPT/Codex 账号。', {
        code: 'DOT_NOT_CONFIGURED',
        statusCode: 400,
      });
    }
    const baseUrl = normalizeCustomBaseUrl(config.customBaseUrl);
    await validateConnectionEndpoint(baseUrl);
    return {
      kind: 'custom',
      connectionId: 'custom',
      connectionName: '自定义 OpenAI 兼容 API',
      protocol: config.customProtocol,
      model: (overrideModel || config.model || DEFAULT_API_MODEL).trim(),
      baseUrl,
      apiKey: config.customApiKey,
      egressTarget: 'codex',
    };
  }

  const available = listAvailableConnections();
  const preferredDotsAccount = oauthStore.getConfig().preferredChatgptAccountId || '';
  const chosenId =
    requestedConnId
    || available.connections.find((c) => c.id === preferredDotsAccount && c.authorized)?.id
    || available.connections.find((c) => c.id === available.activeId && c.authorized)?.id
    || available.connections.find((c) => c.kind === 'chatgpt' && c.authorized)?.id
    || available.connections.find((c) => c.authorized)?.id
    || available.activeId;

  if (!chosenId) {
    throw new AppError('尚未配置可用的 ChatGPT / Codex 账号或自定义 API。请先在账号设置中登录 ChatGPT 或在 Dot 设置中填写 API。', {
      code: 'DOT_NO_ACCOUNT',
      statusCode: 400,
    });
  }

  const selected = resolveCodexConnection(chosenId);

  if (selected.kind === 'chatgpt') {
    let model = (overrideModel || config.model || '').trim();
    if (!model) {
      try {
        const catalog = await getCodexModelCatalog(selected.id);
        model = catalog.DEFAULT || catalog.OPTIONS[0]?.value || DEFAULT_CHATGPT_MODEL;
      } catch {
        model = DEFAULT_CHATGPT_MODEL;
      }
    }
    return {
      kind: 'chatgpt',
      connectionId: selected.id,
      connectionName: selected.name || 'ChatGPT',
      protocol: 'responses',
      model,
      baseUrl: 'https://chatgpt.com/backend-api/codex',
      home: selected.home,
      env: selected.env,
      egressTarget: 'codex',
    };
  }

  if (!selected.baseUrl || !selected.apiKey) {
    throw new AppError(`连接 "${selected.name}" 缺少 API 地址或密钥。`, {
      code: 'DOT_INVALID_CONNECTION',
      statusCode: 400,
    });
  }

  await validateConnectionEndpoint(selected.baseUrl);
  const protocol: DotProtocol = selected.protocol === 'chat_completions' ? 'chat_completions' : 'responses';
  const model = (overrideModel || config.model || selected.model || DEFAULT_API_MODEL).trim();

  return {
    kind: 'api',
    connectionId: selected.id,
    connectionName: selected.name,
    protocol,
    model,
    baseUrl: selected.baseUrl.replace(/\/$/, ''),
    apiKey: selected.apiKey,
    env: selected.env,
    egressTarget: `api:${selected.id}`,
  };
}

async function readChatgptAuth(home: string): Promise<{ accessToken: string; accountId?: string }> {
  try {
    const raw = await fs.readFile(path.join(home, 'auth.json'), 'utf8');
    const parsed = JSON.parse(raw) as { tokens?: { access_token?: string; account_id?: string } };
    const accessToken = parsed.tokens?.access_token?.trim();
    if (!accessToken) {
      throw new Error('missing token');
    }
    return {
      accessToken,
      accountId: parsed.tokens?.account_id?.trim() || undefined,
    };
  } catch {
    throw new AppError('当前 ChatGPT 账号授权已失效或未登录，请先在账号设置中重新授权。', {
      code: 'DOT_REAUTH_REQUIRED',
      statusCode: 409,
    });
  }
}

function getFetcher(target: ResolvedTarget): typeof fetch {
  if (customFetchForTests) return customFetchForTests;
  return egressFetch(target.egressTarget, target.env);
}

function sanitizeErrorText(text: string, secret?: string): string {
  const clean = secret ? text.replaceAll(secret, '[REDACTED]') : text;
  return clean.slice(0, 600);
}

type ModelToolCall = {
  callId: string;
  name: string;
  argumentsRaw: string;
};

type ModelRoundResult = {
  text: string;
  toolCalls: ModelToolCall[];
};

function parseToolArgs(raw: string): Record<string, unknown> {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function summarizeToolResult(name: string, data: unknown, ok: boolean): { summary: string; sessionId?: string } {
  if (!ok) {
    return { summary: typeof data === 'string' ? data.slice(0, 240) : '执行失败' };
  }
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const obj = data as Record<string, unknown>;
    const sessionId = typeof obj.sessionId === 'string' ? obj.sessionId : undefined;
    if (name === 'mintcli_list_projects' && Array.isArray(obj.items)) {
      return { summary: `共 ${obj.items.length} 个项目` };
    }
    if (name === 'mintcli_list_threads' && Array.isArray(obj.items)) {
      return { summary: `找到 ${obj.items.length} 个会话` };
    }
    if (name === 'mintcli_start_thread') {
      return {
        summary: `已启动 ${String(obj.provider || 'agent')} 会话 (${String(obj.state || 'running')})`,
        sessionId,
      };
    }
    if (name === 'mintcli_send_message') {
      return { summary: `已发送指令 (${String(obj.state || 'queued')})`, sessionId };
    }
    if (name === 'mintcli_get_thread_status') {
      const pending = Number(obj.pendingApprovalCount || 0);
      return {
        summary: `状态: ${String(obj.state || 'idle')}${pending > 0 ? ` · ${pending} 条待审批` : ''}`,
        sessionId,
      };
    }
    if (name === 'mintcli_list_pending_approvals' && Array.isArray(obj.items)) {
      return { summary: `待审批项: ${obj.items.length}` };
    }
    if (name === 'mintcli_resolve_approval') {
      return { summary: obj.resolved ? '已处理审批请求' : '审批处理完成', sessionId };
    }
    if (name === 'mintcli_abort_thread') {
      return { summary: obj.aborted ? '已中止运行中的任务' : '会话当前未在运行', sessionId };
    }
    if (name === 'mintcli_vps_overview') {
      return { summary: `VPS 在线 ${String(obj.onlineCount ?? '?')}/${String(obj.totalNodes ?? '?')} · 告警 ${String(obj.warningCount ?? 0)}` };
    }
    if (name === 'mintcli_vps_detail') {
      return { summary: `${String(obj.name || 'VPS')} · ${obj.online ? `CPU ${obj.cpuPercent ?? '?'}% / 内存 ${obj.memPercent ?? '?'}%` : '离线'}` };
    }
    if (name === 'mintcli_host_resources') {
      return { summary: `本机压力: ${String(obj.pressure || 'normal')}` };
    }
    if (name === 'mintcli_local_services') {
      const running = Array.isArray(obj.runningServices) ? obj.runningServices.length : 0;
      const docker = Array.isArray(obj.dockerContainers) ? obj.dockerContainers.length : 0;
      return { summary: `服务 ${running} · Docker ${docker}` };
    }
    if (name === 'mintcli_service_logs') {
      return { summary: `${String(obj.target || '')} (${String(obj.lineCount ?? 0)} 行日志)` };
    }
    if (name === 'mintcli_remote_projects') {
      return { summary: `远端项目 ${String(obj.healthyCount ?? obj.total ?? 0)}/${String(obj.total ?? 0)} 正常` };
    }
    if (name === 'mintcli_monitor_status') {
      const active = Array.isArray(obj.activeAlerts) ? obj.activeAlerts.length : 0;
      return { summary: `定时巡检${obj.schedulerActive ? '运行中' : '已停止'} · 活跃告警 ${active}` };
    }
    if (name === 'mintcli_vps_ssh_hosts') {
      return { summary: `本机 + ${String(obj.remoteCount ?? 0)} 台远端 SSH VPS` };
    }
    if (name === 'mintcli_vps_service_action') {
      return { summary: `${String(obj.vps || 'local')} · ${String(obj.action || '')} ${String(obj.target || '')}` };
    }
    if (name === 'mintcli_vps_exec') {
      return { summary: `${String(obj.vps || 'local')} · exit ${String(obj.exitCode ?? 0)} (${String(obj.durationMs ?? 0)}ms)` };
    }
    if (name === 'mintcli_vps_batch_exec') {
      return { summary: `批量执行 ${String(obj.succeeded ?? 0)}/${String(obj.total ?? 0)} 成功 (${String(obj.durationMs ?? 0)}ms)` };
    }
    if (name === 'mintcli_vps_logs') {
      return { summary: `${String(obj.vps || 'local')} · ${String(obj.target || '')} (${String(obj.lineCount ?? 0)} 行)` };
    }
    if (name === 'mintcli_vps_read_file') {
      return { summary: `读取 ${String(obj.vps || 'local')}:${String(obj.path || '')} (${String(obj.totalBytes ?? 0)}B)` };
    }
    if (name === 'mintcli_vps_write_file') {
      return { summary: `写入 ${String(obj.vps || 'local')}:${String(obj.path || '')} (${String(obj.bytesWritten ?? 0)}B)` };
    }
    if (name === 'mintcli_vps_transfer') {
      return { summary: `${obj.direction === 'pull' ? '拉取' : '推送'} ${String(obj.vps || '')} (${String(obj.bytes ?? 0)}B)` };
    }
    if (sessionId) {
      return { summary: '执行成功', sessionId };
    }
  }
  if (Array.isArray(data)) {
    return { summary: `返回 ${data.length} 条记录` };
  }
  return { summary: '执行成功' };
}

async function runResponsesRound(params: {
  target: ResolvedTarget;
  instructions: string;
  input: Record<string, unknown>[];
  tools: ExternalMcpToolDef[];
  signal: AbortSignal;
  onDelta: (text: string) => void;
}): Promise<ModelRoundResult> {
  const { target, instructions, input, tools, signal, onDelta } = params;
  const fetcher = getFetcher(target);
  const endpoint = `${target.baseUrl}/responses`;
  const payload = {
    model: target.model,
    instructions,
    input,
    tools: tools.map((tool) => ({
      type: 'function',
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
    })),
    tool_choice: 'auto',
    parallel_tool_calls: true,
    store: false,
    stream: true,
  };

  const doRequest = async (): Promise<{ response: Response; secret?: string }> => {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    };
    let secret = target.apiKey;
    if (target.kind === 'chatgpt') {
      const auth = await readChatgptAuth(target.home!);
      secret = auth.accessToken;
      headers.Authorization = `Bearer ${auth.accessToken}`;
      headers.originator = 'codex_cli_rs';
      if (auth.accountId) headers['ChatGPT-Account-Id'] = auth.accountId;
    } else {
      headers.Authorization = `Bearer ${target.apiKey || ''}`;
    }

    const response = await fetcher(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      redirect: 'error',
      signal,
    });
    return { response, secret };
  };

  let { response, secret } = await doRequest();
  if (response.status === 401 && target.kind === 'chatgpt' && target.env) {
    const refreshed = await refreshOfficialAccount(target.env);
    if (refreshed) {
      ({ response, secret } = await doRequest());
    }
  }

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    const hint = errText ? `：${sanitizeErrorText(errText, secret)}` : '';
    throw new AppError(`GPT Responses 接口返回 HTTP ${response.status}${hint}`, {
      code: 'DOT_UPSTREAM_ERROR',
      statusCode: 502,
    });
  }

  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('application/json')) {
    const json = (await response.json()) as Record<string, unknown>;
    let text = '';
    const toolCalls: ModelToolCall[] = [];
    const output = Array.isArray(json.output) ? (json.output as Record<string, unknown>[]) : [];
    for (const item of output) {
      if (item.type === 'message' && Array.isArray(item.content)) {
        for (const part of item.content as Record<string, unknown>[]) {
          if (typeof part.text === 'string' && part.text) {
            text += part.text;
            onDelta(part.text);
          }
        }
      } else if (item.type === 'function_call') {
        toolCalls.push({
          callId: String(item.call_id || item.id || randomUUID()),
          name: String(item.name || ''),
          argumentsRaw: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments || {}),
        });
      }
    }
    return { text, toolCalls };
  }

  if (!response.body) {
    throw new AppError('GPT 接口未返回有效流式响应', { code: 'DOT_EMPTY_STREAM', statusCode: 502 });
  }

  let text = '';
  const callsByKey = new Map<string, ModelToolCall>();
  const callOrder: string[] = [];

  const upsertCall = (key: string, patch: Partial<ModelToolCall>, appendArgs = false) => {
    let existing = callsByKey.get(key);
    if (!existing) {
      existing = { callId: patch.callId || key, name: patch.name || '', argumentsRaw: '' };
      callsByKey.set(key, existing);
      callOrder.push(key);
    }
    if (patch.callId) existing.callId = patch.callId;
    if (patch.name) existing.name = patch.name;
    if (typeof patch.argumentsRaw === 'string') {
      existing.argumentsRaw = appendArgs ? existing.argumentsRaw + patch.argumentsRaw : patch.argumentsRaw;
    }
  };

  const handleEvent = (data: Record<string, unknown>) => {
    const type = String(data.type || '');
    if (type === 'response.output_text.delta' && typeof data.delta === 'string' && data.delta) {
      text += data.delta;
      onDelta(data.delta);
      return;
    }
    if (type === 'response.output_item.added') {
      const item = data.item as Record<string, unknown> | undefined;
      if (item?.type === 'function_call') {
        const key = String(item.id ?? data.output_index ?? item.call_id ?? randomUUID());
        upsertCall(key, {
          callId: String(item.call_id || item.id || key),
          name: String(item.name || ''),
          ...(typeof item.arguments === 'string' && item.arguments ? { argumentsRaw: item.arguments } : {}),
        });
      }
      return;
    }
    if (type === 'response.function_call_arguments.delta') {
      const key = String(data.item_id ?? data.output_index ?? '');
      if (key && typeof data.delta === 'string') {
        upsertCall(key, { argumentsRaw: data.delta }, true);
      }
      return;
    }
    if (type === 'response.function_call_arguments.done') {
      const key = String(data.item_id ?? data.output_index ?? '');
      if (key && typeof data.arguments === 'string') {
        upsertCall(key, {
          argumentsRaw: data.arguments,
          ...(typeof data.name === 'string' ? { name: data.name } : {}),
        });
      }
      return;
    }
    if (type === 'response.output_item.done') {
      const item = data.item as Record<string, unknown> | undefined;
      if (item?.type === 'function_call') {
        const key = String(item.id ?? data.output_index ?? item.call_id ?? randomUUID());
        upsertCall(key, {
          callId: String(item.call_id || item.id || key),
          name: String(item.name || ''),
          argumentsRaw: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments || {}),
        });
      }
      return;
    }
    if (type === 'response.failed' || type === 'error') {
      const errObj = (data.response as Record<string, unknown> | undefined)?.error ?? data.error ?? data;
      const msg = errObj && typeof errObj === 'object' && typeof (errObj as Record<string, unknown>).message === 'string'
        ? String((errObj as Record<string, unknown>).message)
        : 'GPT 生成失败';
      throw new AppError(sanitizeErrorText(msg, secret), { code: 'DOT_UPSTREAM_FAILED', statusCode: 502 });
    }
  };

  const decoder = new TextDecoder();
  let buffer = '';
  const processBlock = (block: string) => {
    const dataStr = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n')
      .trim();
    if (!dataStr || dataStr === '[DONE]') return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(dataStr) as Record<string, unknown>;
    } catch {
      return;
    }
    handleEvent(parsed);
  };

  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let sepIndex = buffer.search(/\r?\n\r?\n/);
    while (sepIndex >= 0) {
      const block = buffer.slice(0, sepIndex);
      buffer = buffer.slice(sepIndex).replace(/^\r?\n\r?\n/, '');
      processBlock(block);
      sepIndex = buffer.search(/\r?\n\r?\n/);
    }
  }
  if (buffer.trim()) processBlock(buffer);

  const toolCalls = callOrder
    .map((key) => callsByKey.get(key)!)
    .filter((call) => Boolean(call.name));

  return { text, toolCalls };
}

async function runChatCompletionsRound(params: {
  target: ResolvedTarget;
  messages: Record<string, unknown>[];
  tools: ExternalMcpToolDef[];
  signal: AbortSignal;
  onDelta: (text: string) => void;
}): Promise<ModelRoundResult> {
  const { target, messages, tools, signal, onDelta } = params;
  const fetcher = getFetcher(target);
  const endpoint = `${target.baseUrl}/chat/completions`;
  const response = await fetcher(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${target.apiKey || ''}`,
    },
    body: JSON.stringify({
      model: target.model,
      messages,
      ...(tools.length > 0
        ? {
            tools: tools.map((tool) => ({
              type: 'function',
              function: {
                name: tool.name,
                description: tool.description,
                parameters: tool.inputSchema,
              },
            })),
            tool_choice: 'auto',
          }
        : {}),
      stream: true,
    }),
    redirect: 'error',
    signal,
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    const hint = errText ? `：${sanitizeErrorText(errText, target.apiKey)}` : '';
    throw new AppError(`Chat Completions 接口返回 HTTP ${response.status}${hint}`, {
      code: 'DOT_UPSTREAM_ERROR',
      statusCode: 502,
    });
  }

  let text = '';
  const callsByIndex = new Map<number, ModelToolCall>();

  const acceptChunk = (data: Record<string, unknown>) => {
    if (data.error) {
      const msg = typeof data.error === 'object' && typeof (data.error as Record<string, unknown>).message === 'string'
        ? String((data.error as Record<string, unknown>).message)
        : 'API 返回错误';
      throw new AppError(sanitizeErrorText(msg, target.apiKey), { code: 'DOT_UPSTREAM_FAILED', statusCode: 502 });
    }
    const choices = Array.isArray(data.choices) ? (data.choices as Record<string, unknown>[]) : [];
    const choice = choices[0];
    const delta = (choice?.delta || choice?.message) as Record<string, unknown> | undefined;
    if (typeof delta?.content === 'string' && delta.content) {
      text += delta.content;
      onDelta(delta.content);
    }
    if (Array.isArray(delta?.tool_calls)) {
      for (const [offset, rawCall] of (delta.tool_calls as Record<string, unknown>[]).entries()) {
        const idx = typeof rawCall.index === 'number' ? rawCall.index : offset;
        const current = callsByIndex.get(idx) || { callId: '', name: '', argumentsRaw: '' };
        if (typeof rawCall.id === 'string' && rawCall.id) current.callId = rawCall.id;
        const fn = rawCall.function as Record<string, unknown> | undefined;
        if (typeof fn?.name === 'string') current.name += fn.name;
        if (typeof fn?.arguments === 'string') current.argumentsRaw += fn.arguments;
        callsByIndex.set(idx, current);
      }
    }
  };

  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('application/json')) {
    acceptChunk((await response.json()) as Record<string, unknown>);
  } else {
    if (!response.body) {
      throw new AppError('Chat Completions 接口未返回流内容', { code: 'DOT_EMPTY_STREAM', statusCode: 502 });
    }
    const decoder = new TextDecoder();
    let pending = '';
    for await (const chunk of response.body) {
      pending += decoder.decode(chunk, { stream: true });
      const lines = pending.split('\n');
      pending = lines.pop() || '';
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const raw = line.slice(5).trim();
        if (!raw || raw === '[DONE]') continue;
        try {
          acceptChunk(JSON.parse(raw) as Record<string, unknown>);
        } catch (err) {
          if (err instanceof AppError) throw err;
        }
      }
    }
  }

  const toolCalls = Array.from(callsByIndex.entries())
    .sort(([a], [b]) => a - b)
    .map(([, call]) => ({
      ...call,
      callId: call.callId || randomUUID(),
    }))
    .filter((call) => Boolean(call.name));

  return { text, toolCalls };
}

export const dotAssistantService = {
  getConfig(): DotAssistantConfig {
    return readConfig();
  },

  getPublicConfig(): PublicDotAssistantConfig {
    return toPublicConfig(readConfig());
  },

  async updateConfig(patch: Partial<DotAssistantConfig>): Promise<PublicDotAssistantConfig> {
    const current = readConfig();
    const next = normalizeConfig({
      ...current,
      ...patch,
      customApiKey:
        typeof patch.customApiKey === 'string'
          ? (patch.customApiKey === '' ? '' : patch.customApiKey.trim())
          : current.customApiKey,
    });
    if (next.customBaseUrl) {
      next.customBaseUrl = normalizeCustomBaseUrl(next.customBaseUrl);
      await validateConnectionEndpoint(next.customBaseUrl);
    }
    writeConfig(next);
    return toPublicConfig(next);
  },

  listHistory(userId: string | number | null | undefined): DotChatMessage[] {
    return readHistory(userId);
  },

  clearHistory(userId: string | number | null | undefined): void {
    writeHistory(userId, []);
  },

  abortActiveTurn(userId: string | number | null | undefined): boolean {
    const key = String(userId ?? 'owner');
    const controller = activeControllers.get(key);
    if (!controller) return false;
    controller.abort();
    activeControllers.delete(key);
    return true;
  },

  async listModelsForConnection(connectionId?: string): Promise<{ models: Array<{ value: string; label: string }>; defaultModel: string }> {
    const config = readConfig();
    const targetId = (connectionId ?? config.connectionId).trim();

    if (targetId === 'custom') {
      const m = config.model || DEFAULT_API_MODEL;
      return { models: [{ value: m, label: m }], defaultModel: m };
    }

    const available = listAvailableConnections();
    const effectiveId =
      targetId
      || available.connections.find((c) => c.id === oauthStore.getConfig().preferredChatgptAccountId && c.authorized)?.id
      || available.connections.find((c) => c.id === available.activeId && c.authorized)?.id
      || available.connections.find((c) => c.authorized)?.id
      || '';

    if (!effectiveId) {
      return {
        models: [
          { value: DEFAULT_CHATGPT_MODEL, label: DEFAULT_CHATGPT_MODEL },
          { value: DEFAULT_API_MODEL, label: DEFAULT_API_MODEL },
        ],
        defaultModel: DEFAULT_CHATGPT_MODEL,
      };
    }

    try {
      const catalog = await getCodexModelCatalog(effectiveId);
      const options = catalog.OPTIONS.map((opt) => ({ value: opt.value, label: opt.label || opt.value }));
      return {
        models: options,
        defaultModel: catalog.DEFAULT || options[0]?.value || DEFAULT_CHATGPT_MODEL,
      };
    } catch {
      const fallback = available.connections.find((c) => c.id === effectiveId)?.model || DEFAULT_CHATGPT_MODEL;
      return { models: [{ value: fallback, label: fallback }], defaultModel: fallback };
    }
  },

  async getState(userId: string | number | null | undefined, canonicalOrigin: string) {
    const config = readConfig();
    const available = listAvailableConnections();
    const preferredDotsAccount = oauthStore.getConfig().preferredChatgptAccountId || '';
    const activeConnectionId =
      config.connectionId
      || (config.customBaseUrl && config.customApiKey ? 'custom' : '')
      || available.connections.find((c) => c.id === preferredDotsAccount && c.authorized)?.id
      || available.connections.find((c) => c.id === available.activeId && c.authorized)?.id
      || available.connections.find((c) => c.authorized)?.id
      || '';

    const modelData = await this.listModelsForConnection(activeConnectionId || undefined);
    const oauthCfg = oauthStore.getConfig();
    const activeTokenCount = oauthStore.listTokens().filter((t) => t.active).length;

    return {
      config: toPublicConfig(config),
      connections: available.connections,
      activeConnectionId,
      models: modelData.models,
      defaultModel: modelData.defaultModel,
      tools: buildToolSummaries(config),
      messages: readHistory(userId),
      oauthSummary: {
        enabled: oauthCfg.enabled,
        mcpUrl: `${canonicalOrigin.replace(/\/$/, '')}/mcp`,
        activeTokenCount,
      },
    };
  },

  async streamChat(params: {
    userId: string | number | null;
    message: string;
    context?: DotWorkspaceContext;
    connectionId?: string;
    model?: string;
    signal?: AbortSignal;
    onEvent: (event: DotStreamEvent) => void;
  }): Promise<DotChatMessage> {
    const userText = String(params.message || '').trim();
    if (!userText) {
      throw new AppError('请输入要发送给 Dot 的消息。', { code: 'INVALID_DOT_MESSAGE', statusCode: 400 });
    }

    const config = readConfig();
    const target = await resolveTarget(config, params.connectionId, params.model);
    const scopes = buildAllowedScopes(config);
    const enabledTools = getEnabledTools(config);
    const instructions = buildSystemInstructions(config, params.context, scopes);

    const userKey = String(params.userId ?? 'owner');
    activeControllers.get(userKey)?.abort();
    const controller = new AbortController();
    activeControllers.set(userKey, controller);

    const onExternalAbort = () => controller.abort();
    params.signal?.addEventListener('abort', onExternalAbort, { once: true });

    const history = readHistory(params.userId);
    const userMessage: DotChatMessage = {
      id: randomUUID(),
      role: 'user',
      content: userText,
      createdAt: new Date().toISOString(),
    };
    const nextHistory = [...history, userMessage];
    writeHistory(params.userId, nextHistory);

    const turnId = randomUUID();
    params.onEvent({
      type: 'start',
      turnId,
      model: target.model,
      connectionName: target.connectionName,
      protocol: target.protocol,
    });

    const toolSteps: DotToolStep[] = [];
    let fullAssistantText = '';

    // Build initial conversation state for either Responses API or Chat Completions API
    const recentTurns = history.slice(-24);
    const responsesInput: Record<string, unknown>[] = recentTurns.map((msg) => ({
      type: 'message',
      role: msg.role,
      content: [
        {
          type: msg.role === 'user' ? 'input_text' : 'output_text',
          text: msg.content,
        },
      ],
    }));
    responsesInput.push({
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: userText }],
    });

    const chatMessages: Record<string, unknown>[] = [
      { role: 'system', content: instructions },
      ...recentTurns.map((msg) => ({ role: msg.role, content: msg.content })),
      { role: 'user', content: userText },
    ];

    try {
      for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
        let roundText = '';
        const onDelta = (chunk: string) => {
          roundText += chunk;
          fullAssistantText += chunk;
          params.onEvent({ type: 'delta', text: chunk });
        };

        const roundResult = target.protocol === 'responses'
          ? await runResponsesRound({
              target,
              instructions,
              input: responsesInput,
              tools: enabledTools,
              signal: controller.signal,
              onDelta,
            })
          : await runChatCompletionsRound({
              target,
              messages: chatMessages,
              tools: enabledTools,
              signal: controller.signal,
              onDelta,
            });

        if (roundResult.toolCalls.length === 0) {
          break;
        }

        if (target.protocol === 'responses') {
          if (roundText.trim()) {
            responsesInput.push({
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: roundText }],
            });
          }
        } else {
          chatMessages.push({
            role: 'assistant',
            content: roundText || null,
            tool_calls: roundResult.toolCalls.map((call) => ({
              id: call.callId,
              type: 'function',
              function: {
                name: call.name,
                arguments: call.argumentsRaw || '{}',
              },
            })),
          });
        }

        for (const call of roundResult.toolCalls) {
          const parsedArgs = parseToolArgs(call.argumentsRaw);
          params.onEvent({
            type: 'tool_call',
            callId: call.callId,
            name: call.name,
            arguments: parsedArgs,
          });

          let ok = true;
          let resultText = '';
          let structured: unknown = undefined;

          try {
            const rpcRes = await externalMcpService.handleJsonRpc(
              {
                jsonrpc: '2.0',
                id: call.callId,
                method: 'tools/call',
                params: {
                  name: call.name,
                  arguments: parsedArgs,
                },
              },
              params.userId,
              {
                authKind: 'jwt',
                scopes,
                permissionCeiling: config.maxPermissionMode,
              },
            ) as { content?: Array<{ text?: string }>; structuredContent?: unknown };

            structured = rpcRes?.structuredContent;
            const rawText = rpcRes?.content?.[0]?.text ?? JSON.stringify(structured ?? {});
            resultText = rawText.length > MAX_TOOL_OUTPUT_CHARS
              ? `${rawText.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n… [truncated]`
              : rawText;
          } catch (err) {
            ok = false;
            const errMsg = err instanceof Error ? err.message : 'Tool execution failed';
            structured = errMsg;
            resultText = JSON.stringify({ error: errMsg });
          }

          const { summary, sessionId } = summarizeToolResult(call.name, structured, ok);
          const step: DotToolStep = {
            callId: call.callId,
            name: call.name,
            arguments: parsedArgs,
            ok,
            summary,
            ...(sessionId ? { sessionId } : {}),
            data: structured,
          };
          toolSteps.push(step);
          params.onEvent({ type: 'tool_result', step });

          if (target.protocol === 'responses') {
            responsesInput.push({
              type: 'function_call',
              call_id: call.callId,
              name: call.name,
              arguments: call.argumentsRaw || '{}',
            });
            responsesInput.push({
              type: 'function_call_output',
              call_id: call.callId,
              output: resultText,
            });
          } else {
            chatMessages.push({
              role: 'tool',
              tool_call_id: call.callId,
              content: resultText,
            });
          }
        }
      }

      const finalContent = fullAssistantText.trim()
        || (toolSteps.length > 0 ? '已完成上述 mintcli 工具调用。' : '（无返回文本）');

      const assistantMessage: DotChatMessage = {
        id: randomUUID(),
        role: 'assistant',
        content: finalContent,
        model: target.model,
        connectionName: target.connectionName,
        ...(toolSteps.length > 0 ? { toolSteps } : {}),
        createdAt: new Date().toISOString(),
      };
      writeHistory(params.userId, [...nextHistory, assistantMessage]);
      params.onEvent({ type: 'done', message: assistantMessage });
      return assistantMessage;
    } catch (error) {
      const msg = controller.signal.aborted
        ? '已停止生成'
        : error instanceof Error
          ? error.message
          : 'Dot 对话请求失败';
      if (fullAssistantText.trim() || toolSteps.length > 0) {
        const partial: DotChatMessage = {
          id: randomUUID(),
          role: 'assistant',
          content: fullAssistantText.trim() || `[已中断] ${msg}`,
          model: target.model,
          connectionName: target.connectionName,
          ...(toolSteps.length > 0 ? { toolSteps } : {}),
          createdAt: new Date().toISOString(),
        };
        writeHistory(params.userId, [...nextHistory, partial]);
      }
      params.onEvent({ type: 'error', message: msg });
      throw error;
    } finally {
      params.signal?.removeEventListener('abort', onExternalAbort);
      if (activeControllers.get(userKey) === controller) {
        activeControllers.delete(userKey);
      }
    }
  },

  _setFetchForTests(fn: typeof fetch | null): void {
    customFetchForTests = fn;
  },

  _resetForTests(): void {
    memoryConfig = null;
    memoryHistories.clear();
    for (const c of activeControllers.values()) c.abort();
    activeControllers.clear();
    customFetchForTests = null;
  },
};
