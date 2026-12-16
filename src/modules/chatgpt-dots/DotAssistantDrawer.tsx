import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Loader2,
  Send,
  Settings2,
  Sparkles,
  Square,
  Trash2,
  Wrench,
  X,
  XCircle,
} from 'lucide-react';

import { api } from '@/shared/api';
import { shouldSubmitOnEnterKey, useIsTouchMobileOrTablet } from '@/shared/hooks/useDeviceSettings';
import type { Project, ProjectSession } from '@/shared/types';
import type {
  DotAssistantConfig,
  DotAssistantStatePayload,
  DotChatMessage,
  DotProtocol,
  DotStreamEvent,
  DotToolStep,
  PermissionCeiling,
} from '@/modules/chatgpt-dots/types';

type DotAssistantDrawerProps = {
  isOpen: boolean;
  isMobile: boolean;
  selectedProject?: Project | null;
  selectedSession?: ProjectSession | null;
  onClose: () => void;
};

const PERMISSION_OPTIONS: Array<{ value: PermissionCeiling; label: string }> = [
  { value: 'plan', label: 'plan（仅规划）' },
  { value: 'default', label: 'default（写操作需审批）' },
  { value: 'acceptEdits', label: 'acceptEdits（自动允许编辑）' },
  { value: 'dontAsk', label: 'dontAsk（跳过确认）' },
  { value: 'bypassPermissions', label: 'bypassPermissions（全自动执行）' },
];

const STARTER_PROMPTS = [
  '列出所有项目和正在运行的会话',
  '检查目前有没有待审批的工具请求',
  '查看当前会话的最新进展并总结',
  '查看当前可用的模型和账号状态',
];

