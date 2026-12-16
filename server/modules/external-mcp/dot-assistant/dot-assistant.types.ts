import type { ExternalMcpScope, PermissionCeiling } from '../oauth/oauth.types.js';

export type DotProtocol = 'responses' | 'chat_completions';

export type DotAssistantConfig = {
  name: string;
  /** Codex connection id, `'custom'`, or `''` for auto-selecting active ChatGPT/Codex connection. */
  connectionId: string;
  model: string;
  systemPrompt: string;
  maxPermissionMode: PermissionCeiling;
  allowWriteTools: boolean;
  allowApproveTools: boolean;
  customBaseUrl: string;
  customApiKey: string;
  customProtocol: DotProtocol;
};

export type PublicDotAssistantConfig = Omit<DotAssistantConfig, 'customApiKey'> & {
  hasCustomApiKey: boolean;
};

export type DotToolStep = {
  callId: string;
  name: string;
  arguments: Record<string, unknown>;
  ok: boolean;
  summary: string;
  sessionId?: string;
  data?: unknown;
};

export type DotChatMessage = {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  model?: string;
  connectionName?: string;
  toolSteps?: DotToolStep[];
  createdAt: string;
};

export type DotWorkspaceContext = {
  currentProject?: {
    projectId?: string;
    name?: string;
    displayName?: string;
    path?: string;
    fullPath?: string;
  } | null;
  currentSession?: {
    id?: string;
    summary?: string;
    provider?: string;
  } | null;
};

export type DotConnectionSummary = {
  id: string;
  name: string;
  kind: 'chatgpt' | 'api';
  protocol: string;
  model: string;
  authorized: boolean;
  email: string;
  subscriptionTier?: string;
};

export type DotToolSummary = {
  name: string;
  title: string;
  description: string;
  scope: ExternalMcpScope;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  enabled: boolean;
};

export type DotStreamEvent =
  | { type: 'start'; turnId: string; model: string; connectionName: string; protocol: DotProtocol }
  | { type: 'delta'; text: string }
  | { type: 'tool_call'; callId: string; name: string; arguments: Record<string, unknown> }
  | { type: 'tool_result'; step: DotToolStep }
  | { type: 'done'; message: DotChatMessage }
  | { type: 'error'; message: string };

export const DEFAULT_DOT_SYSTEM_PROMPT =
  '你是内置在 mintcli 中的专属 GPT 控制助手 Dot。'
  + '你可以直接调用 mintcli_* 工具：1) 控制工作区项目与多引擎会话（查项目/会话/状态/消息、新建或续跑 Claude/Codex/Antigravity/Cursor/OpenCode 任务、中止、处理审批）；'
  + '2) 监控所有 VPS（Komari 节点总览与详情）、本机资源/systemd服务/Docker容器与日志、其他 VPS 上的远端项目巡检与定时巡检告警。'
  + '执行原则：动手修改或启动耗时任务前先核对状态；长任务用 wait=false 并立即汇报 sessionId；始终用清晰简洁的中文回复。';

export const DEFAULT_DOT_ASSISTANT_CONFIG: DotAssistantConfig = {
  name: 'Dot',
  connectionId: '',
  model: '',
  systemPrompt: DEFAULT_DOT_SYSTEM_PROMPT,
  maxPermissionMode: 'default',
  allowWriteTools: true,
  allowApproveTools: true,
  customBaseUrl: '',
  customApiKey: '',
  customProtocol: 'responses',
};
