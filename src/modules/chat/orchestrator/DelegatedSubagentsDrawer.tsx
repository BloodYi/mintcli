import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Bot,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  ExternalLink,
  GitBranch,
  KeyRound,
  Loader2,
  Network,
  Plus,
  RefreshCw,
  Send,
  Square,
  X,
} from 'lucide-react';

import { api } from '@/shared/api';
import { OPEN_ACCOUNT_MANAGER_EVENT } from '@/shared/constants';
import type { ChatMessage, LLMProvider } from '@/shared/types';
import type {
  DelegatedTaskRecord,
  OrchestratorCapabilities,
} from '@/modules/chat/orchestrator/types';

type DelegatedSubagentsDrawerProps = {
  isOpen: boolean;
  isMobile: boolean;
  sessionId: string | null;
  parentPermissionMode: string;
  tasks: DelegatedTaskRecord[];
  chatMessages: ChatMessage[];
  loading: boolean;
  onRefresh: () => Promise<void>;
  onOpenSession?: (sessionId: string) => void;
  onCancelTask: (taskId: string) => Promise<void>;
  onSendTaskMessage: (taskId: string, message: string) => Promise<void>;
  onCreateTask: (input: {
    provider: LLMProvider;
    connectionId?: string;
    task: string;
    title?: string;
    model?: string;
    role?: string;
    isolation?: 'shared' | 'worktree';
    parentPermissionMode?: string;
  }) => Promise<DelegatedTaskRecord | null>;
  onClose: () => void;
};

const PROVIDER_LABELS: Record<LLMProvider, string> = {
  claude: 'Claude',
  codex: 'Codex',
  antigravity: 'Antigravity',
  cursor: 'Cursor',
  opencode: 'OpenCode',
};

const API_AGENT_LABELS: Record<string, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
  chat: '纯对话',
};

const ROLES = [
  { value: 'general', label: 'General' },
  { value: 'implementation', label: 'Implementation' },
  { value: 'research', label: 'Research' },
  { value: 'review', label: 'Review' },
  { value: 'design', label: 'Design' },
  { value: 'test', label: 'Test' },
] as const;