function ToolStepCard({
  step,
  onOpenSession,
}: {
  step: DotToolStep;
  onOpenSession: (sessionId: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);

  return (
    <div className="rounded-lg border border-border/70 bg-background/80 px-2.5 py-1.5 text-[11px]">
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left hover:text-foreground"
        >
          {expanded ? <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground" /> : <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground" />}
          {step.ok ? (
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
          ) : (
            <XCircle className="h-3.5 w-3.5 shrink-0 text-destructive" />
          )}
          <code className="truncate font-mono text-[10px] font-medium text-foreground">{step.name}</code>
          <span className="truncate text-muted-foreground">· {step.summary}</span>
        </button>
        {step.sessionId && (
          <button
            type="button"
            onClick={() => onOpenSession(step.sessionId!)}
            className="inline-flex shrink-0 items-center gap-1 rounded-md bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 hover:bg-emerald-500/25 dark:text-emerald-300"
          >
            打开会话
            <ExternalLink className="h-2.5 w-2.5" />
          </button>
        )}
      </div>

      {expanded && (
        <div className="mt-1.5 space-y-1 border-t border-border/50 pt-1.5 font-mono text-[10px] text-muted-foreground">
          {Object.keys(step.arguments || {}).length > 0 && (
            <pre className="max-h-28 overflow-auto whitespace-pre-wrap break-all rounded bg-muted/60 p-1.5">
              {JSON.stringify(step.arguments, null, 2)}
            </pre>
          )}
          {step.data !== undefined && (
            <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-all rounded bg-muted/40 p-1.5">
              {typeof step.data === 'string' ? step.data : JSON.stringify(step.data, null, 2)}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Global slide-over drawer for chatting directly with the built-in GPT Dot controller
 * and executing `mintcli_*` workspace tools in place.
 */
export default function DotAssistantDrawer({
  isOpen,
  isMobile,
  selectedProject = null,
  selectedSession = null,
  onClose,
}: DotAssistantDrawerProps) {
  const navigate = useNavigate();
  const isTouchMobileOrTablet = useIsTouchMobileOrTablet();
  const [state, setState] = useState<DotAssistantStatePayload | null>(null);
  const [messages, setMessages] = useState<DotChatMessage[]>([]);
  const [loading, setLoading] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);
  const [settingsNotice, setSettingsNotice] = useState<string | null>(null);

  // Editable settings form state
  const [cfgName, setCfgName] = useState('Dot');
  const [cfgConnectionId, setCfgConnectionId] = useState('');
  const [cfgModel, setCfgModel] = useState('');
  const [cfgSystemPrompt, setCfgSystemPrompt] = useState('');
  const [cfgPermission, setCfgPermission] = useState<PermissionCeiling>('default');
  const [cfgAllowWrite, setCfgAllowWrite] = useState(true);
  const [cfgAllowApprove, setCfgAllowApprove] = useState(true);
  const [cfgCustomBaseUrl, setCfgCustomBaseUrl] = useState('');
  const [cfgCustomApiKey, setCfgCustomApiKey] = useState('');
  const [cfgCustomProtocol, setCfgCustomProtocol] = useState<DotProtocol>('responses');
  const [availableModels, setAvailableModels] = useState<Array<{ value: string; label: string }>>([]);

  // Live streaming turn state
  const [draft, setDraft] = useState('');
  const [isStreaming, setIsStreaming] = useState(false);
  const [streamingText, setStreamingText] = useState('');
  const [streamingSteps, setStreamingSteps] = useState<DotToolStep[]>([]);
  const [pendingToolName, setPendingToolName] = useState<string | null>(null);
  const [streamMeta, setStreamMeta] = useState<{ model?: string; connectionName?: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  const syncFormFromConfig = useCallback((cfg: DotAssistantConfig) => {
    setCfgName(cfg.name || 'Dot');
    setCfgConnectionId(cfg.connectionId || '');
    setCfgModel(cfg.model || '');
    setCfgSystemPrompt(cfg.systemPrompt || '');
    setCfgPermission(cfg.maxPermissionMode || 'default');
    setCfgAllowWrite(cfg.allowWriteTools !== false);
    setCfgAllowApprove(cfg.allowApproveTools !== false);
    setCfgCustomBaseUrl(cfg.customBaseUrl || '');
    setCfgCustomApiKey('');
    setCfgCustomProtocol(cfg.customProtocol || 'responses');
  }, []);

  const loadState = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.externalMcp.dotAssistant.state();
      const json = (await res.json().catch(() => ({}))) as {
        data?: DotAssistantStatePayload;
        error?: { message?: string } | string;
      };
      if (!res.ok || !json.data) {
        const msg = typeof json.error === 'string' ? json.error : json.error?.message || `加载 Dot 状态失败 (${res.status})`;
        setError(msg);
        return;
      }
      setState(json.data);
      setMessages(json.data.messages || []);
      setAvailableModels(json.data.models || []);
      syncFormFromConfig(json.data.config);
    } catch (err) {
      setError(err instanceof Error ? err.message : '无法加载 Dot 助手状态');
    } finally {
      setLoading(false);
    }
  }, [syncFormFromConfig]);

  useEffect(() => {
    if (!isOpen) return;
    void loadState();
  }, [isOpen, loadState]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  useEffect(() => {
    if (isOpen && !showSettings) {
      window.setTimeout(() => inputRef.current?.focus(), 40);
    }
  }, [isOpen, showSettings]);

  useEffect(() => {
    if (listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight;
    }
  }, [messages.length, streamingText, streamingSteps.length, pendingToolName]);

  const handleConnectionChange = async (nextConnectionId: string) => {
    setCfgConnectionId(nextConnectionId);
    try {
      const res = await api.externalMcp.dotAssistant.models(nextConnectionId || undefined);
      if (res.ok) {
        const json = (await res.json()) as { data?: { models?: Array<{ value: string; label: string }> } };
        setAvailableModels(json.data?.models || []);
      }
    } catch {
      // keep existing model list
    }
  };

  const handleSaveSettings = async () => {
    setSavingSettings(true);
    setSettingsNotice(null);
    setError(null);
    try {
      const payload: Record<string, unknown> = {
        name: cfgName.trim() || 'Dot',
        connectionId: cfgConnectionId,
        model: cfgModel.trim(),
        systemPrompt: cfgSystemPrompt.trim(),
        maxPermissionMode: cfgPermission,
        allowWriteTools: cfgAllowWrite,
        allowApproveTools: cfgAllowApprove,
        customBaseUrl: cfgCustomBaseUrl.trim(),
        customProtocol: cfgCustomProtocol,
      };
      if (cfgCustomApiKey.trim()) {
        payload.customApiKey = cfgCustomApiKey.trim();
      }
      const res = await api.externalMcp.dotAssistant.updateConfig(payload);
      const json = (await res.json().catch(() => ({}))) as {
        data?: { config?: DotAssistantConfig };
        error?: { message?: string } | string;
      };
      if (!res.ok) {
        const msg = typeof json.error === 'string' ? json.error : json.error?.message || `保存失败 (${res.status})`;
        setError(msg);
        return;
      }
      setSettingsNotice('Dot 配置已保存');
      setCfgCustomApiKey('');
      await loadState();
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存配置失败');
    } finally {
      setSavingSettings(false);
    }
  };

  const handleClear = async () => {
    if (isStreaming) return;
    try {
      await api.externalMcp.dotAssistant.clear();
      setMessages([]);
      setError(null);
    } catch {
      // ignore
    }
  };

  const handleAbort = async () => {
    abortRef.current?.abort();
    try {
      await api.externalMcp.dotAssistant.abort();
    } catch {
      // ignore
    }
  };

  const handleOpenSession = (sessionId: string) => {
    navigate(`/session/${encodeURIComponent(sessionId)}`);
    if (isMobile) {
      onClose();
    }
  };

  const sendPrompt = async (rawText: string) => {
    const text = rawText.trim();
    if (!text || isStreaming) return;

    setDraft('');
    setError(null);
    setIsStreaming(true);
    setStreamingText('');
    setStreamingSteps([]);
    setPendingToolName(null);
    setStreamMeta(null);

    const optimisticUserMsg: DotChatMessage = {
      id: `local-${Date.now()}`,
      role: 'user',
      content: text,
      createdAt: new Date().toISOString(),
    };
    setMessages((prev) => [...prev, optimisticUserMsg]);

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const res = await api.externalMcp.dotAssistant.chat(
        {
          message: text,
          context: {
            currentProject: selectedProject
              ? {
                  projectId: selectedProject.projectId,
                  name: selectedProject.name,
                  displayName: selectedProject.displayName,
                  path: selectedProject.path,
                  fullPath: selectedProject.fullPath,
                }
              : null,
            currentSession: selectedSession
              ? {
                  id: selectedSession.id,
                  summary: selectedSession.summary,
                  provider: selectedSession.__provider,
                }
              : null,
          },
        },
        { signal: controller.signal },
      );

      if (!res.ok) {
        const errJson = (await res.json().catch(() => ({}))) as { error?: { message?: string } | string };
        const msg = typeof errJson.error === 'string'
          ? errJson.error
          : errJson.error?.message || `请求失败 (HTTP ${res.status})`;
        setError(msg);
        return;
      }

      if (!res.body) {
        setError('服务器未返回流式数据');
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let receivedDone = false;

      const handleSseLine = (line: string) => {
        if (!line.startsWith('data:')) return;
        const raw = line.slice(5).trim();
        if (!raw || raw === '[DONE]') return;
        let evt: DotStreamEvent;
        try {
          evt = JSON.parse(raw) as DotStreamEvent;
        } catch {
          return;
        }
        if (evt.type === 'start') {
          setStreamMeta({ model: evt.model, connectionName: evt.connectionName });
        } else if (evt.type === 'delta') {
          setStreamingText((prev) => prev + evt.text);
        } else if (evt.type === 'tool_call') {
          setPendingToolName(evt.name);
        } else if (evt.type === 'tool_result') {
          setPendingToolName(null);
          setStreamingSteps((prev) => [...prev, evt.step]);
        } else if (evt.type === 'done') {
          receivedDone = true;
          setMessages((prev) => [...prev, evt.message]);
          setStreamingText('');
          setStreamingSteps([]);
          setPendingToolName(null);
        } else if (evt.type === 'error') {
          setError(evt.message);
        }
      };

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          handleSseLine(line);
        }
      }
      if (buffer.trim()) {
        handleSseLine(buffer.trim());
      }

      if (!receivedDone && !controller.signal.aborted) {
        await loadState();
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        setError(err instanceof Error ? err.message : '与 Dot 通信失败');
      }
    } finally {
      abortRef.current = null;
      setIsStreaming(false);
      setPendingToolName(null);
    }
  };

  if (!isOpen || typeof document === 'undefined') {
    return null;
  }

  const enabledToolCount = (state?.tools || []).filter((t) => t.enabled).length;
  const activeConn = state?.connections.find((c) => c.id === state.activeConnectionId);
  const activeBadge = state?.activeConnectionId === 'custom'
    ? `自定义 API · ${state.config.model || state.defaultModel}`
    : activeConn
      ? `${activeConn.name} · ${state?.config.model || state?.defaultModel || 'auto'}`
      : '未选择 GPT 账号';

  return createPortal(
    <div className="fixed inset-0 z-[80] flex justify-end" role="dialog" aria-modal="true" aria-label="Dot 控制助手">
      <div
        className="absolute inset-0 bg-black/40 backdrop-blur-[1px]"
        onClick={onClose}
        aria-hidden="true"
      />
      <aside
        className={
          isMobile
            ? 'relative z-10 flex h-full w-full flex-col bg-background shadow-2xl'
            : 'relative z-10 flex h-full w-[440px] max-w-[92vw] flex-col border-l border-border bg-background shadow-2xl'
        }
      >
        {/* Header */}
        <header className="flex items-center justify-between gap-2 border-b border-border px-3.5 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-500">
              <Sparkles className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <h2 className="truncate text-sm font-semibold text-foreground">{state?.config.name || 'Dot'}</h2>
                <span className="rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                  GPT 控制助手
                </span>
              </div>
              <p className="truncate text-[11px] text-muted-foreground" title={activeBadge}>{state && (activeConn || state.activeConnectionId === 'custom') ? '额度来源：' : ''}{activeBadge}</p>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => {
                setShowSettings((prev) => !prev);
                setSettingsNotice(null);
              }}
              aria-label="Dot 设置"
              title="配置 Dot 模型、人设与权限"
              className={`rounded-lg p-1.5 text-xs transition-colors ${
                showSettings
                  ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-300'
                  : 'text-muted-foreground hover:bg-accent hover:text-foreground'
              }`}
            >
              <Settings2 className="h-4 w-4" />
            </button>
            {messages.length > 0 && (
              <button
                type="button"
                onClick={() => void handleClear()}
                disabled={isStreaming}
                aria-label="清空 Dot 对话"
                title="清空对话记录"
                className="rounded-lg p-1.5 text-muted-foreground hover:bg-accent hover:text-destructive disabled:opacity-40"
              >
                <Trash2 className="h-4 w-4" />
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭 Dot 助手"
              title="关闭"
              className="rounded-lg p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </header>

        {/* Context & tools ribbon */}
        <div className="flex flex-wrap items-center justify-between gap-1.5 border-b border-border/60 bg-muted/30 px-3.5 py-1.5 text-[11px] text-muted-foreground">
          <span className="truncate">
            {selectedProject
              ? `当前项目：${selectedProject.displayName || selectedProject.name}`
              : '全局工作区模式'}
            {selectedSession ? ` · 当前会话已关联` : ''}
          </span>
          <span className="inline-flex shrink-0 items-center gap-1 rounded bg-background/80 px-1.5 py-0.5 text-[10px]">
            <Wrench className="h-3 w-3 text-emerald-500" />
            {enabledToolCount || 14} 项控制工具
          </span>
        </div>

        {/* Settings panel */}
        {showSettings ? (
          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3.5 text-xs">
            <div className="space-y-1">
              <label className="font-medium text-foreground">助手名称</label>
              <input
                type="text"
                value={cfgName}
                onChange={(e) => setCfgName(e.target.value)}
                className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs"
              />
            </div>

            <div className="space-y-1">
              <label className="font-medium text-foreground">GPT 账号 / API 来源</label>
              <select
                aria-label="GPT 账号来源"
                value={cfgConnectionId}
                onChange={(e) => void handleConnectionChange(e.target.value)}
                className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs"
              >
                <option value="">自动选择当前可用 ChatGPT / Codex 账号</option>
                {(state?.connections || []).map((conn) => (
                  <option key={conn.id} value={conn.id}>
                    {conn.name}
                    {conn.kind === 'chatgpt'
                      ? ` (ChatGPT${conn.email ? ` · ${conn.email}` : ''}${conn.subscriptionTier ? ` · ${conn.subscriptionTier}` : ''})`
                      : ` (API · ${conn.protocol})`}
                    {!conn.authorized ? ' [未授权]' : ''}
                  </option>
                ))}
                <option value="custom">自定义 OpenAI 兼容 API</option>
              </select>
              <p className="leading-relaxed text-muted-foreground">
                Dot 没有独立额度。对话会使用所选账号或 API 的额度，自动选择时可能使用当前登录的 ChatGPT 账号。
              </p>
            </div>

            {cfgConnectionId === 'custom' && (
              <div className="space-y-2 rounded-lg border border-border bg-muted/30 p-2.5">
                <div className="space-y-1">
                  <label className="font-medium text-foreground">API Base URL (HTTPS)</label>
                  <input
                    type="url"
                    placeholder="https://api.openai.com/v1"
                    value={cfgCustomBaseUrl}
                    onChange={(e) => setCfgCustomBaseUrl(e.target.value)}
                    className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 font-mono text-[11px]"
                  />
                </div>
                <div className="space-y-1">
                  <label className="font-medium text-foreground">
                    API Key {state?.config.hasCustomApiKey ? '（已保存，留空则保持不变）' : ''}
                  </label>
                  <input
                    type="password"
                    placeholder="sk-..."
                    value={cfgCustomApiKey}
                    onChange={(e) => setCfgCustomApiKey(e.target.value)}
                    className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 font-mono text-[11px]"
                  />
                </div>
                <div className="space-y-1">
                  <label className="font-medium text-foreground">接口协议</label>
                  <select
                    value={cfgCustomProtocol}
                    onChange={(e) => setCfgCustomProtocol(e.target.value as DotProtocol)}
                    className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs"
                  >
                    <option value="responses">OpenAI Responses API（推荐）</option>
                    <option value="chat_completions">OpenAI Chat Completions API</option>
                  </select>
                </div>
              </div>
            )}

            <div className="space-y-1">
              <label className="font-medium text-foreground">模型（留空自动使用账号默认模型）</label>
              <input
                type="text"
                list="dot-model-options"
                placeholder={state?.defaultModel || 'gpt-5.4 / gpt-4o'}
                value={cfgModel}
                onChange={(e) => setCfgModel(e.target.value)}
                className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 font-mono text-[11px]"
              />
              <datalist id="dot-model-options">
                {availableModels.map((m) => (
                  <option key={m.value} value={m.value}>
                    {m.label}
                  </option>
                ))}
              </datalist>
            </div>

            <div className="space-y-1">
              <label className="font-medium text-foreground">Dot 人设 / 系统指令</label>
              <textarea
                rows={4}
                value={cfgSystemPrompt}
                onChange={(e) => setCfgSystemPrompt(e.target.value)}
                placeholder="可粘贴你的 ChatGPT Dot 的专属指令与风格设定..."
                className="w-full resize-y rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs leading-relaxed"
              />
            </div>

            <div className="space-y-2 rounded-lg border border-border bg-muted/30 p-2.5">
              <div className="space-y-1">
                <label className="font-medium text-foreground">派发任务的权限上限</label>
                <select
                  value={cfgPermission}
                  onChange={(e) => setCfgPermission(e.target.value as PermissionCeiling)}
                  className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs"
                >
                  {PERMISSION_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
              <label className="flex cursor-pointer items-center gap-2 text-[11px]">
                <input
                  type="checkbox"
                  checked={cfgAllowWrite}
                  onChange={(e) => setCfgAllowWrite(e.target.checked)}
                  className="h-3.5 w-3.5 accent-emerald-500"
                />
                <span>允许写操作（新建/发送/中止项目会话）</span>
              </label>
              <label className="flex cursor-pointer items-center gap-2 text-[11px]">
                <input
                  type="checkbox"
                  checked={cfgAllowApprove}
                  onChange={(e) => setCfgAllowApprove(e.target.checked)}
                  className="h-3.5 w-3.5 accent-emerald-500"
                />
                <span>允许远程审批工具执行与回答提问</span>
              </label>
            </div>

            {error && (
              <div role="alert" className="rounded-lg border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-[11px] text-destructive">
                {error}
              </div>
            )}
            {settingsNotice && (
              <div className="rounded-lg bg-emerald-500/15 px-2.5 py-2 text-[11px] text-emerald-700 dark:text-emerald-300">
                {settingsNotice}
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setShowSettings(false)}
                className="rounded-lg border border-border px-3 py-1.5 text-xs hover:bg-accent"
              >
                返回对话
              </button>
              <button
                type="button"
                disabled={savingSettings}
                onClick={() => void handleSaveSettings()}
                className="rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
              >
                {savingSettings ? '保存中...' : '保存设置'}
              </button>
            </div>
          </div>
        ) : (
          <>
            {/* Message transcript */}
            <div ref={listRef} className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3.5 py-3 text-xs">
              {loading && messages.length === 0 ? (
                <div className="flex h-full items-center justify-center gap-2 text-muted-foreground">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>正在加载 Dot 助手...</span>
                </div>
              ) : messages.length === 0 && !isStreaming ? (
                <div className="flex h-full flex-col items-center justify-center text-center">
                  <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-emerald-500/15 text-emerald-500">
                    <Sparkles className="h-6 w-6" />
                  </div>
                  <h3 className="text-sm font-semibold text-foreground">直接指挥 {state?.config.name || 'Dot'} 控制 mintcli</h3>
                  <p className="mt-1 max-w-[20rem] text-[11px] leading-relaxed text-muted-foreground">
                    由你绑定的 GPT 账号驱动，已挂载全部项目与会话控制工具，可原地查进度、开新任务、发指令、中止或审批。
                  </p>
                  <div className="mt-4 grid w-full gap-1.5">
                    {STARTER_PROMPTS.map((prompt) => (
                      <button
                        key={prompt}
                        type="button"
                        onClick={() => void sendPrompt(prompt)}
                        className="rounded-xl border border-border/80 bg-muted/30 px-3 py-2 text-left text-[11px] text-foreground transition-colors hover:border-emerald-500/40 hover:bg-emerald-500/5"
                      >
                        {prompt}
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                <>
                  {messages.map((msg) => (
                    <div
                      key={msg.id}
                      className={
                        msg.role === 'user'
                          ? 'ml-8 rounded-2xl rounded-tr-sm bg-primary px-3 py-2 text-primary-foreground'
                          : 'space-y-2 rounded-2xl rounded-tl-sm border border-border/70 bg-muted/30 px-3 py-2.5 text-foreground'
                      }
                    >
                      {msg.role === 'user' ? (
                        <p className="whitespace-pre-wrap break-words leading-relaxed">{msg.content}</p>
                      ) : (
                        <>
                          {msg.toolSteps && msg.toolSteps.length > 0 && (
                            <div className="space-y-1.5">
                              {msg.toolSteps.map((step) => (
                                <ToolStepCard key={step.callId} step={step} onOpenSession={handleOpenSession} />
                              ))}
                            </div>
                          )}
                          <div className="prose prose-xs max-w-none break-words dark:prose-invert">
                            <ReactMarkdown remarkPlugins={[remarkGfm]}>{msg.content}</ReactMarkdown>
                          </div>
                          {(msg.model || msg.connectionName) && (
                            <div className="border-t border-border/40 pt-1 text-[10px] text-muted-foreground">
                              {msg.connectionName ? `${msg.connectionName} · ` : ''}
                              {msg.model || ''}
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  ))}

                  {isStreaming && (
                    <div className="space-y-2 rounded-2xl rounded-tl-sm border border-emerald-500/30 bg-emerald-500/5 px-3 py-2.5 text-foreground">
                      {streamingSteps.length > 0 && (
                        <div className="space-y-1.5">
                          {streamingSteps.map((step) => (
                            <ToolStepCard key={step.callId} step={step} onOpenSession={handleOpenSession} />
                          ))}
                        </div>
                      )}
                      {pendingToolName && (
                        <div className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500/15 px-2 py-1 text-[11px] text-emerald-700 dark:text-emerald-300">
                          <Loader2 className="h-3 w-3 animate-spin" />
                          <span>正在执行 <code>{pendingToolName}</code>...</span>
                        </div>
                      )}
                      {streamingText ? (
                        <div className="prose prose-xs max-w-none break-words dark:prose-invert">
                          <ReactMarkdown remarkPlugins={[remarkGfm]}>{streamingText}</ReactMarkdown>
                        </div>
                      ) : !pendingToolName ? (
                        <div className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground">
                          <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-500" />
                          <span>{streamMeta?.model ? `${streamMeta.model} 思考中...` : 'Dot 正在思考...'}</span>
                        </div>
                      ) : null}
                    </div>
                  )}
                </>
              )}

              {error && (
                <div role="alert" className="rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-[11px] text-destructive">
                  <div>{error}</div>
                  {error.includes('账号') && (
                    <button
                      type="button"
                      onClick={() => setShowSettings(true)}
                      className="mt-1 underline hover:opacity-80"
                    >
                      去配置 Dot 账号 / API →
                    </button>
                  )}
                </div>
              )}
            </div>

            {/* Composer */}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void sendPrompt(draft);
              }}
              className="border-t border-border bg-background/95 p-3"
            >
              <div className="flex items-end gap-2 rounded-xl border border-border bg-muted/20 p-1.5 focus-within:border-emerald-500/60">
                <textarea
                  ref={inputRef}
                  rows={2}
                  enterKeyHint={isTouchMobileOrTablet ? 'enter' : 'send'}
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing) return;
                    if (shouldSubmitOnEnterKey(e, isTouchMobileOrTablet)) {
                      e.preventDefault();
                      void sendPrompt(draft);
                    }
                  }}
                  placeholder={
                    isTouchMobileOrTablet
                      ? `向 ${state?.config.name || 'Dot'} 下达指令（Enter 换行，点击按钮发送）...`
                      : `向 ${state?.config.name || 'Dot'} 下达指令（Enter 发送，Shift+Enter 换行）...`
                  }
                  className="max-h-32 min-h-[40px] flex-1 resize-none bg-transparent px-2 py-1 text-xs outline-none placeholder:text-muted-foreground"
                />
                {isStreaming ? (
                  <button
                    type="button"
                    onClick={() => void handleAbort()}
                    aria-label="停止生成"
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-destructive text-destructive-foreground hover:opacity-90"
                  >
                    <Square className="h-3.5 w-3.5 fill-current" />
                  </button>
                ) : (
                  <button
                    type="submit"
                    disabled={!draft.trim()}
                    aria-label="发送给 Dot"
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-emerald-600 text-white hover:bg-emerald-500 disabled:opacity-40"
                  >
                    <Send className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            </form>
          </>
        )}
      </aside>
    </div>,
    document.body,
  );
}