function formatDuration(startIso: string, endIso: string | null): string {
  const start = Date.parse(startIso);
  const end = endIso ? Date.parse(endIso) : Date.now();
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return '';
  const totalSec = Math.round((end - start) / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}m ${secs}s`;
}

/**
 * Unified right-hand drawer showing both cross-provider delegated sub-agents
 * (with Open Session / Stop / Follow-up / Manual Dispatch) and native sub-agents
 * spawned in the current transcript.
 */
export default function DelegatedSubagentsDrawer({
  isOpen,
  isMobile,
  sessionId,
  parentPermissionMode,
  tasks,
  chatMessages,
  loading,
  onRefresh,
  onOpenSession,
  onCancelTask,
  onSendTaskMessage,
  onCreateTask,
  onClose,
}: DelegatedSubagentsDrawerProps) {
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [capabilities, setCapabilities] = useState<OrchestratorCapabilities | null>(null);
  const [targetSelection, setTargetSelection] = useState<string>('codex');
  const [targetModel, setTargetModel] = useState('');
  const [apiModelsCache, setApiModelsCache] = useState<Record<string, string[]>>({});
  const [loadingApiModels, setLoadingApiModels] = useState(false);
  const [targetRole, setTargetRole] = useState('implementation');
  const [targetIsolation, setTargetIsolation] = useState<'shared' | 'worktree'>('shared');
  const [taskTitle, setTaskTitle] = useState('');
  const [taskPrompt, setTaskPrompt] = useState('');
  const [creating, setCreating] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [followUpTaskId, setFollowUpTaskId] = useState<string | null>(null);
  const [followUpDraft, setFollowUpDraft] = useState('');
  const [sendingFollowUp, setSendingFollowUp] = useState(false);

  const loadCapabilities = useCallback(async () => {
    try {
      const res = await api.orchestrator.getCapabilities();
      if (res.ok) {
        const json = (await res.json()) as { data?: OrchestratorCapabilities };
        if (json.data) {
          setCapabilities(json.data);
        }
      }
    } catch {
      // Ignore in offline/test mode.
    }
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    void loadCapabilities();
    const onAccountsUpdated = () => {
      void loadCapabilities();
    };
    window.addEventListener('codex-account-updated', onAccountsUpdated);
    return () => {
      window.removeEventListener('codex-account-updated', onAccountsUpdated);
    };
  }, [isOpen, loadCapabilities]);

  const nativeSubagents = useMemo(
    () => chatMessages.filter((message) => message.isSubagentContainer),
    [chatMessages],
  );

  const apiConnections = useMemo(
    () => capabilities?.apiConnections ?? [],
    [capabilities],
  );

  const selectedApiConnection = useMemo(
    () => apiConnections.find((item) => item.connectionId === targetSelection) ?? null,
    [apiConnections, targetSelection],
  );

  const targetProvider: LLMProvider = selectedApiConnection
    ? selectedApiConnection.provider
    : (targetSelection as LLMProvider);

  const selectedProviderCap = useMemo(
    () => capabilities?.providers.find((item) => item.provider === targetProvider) ?? null,
    [capabilities, targetProvider],
  );

  useEffect(() => {
    if (!isOpen || !selectedApiConnection || !selectedApiConnection.authorized) return;
    if (selectedApiConnection.id in apiModelsCache) return;
    let cancelled = false;
    setLoadingApiModels(true);
    void api.codexConnections
      .models(selectedApiConnection.id)
      .then(async (res) => {
        if (!res.ok) return;
        const json = (await res.json().catch(() => null)) as { models?: string[]; data?: { models?: string[] } } | null;
        const list = Array.isArray(json?.models)
          ? json.models
          : Array.isArray(json?.data?.models)
            ? json.data.models
            : [];
        if (!cancelled) {
          setApiModelsCache((prev) => ({ ...prev, [selectedApiConnection.id]: list }));
        }
      })
      .catch(() => {
        if (!cancelled) {
          setApiModelsCache((prev) => ({ ...prev, [selectedApiConnection.id]: [] }));
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingApiModels(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, selectedApiConnection, apiModelsCache]);

  const selectedApiModelOptions = useMemo(() => {
    if (!selectedApiConnection) return [];
    const fetched = apiModelsCache[selectedApiConnection.id] ?? [];
    const combined = selectedApiConnection.defaultModel && !fetched.includes(selectedApiConnection.defaultModel)
      ? [selectedApiConnection.defaultModel, ...fetched]
      : fetched;
    return combined;
  }, [selectedApiConnection, apiModelsCache]);

  if (!isOpen) {
    return null;
  }

  const handleCreate = async () => {
    if (!taskPrompt.trim() || creating) return;
    setCreating(true);
    setFormError(null);
    try {
      await onCreateTask({
        provider: targetProvider,
        ...(selectedApiConnection ? { connectionId: selectedApiConnection.connectionId } : {}),
        task: taskPrompt.trim(),
        title: taskTitle.trim() || undefined,
        model: targetModel.trim() || selectedApiConnection?.defaultModel || undefined,
        role: targetRole,
        isolation: targetIsolation,
        parentPermissionMode,
      });
      setTaskTitle('');
      setTaskPrompt('');
      setShowCreateForm(false);
    } catch (error) {
      setFormError(error instanceof Error ? error.message : '派发子代理失败');
    } finally {
      setCreating(false);
    }
  };

  const handleSendFollowUp = async (taskId: string) => {
    if (!followUpDraft.trim() || sendingFollowUp) return;
    setSendingFollowUp(true);
    setFormError(null);
    try {
      await onSendTaskMessage(taskId, followUpDraft.trim());
      setFollowUpDraft('');
      setFollowUpTaskId(null);
    } catch (error) {
      setFormError(error instanceof Error ? error.message : '追加指令失败');
    } finally {
      setSendingFollowUp(false);
    }
  };

  return (
    <aside
      aria-label="子代理面板"
      className={
        isMobile
          ? 'fixed inset-x-2 bottom-2 top-16 z-40 flex flex-col overflow-hidden rounded-2xl border border-border bg-background shadow-2xl'
          : 'relative z-20 flex h-full w-[var(--mint-right-drawer-width,23rem)] max-w-[48%] min-w-72 shrink-0 flex-col border-l border-border bg-background/95'
      }
    >
      <header className="flex items-center justify-between gap-2 border-b border-border px-3 py-2.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <Network className="h-4 w-4 shrink-0 text-indigo-500 dark:text-indigo-400" />
          <div className="min-w-0">
            <h3 className="truncate text-xs font-semibold text-foreground">子代理中心（跨引擎 + 原生）</h3>
            <p className="truncate text-[10px] text-muted-foreground">
              实时围观、人工接管或手动派发跨引擎子任务
            </p>
          </div>
        </div>
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            onClick={() => setShowCreateForm((prev) => !prev)}
            disabled={!sessionId}
            title={sessionId ? '手动派发跨引擎子代理' : '先发送第一条消息建立会话后即可派发'}
            className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-primary disabled:opacity-40"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() => void onRefresh()}
            disabled={loading}
            title="刷新子代理状态"
            className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
          <button
            type="button"
            onClick={onClose}
            title="关闭子代理面板"
            aria-label="关闭子代理面板"
            className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </header>

      <div className="flex-1 space-y-3 overflow-y-auto p-3">
        {formError && (
          <div className="rounded-lg border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-xs text-destructive">
            {formError}
          </div>
        )}

        {showCreateForm && (
          <div className="space-y-2.5 rounded-xl border border-indigo-500/30 bg-indigo-500/[0.04] p-3 text-xs">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-foreground">派发跨引擎子代理</span>
              <button
                type="button"
                onClick={() => setShowCreateForm(false)}
                className="text-[11px] text-muted-foreground hover:text-foreground"
              >
                收起
              </button>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-1">
                  <label htmlFor="subagent-target-select" className="text-[11px] text-muted-foreground">
                    目标引擎 / 第三方 API
                  </label>
                  <button
                    type="button"
                    onClick={() => window.dispatchEvent(new Event(OPEN_ACCOUNT_MANAGER_EVENT))}
                    className="inline-flex items-center gap-0.5 text-[10px] font-medium text-primary hover:underline"
                    title="打开账号管理，新增或编辑第三方 API 连接"
                  >
                    <KeyRound className="h-2.5 w-2.5" />
                    {apiConnections.length > 0 ? '管理' : '添加 API'}
                  </button>
                </div>
                <select
                  id="subagent-target-select"
                  value={targetSelection}
                  onChange={(event) => {
                    const nextVal = event.target.value;
                    setTargetSelection(nextVal);
                    const matchedApi = apiConnections.find((item) => item.connectionId === nextVal);
                    setTargetModel(matchedApi?.defaultModel ?? '');
                  }}
                  className="w-full rounded-lg border border-border bg-background px-2 py-1 text-xs text-foreground"
                >
                  <optgroup label="内置引擎">
                    {(Object.keys(PROVIDER_LABELS) as LLMProvider[]).map((key) => {
                      const cap = capabilities?.providers.find((item) => item.provider === key);
                      const suffix = cap && !cap.installed ? ' (未安装)' : '';
                      return (
                        <option key={key} value={key}>
                          {PROVIDER_LABELS[key]}{suffix}
                        </option>
                      );
                    })}
                  </optgroup>
                  <optgroup label="第三方 API">
                    {apiConnections.length > 0 ? (
                      apiConnections.map((conn) => (
                        <option key={conn.connectionId} value={conn.connectionId}>
                          API · {conn.name} ({API_AGENT_LABELS[conn.agent] ?? conn.agent}){conn.authorized ? '' : ' · 未填 Key'}
                        </option>
                      ))
                    ) : (
                      <option value="" disabled>
                        暂未添加第三方 API（点上方「添加 API」）
                      </option>
                    )}
                  </optgroup>
                </select>
              </div>

              <label className="space-y-1">
                <span className="text-[11px] text-muted-foreground">角色</span>
                <select
                  value={targetRole}
                  onChange={(event) => setTargetRole(event.target.value)}
                  className="w-full rounded-lg border border-border bg-background px-2 py-1 text-xs text-foreground"
                >
                  {ROLES.map((item) => (
                    <option key={item.value} value={item.value}>{item.label}</option>
                  ))}
                </select>
              </label>
            </div>

            {selectedApiConnection && (
              <div
                className={`rounded-lg border px-2 py-1.5 text-[11px] ${
                  !selectedApiConnection.authorized
                    ? 'border-destructive/30 bg-destructive/10 text-destructive'
                    : selectedApiConnection.agent === 'chat'
                      ? 'border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-200'
                      : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-800 dark:text-emerald-200'
                }`}
              >
                {!selectedApiConnection.authorized ? (
                  <span>该第三方 API 尚未填写 API Key，请先点击上方「管理」补全凭据。</span>
                ) : selectedApiConnection.agent === 'chat' ? (
                  <span>
                    纯对话第三方 API（无本地文件/命令工具），适合调研、审查或总结；需改代码请在账号管理中将该 API 的执行 Agent 设为 Claude / Codex / agy。
                  </span>
                ) : (
                  <span>
                    使用第三方 API <strong>{selectedApiConnection.name}</strong> · 执行引擎：{PROVIDER_LABELS[selectedApiConnection.provider]} · 协议：{selectedApiConnection.protocol}（不影响主会话账号）
                  </span>
                )}
              </div>
            )}

            <div className="grid grid-cols-2 gap-2">
              <label className="space-y-1">
                <span className="flex items-center gap-1 text-[11px] text-muted-foreground">
                  模型（可选）
                  {loadingApiModels && <Loader2 className="h-2.5 w-2.5 animate-spin" />}
                </span>
                {selectedApiConnection ? (
                  <>
                    <input
                      type="text"
                      list={`subagent-api-models-${selectedApiConnection.id}`}
                      value={targetModel}
                      onChange={(event) => setTargetModel(event.target.value)}
                      placeholder={selectedApiConnection.defaultModel || '输入或选择模型 ID'}
                      className="w-full rounded-lg border border-border bg-background px-2 py-1 text-xs text-foreground"
                    />
                    {selectedApiModelOptions.length > 0 && (
                      <datalist id={`subagent-api-models-${selectedApiConnection.id}`}>
                        {selectedApiModelOptions.map((modelId) => (
                          <option key={modelId} value={modelId} />
                        ))}
                      </datalist>
                    )}
                  </>
                ) : selectedProviderCap && selectedProviderCap.models.length > 0 ? (
                  <select
                    value={targetModel}
                    onChange={(event) => setTargetModel(event.target.value)}
                    className="w-full rounded-lg border border-border bg-background px-2 py-1 text-xs text-foreground"
                  >
                    <option value="">默认模型</option>
                    {selectedProviderCap.models.map((item) => (
                      <option key={item.value} value={item.value}>{item.label}</option>
                    ))}
                  </select>
                ) : (
                  <input
                    type="text"
                    value={targetModel}
                    onChange={(event) => setTargetModel(event.target.value)}
                    placeholder="默认模型"
                    className="w-full rounded-lg border border-border bg-background px-2 py-1 text-xs text-foreground"
                  />
                )}
              </label>

              <label className="space-y-1">
                <span className="text-[11px] text-muted-foreground">目录隔离</span>
                <select
                  value={targetIsolation}
                  onChange={(event) => setTargetIsolation(event.target.value as 'shared' | 'worktree')}
                  className="w-full rounded-lg border border-border bg-background px-2 py-1 text-xs text-foreground"
                >
                  <option value="shared">共享当前目录</option>
                  <option value="worktree">独立 Git Worktree</option>
                </select>
              </label>
            </div>

            <input
              type="text"
              value={taskTitle}
              onChange={(event) => setTaskTitle(event.target.value)}
              placeholder="简短标题（可选）"
              className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs text-foreground"
            />

            <textarea
              rows={3}
              value={taskPrompt}
              onChange={(event) => setTaskPrompt(event.target.value)}
              placeholder="输入交给子代理的完整任务说明（完成后会自动汇报回主会话）…"
              className="w-full resize-none rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs text-foreground"
            />

            <button
              type="button"
              disabled={!taskPrompt.trim() || creating}
              onClick={() => void handleCreate()}
              className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
            >
              {creating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Network className="h-3.5 w-3.5" />}
              启动子代理
            </button>
          </div>
        )}

        <section className="space-y-2">
          <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            <span>跨引擎委派子代理 ({tasks.length})</span>
            {!showCreateForm && sessionId && (
              <button
                type="button"
                onClick={() => setShowCreateForm(true)}
                className="inline-flex items-center gap-0.5 text-[11px] font-medium normal-case text-primary hover:underline"
              >
                <Plus className="h-3 w-3" />
                派发任务
              </button>
            )}
          </div>

          {tasks.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border p-3 text-center text-xs text-muted-foreground">
              当前会话暂无跨引擎子代理。主 Agent 可通过 <code className="rounded bg-muted px-1">delegate_task</code> 自动委派，或点击右上角「+」手动派发。
            </div>
          ) : (
            <div className="space-y-2">
              {tasks.map((task) => {
                const isRunning = task.status === 'running' || task.status === 'queued';
                const duration = formatDuration(task.createdAt, task.completedAt);
                return (
                  <div
                    key={task.id}
                    className="space-y-2 rounded-xl border border-border bg-card/60 p-2.5 text-xs"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-1">
                          <span className="rounded bg-indigo-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-700 dark:text-indigo-300">
                            {PROVIDER_LABELS[task.provider] ?? task.provider}
                          </span>
                          {task.connectionName && (
                            <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                              API · {task.connectionName}
                            </span>
                          )}
                          {task.model && (
                            <span className="font-mono text-[10px] text-muted-foreground">{task.model}</span>
                          )}
                          <span className="rounded bg-muted px-1 py-0.5 text-[10px] uppercase text-muted-foreground">
                            {task.role}
                          </span>
                        </div>
                        <div className="font-medium text-foreground">{task.title}</div>
                      </div>

                      <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground">
                        {isRunning ? (
                          <>
                            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-indigo-500" />
                            <span className="text-indigo-600 dark:text-indigo-400">运行中</span>
                          </>
                        ) : task.status === 'completed' ? (
                          <>
                            <CircleCheck className="h-3.5 w-3.5 text-emerald-500" />
                            <span className="text-emerald-600 dark:text-emerald-400">已完成</span>
                          </>
                        ) : task.status === 'failed' ? (
                          <>
                            <CircleAlert className="h-3.5 w-3.5 text-destructive" />
                            <span className="text-destructive">失败</span>
                          </>
                        ) : (
                          <>
                            <CircleDashed className="h-3.5 w-3.5" />
                            <span>已取消</span>
                          </>
                        )}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 text-[10px] text-muted-foreground">
                      <span>权限: {task.permissionMode}</span>
                      {duration && <span>耗时: {duration}</span>}
                      {task.branchName && (
                        <span className="inline-flex items-center gap-0.5 font-mono">
                          <GitBranch className="h-2.5 w-2.5" />
                          {task.branchName}
                        </span>
                      )}
                    </div>

                    {task.error && (
                      <div className="rounded bg-destructive/10 px-2 py-1 text-[11px] text-destructive">
                        {task.error}
                      </div>
                    )}

                    {task.resultSummary && (
                      <div className="line-clamp-3 whitespace-pre-wrap rounded bg-muted/50 px-2 py-1.5 text-[11px] text-muted-foreground">
                        {task.resultSummary}
                      </div>
                    )}

                    <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                      {onOpenSession && (
                        <button
                          type="button"
                          onClick={() => onOpenSession(task.childSessionId)}
                          className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-1 text-[11px] font-medium text-foreground hover:bg-accent"
                        >
                          <ExternalLink className="h-3 w-3" />
                          打开子会话
                        </button>
                      )}

                      {isRunning ? (
                        <button
                          type="button"
                          onClick={() => void onCancelTask(task.id)}
                          className="inline-flex items-center gap-1 rounded-md border border-destructive/30 px-2 py-1 text-[11px] font-medium text-destructive hover:bg-destructive/10"
                        >
                          <Square className="h-2.5 w-2.5 fill-current" />
                          停止
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => {
                            setFollowUpTaskId((prev) => (prev === task.id ? null : task.id));
                            setFollowUpDraft('');
                          }}
                          className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-[11px] font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
                        >
                          <Send className="h-3 w-3" />
                          追加指令
                        </button>
                      )}
                    </div>

                    {followUpTaskId === task.id && (
                      <div className="flex items-center gap-1.5 pt-1">
                        <input
                          type="text"
                          value={followUpDraft}
                          onChange={(event) => setFollowUpDraft(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter' && !event.shiftKey) {
                              event.preventDefault();
                              void handleSendFollowUp(task.id);
                            }
                          }}
                          placeholder="给这个子代理继续发一条指令…"
                          className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground"
                        />
                        <button
                          type="button"
                          disabled={!followUpDraft.trim() || sendingFollowUp}
                          onClick={() => void handleSendFollowUp(task.id)}
                          className="rounded-md bg-primary px-2 py-1 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                        >
                          发送
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {nativeSubagents.length > 0 && (
          <section className="space-y-2 border-t border-border pt-3">
            <div className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
              原生子代理 ({nativeSubagents.length})
            </div>
            <div className="space-y-1.5">
              {nativeSubagents.map((message, index) => {
                const sub = message.subagent;
                const status = sub?.status ?? (message.toolResult ? 'completed' : 'running');
                return (
                  <div
                    key={String(message.toolId || message.id || index)}
                    className="flex items-center gap-2 rounded-lg border border-border/70 bg-muted/30 px-2.5 py-2 text-xs"
                  >
                    <Bot className="h-3.5 w-3.5 shrink-0 text-purple-500 dark:text-purple-400" />
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium text-foreground">
                        {sub?.description || sub?.name || sub?.type || 'Native Subagent'}
                      </div>
                      {sub?.model && (
                        <div className="truncate font-mono text-[10px] text-muted-foreground">{sub.model}</div>
                      )}
                    </div>
                    <span className="shrink-0 text-[10px] text-muted-foreground">{status}</span>
                  </div>
                );
              })}
            </div>
          </section>
        )}
      </div>
    </aside>
  );
}
