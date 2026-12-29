import { useEffect, useState } from 'react';
import { Check, Loader2, Minimize2, Sparkles, Zap } from 'lucide-react';

import { api, readApiErrorMessage } from '@/shared/api';

type LightTextProtocol = 'openai_compatible' | 'anthropic' | 'gemini';

type LightTextConfigState = {
  enabled: boolean;
  autoSessionTitle: boolean;
  connectionId: string;
  protocol: LightTextProtocol;
  baseUrl: string;
  apiKey: string;
  hasApiKey: boolean;
  model: string;
  allowLocalhost: boolean;
  tasks: {
    commitMessage: boolean;
    sessionTitle: boolean;
    voicePolish: boolean;
    sideChat: boolean;
  };
};

type ReusableConnection = {
  id: string;
  name: string;
  model: string;
  protocol: string;
  baseUrl: string;
};

type IdleCompactionConfigState = {
  autoCompactEnabled: boolean;
  minContextTokens: number;
  subscriptionTtlMinutes: number;
  apiTtlMinutes: number;
};

export default function LightTextAndCompactionSection() {
  const [textConfig, setTextConfig] = useState<LightTextConfigState>({
    enabled: false,
    autoSessionTitle: false,
    connectionId: '',
    protocol: 'openai_compatible',
    baseUrl: '',
    apiKey: '',
    hasApiKey: false,
    model: '',
    allowLocalhost: false,
    tasks: {
      commitMessage: true,
      sessionTitle: true,
      voicePolish: false,
      sideChat: true,
    },
  });
  const [connections, setConnections] = useState<ReusableConnection[]>([]);
  const [compactionConfig, setCompactionConfig] = useState<IdleCompactionConfigState>({
    autoCompactEnabled: false,
    minContextTokens: 200_000,
    subscriptionTtlMinutes: 60,
    apiTtlMinutes: 5,
  });

  const [savingText, setSavingText] = useState(false);
  const [testingText, setTestingText] = useState(false);
  const [textMessage, setTextMessage] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const [savingCompaction, setSavingCompaction] = useState(false);
  const [compactionMessage, setCompactionMessage] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const [textRes, compRes] = await Promise.all([
          api.textGeneration.getConfig(),
          api.scheduledMessages.idleCompactionConfig(),
        ]);
        if (!cancelled && textRes.ok) {
          const data = (await textRes.json()) as {
            config?: Partial<LightTextConfigState>;
            connections?: ReusableConnection[];
          };
          if (data.config) {
            setTextConfig((prev) => ({
              ...prev,
              ...data.config,
              apiKey: '',
              tasks: { ...prev.tasks, ...(data.config?.tasks ?? {}) },
            }));
          }
          if (Array.isArray(data.connections)) {
            setConnections(data.connections);
          }
        }
        if (!cancelled && compRes.ok) {
          const data = (await compRes.json()) as { data?: Partial<IdleCompactionConfigState> };
          if (data.data) {
            setCompactionConfig((prev) => ({ ...prev, ...data.data }));
          }
        }
      } catch {
        // Keep defaults if endpoints are unavailable during unit tests.
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, []);

  const handleSaveTextConfig = async () => {
    setSavingText(true);
    setTextMessage(null);
    try {
      const res = await api.textGeneration.updateConfig({
        enabled: textConfig.enabled,
        autoSessionTitle: textConfig.autoSessionTitle,
        connectionId: textConfig.connectionId,
        protocol: textConfig.protocol,
        baseUrl: textConfig.baseUrl,
        ...(textConfig.apiKey.trim() ? { apiKey: textConfig.apiKey.trim() } : {}),
        model: textConfig.model,
        allowLocalhost: textConfig.allowLocalhost,
        tasks: textConfig.tasks,
      });
      const json = (await res.json().catch(() => null)) as {
        config?: Partial<LightTextConfigState>;
      } | null;
      if (!res.ok) {
        throw new Error(readApiErrorMessage(json) ?? `HTTP ${res.status}`);
      }
      if (json?.config) {
        setTextConfig((prev) => ({
          ...prev,
          ...json.config,
          apiKey: '',
          tasks: { ...prev.tasks, ...(json.config?.tasks ?? {}) },
        }));
      }
      setTextMessage({ kind: 'ok', text: '轻量文本模型配置已保存' });
    } catch (err) {
      setTextMessage({ kind: 'err', text: err instanceof Error ? err.message : '保存失败' });
    } finally {
      setSavingText(false);
    }
  };

  const handleTestTextConfig = async () => {
    setTestingText(true);
    setTextMessage(null);
    try {
      const res = await api.textGeneration.test({
        connectionId: textConfig.connectionId,
        protocol: textConfig.protocol,
        baseUrl: textConfig.baseUrl,
        ...(textConfig.apiKey.trim() ? { apiKey: textConfig.apiKey.trim() } : {}),
        model: textConfig.model,
        allowLocalhost: textConfig.allowLocalhost,
      });
      const json = (await res.json().catch(() => null)) as {
        model?: string;
        latencyMs?: number;
      } | null;
      if (!res.ok) {
        throw new Error(readApiErrorMessage(json) ?? `HTTP ${res.status}`);
      }
      setTextMessage({
        kind: 'ok',
        text: `连接成功：${json?.model || textConfig.model}（${json?.latencyMs ?? 0}ms）`,
      });
    } catch (err) {
      setTextMessage({ kind: 'err', text: err instanceof Error ? err.message : '连接测试失败' });
    } finally {
      setTestingText(false);
    }
  };

  const handleSaveCompaction = async () => {
    setSavingCompaction(true);
    setCompactionMessage(null);
    try {
      const res = await api.scheduledMessages.updateIdleCompactionConfig(compactionConfig);
      const json = (await res.json().catch(() => null)) as {
        data?: Partial<IdleCompactionConfigState>;
      } | null;
      if (!res.ok) {
        throw new Error(readApiErrorMessage(json) ?? `HTTP ${res.status}`);
      }
      if (json?.data) {
        setCompactionConfig((prev) => ({ ...prev, ...json.data }));
      }
      setCompactionMessage({ kind: 'ok', text: '智能压缩策略已保存' });
    } catch (err) {
      setCompactionMessage({ kind: 'err', text: err instanceof Error ? err.message : '保存失败' });
    } finally {
      setSavingCompaction(false);
    }
  };

  const usingSavedConnection = Boolean(textConfig.connectionId);

  return (
    <div className="space-y-6 border-t border-border pt-6">
      {/* 1. Light Text Generation */}
      <section className="space-y-4 rounded-xl border border-border bg-card/50 p-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground">
              <Sparkles className="h-4 w-4 text-primary" />
              独立轻量文本模型（省时省额度）
            </h3>
            <p className="mt-1 text-xs text-muted-foreground">
              将 Commit 信息生成、会话标题、语音润色与侧聊从主 Coding Agent 拆出，改用便宜快速的模型（复用已有第三方 API 或本地 Ollama）。未开启时全部保持原有行为。
            </p>
          </div>
          <label className="inline-flex shrink-0 cursor-pointer items-center gap-2 text-xs font-medium">
            <input
              type="checkbox"
              checked={textConfig.enabled}
              onChange={(e) => setTextConfig((prev) => ({ ...prev, enabled: e.target.checked }))}
              className="h-4 w-4 rounded border-border accent-primary"
            />
            <span>启用</span>
          </label>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block space-y-1 text-xs">
            <span className="font-medium text-foreground">复用已有第三方 API 连接</span>
            <select
              value={textConfig.connectionId}
              onChange={(e) => {
                const nextId = e.target.value;
                const matched = connections.find((item) => item.id === nextId);
                setTextConfig((prev) => ({
                  ...prev,
                  connectionId: nextId,
                  ...(matched?.model && !prev.model ? { model: matched.model } : {}),
                }));
              }}
              className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs text-foreground"
            >
              <option value="">自定义独立端点（OpenAI 兼容 / Anthropic / Gemini / Ollama）</option>
              {connections.map((conn) => (
                <option key={conn.id} value={conn.id}>
                  {conn.name} ({conn.model || conn.protocol})
                </option>
              ))}
            </select>
          </label>

          <label className="block space-y-1 text-xs">
            <span className="font-medium text-foreground">模型 ID</span>
            <input
              type="text"
              value={textConfig.model}
              onChange={(e) => setTextConfig((prev) => ({ ...prev, model: e.target.value }))}
              placeholder={usingSavedConnection ? '留空则用该连接默认模型' : '例如 gpt-4o-mini / claude-haiku-4-5 / qwen2.5:7b'}
              className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs text-foreground"
            />
          </label>
        </div>

        {!usingSavedConnection && (
          <div className="grid gap-3 sm:grid-cols-3">
            <label className="block space-y-1 text-xs">
              <span className="font-medium text-foreground">协议格式</span>
              <select
                value={textConfig.protocol}
                onChange={(e) =>
                  setTextConfig((prev) => ({ ...prev, protocol: e.target.value as LightTextProtocol }))
                }
                className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs text-foreground"
              >
                <option value="openai_compatible">OpenAI 兼容 (/chat/completions)</option>
                <option value="anthropic">Anthropic (/messages)</option>
                <option value="gemini">Gemini (:generateContent)</option>
              </select>
            </label>

            <label className="block space-y-1 text-xs">
              <span className="font-medium text-foreground">API Base URL</span>
              <input
                type="text"
                value={textConfig.baseUrl}
                onChange={(e) => setTextConfig((prev) => ({ ...prev, baseUrl: e.target.value }))}
                placeholder="https://api.openai.com/v1 或 http://127.0.0.1:11434/v1"
                className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs text-foreground"
              />
            </label>

            <label className="block space-y-1 text-xs">
              <span className="font-medium text-foreground">API Key</span>
              <input
                type="password"
                value={textConfig.apiKey}
                onChange={(e) => setTextConfig((prev) => ({ ...prev, apiKey: e.target.value }))}
                placeholder={textConfig.hasApiKey ? '已保存密钥（留空保持不变）' : '本地 Ollama 可留空'}
                className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs text-foreground"
              />
            </label>

            <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-muted-foreground sm:col-span-3">
              <input
                type="checkbox"
                checked={textConfig.allowLocalhost}
                onChange={(e) => setTextConfig((prev) => ({ ...prev, allowLocalhost: e.target.checked }))}
                className="h-3.5 w-3.5 rounded border-border accent-primary"
              />
              <span>允许本地 HTTP 回环地址（用于本机 Ollama / LM Studio，如 http://127.0.0.1:11434/v1）</span>
            </label>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-4 pt-1 text-xs">
          {(
            [
              ['commitMessage', 'Commit 信息生成'],
              ['sessionTitle', '会话标题生成'],
              ['sideChat', '侧聊 (Side Chat)'],
              ['voicePolish', '语音转写纠错润色'],
            ] as const
          ).map(([key, label]) => (
            <label key={key} className="inline-flex cursor-pointer items-center gap-1.5 text-foreground/90">
              <input
                type="checkbox"
                checked={textConfig.tasks[key]}
                onChange={(e) =>
                  setTextConfig((prev) => ({
                    ...prev,
                    tasks: { ...prev.tasks, [key]: e.target.checked },
                  }))
                }
                className="h-3.5 w-3.5 rounded border-border accent-primary"
              />
              <span>{label}</span>
            </label>
          ))}
        </div>

        <label className="flex items-start gap-2 text-xs">
          <input
            type="checkbox"
            className="mt-0.5 accent-primary"
            disabled={!textConfig.enabled || !textConfig.tasks.sessionTitle}
            checked={textConfig.autoSessionTitle}
            onChange={(event) => {
              const autoSessionTitle = event.currentTarget.checked;
              setTextConfig((prev) => ({ ...prev, autoSessionTitle }));
            }}
          />
          <span>
            新会话自动命名
            <span className="mt-1 block text-muted-foreground">
              需开启轻量文本模型和「会话标题生成」。将新会话的首条消息发送给所选模型生成侧栏标题，保留手动改名。
            </span>
          </span>
        </label>

        <div className="flex flex-wrap items-center gap-2 pt-1">
          <button
            type="button"
            disabled={savingText}
            onClick={() => void handleSaveTextConfig()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            {savingText ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
            保存轻量模型配置
          </button>
          <button
            type="button"
            disabled={testingText}
            onClick={() => void handleTestTextConfig()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted disabled:opacity-50"
          >
            {testingText ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Zap className="h-3.5 w-3.5" />}
            测试连通性
          </button>
          {textMessage && (
            <span className={`text-xs ${textMessage.kind === 'ok' ? 'text-emerald-600 dark:text-emerald-400' : 'text-destructive'}`}>
              {textMessage.text}
            </span>
          )}
        </div>
      </section>

      {/* 2. Claude Prompt Cache Idle Compaction */}
      <section className="space-y-4 rounded-xl border border-border bg-card/50 p-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground">
              <Minimize2 className="h-4 w-4 text-amber-500" />
              Claude Prompt Cache 过期智能压缩（Idle Compaction）
            </h3>
            <p className="mt-1 text-xs text-muted-foreground">
              当高上下文 Claude 会话（默认 ≥200K tokens）空闲且缓存即将过期时：输入框旁始终提供一键 Compact 芯片；开启下方自动开关后，会在缓存过期前 2 分钟趁热自动发送 /compact（存在待审批或后台任务时自动跳过）。
            </p>
          </div>
          <label className="inline-flex shrink-0 cursor-pointer items-center gap-2 text-xs font-medium">
            <input
              type="checkbox"
              checked={compactionConfig.autoCompactEnabled}
              onChange={(e) =>
                setCompactionConfig((prev) => ({ ...prev, autoCompactEnabled: e.target.checked }))
              }
              className="h-4 w-4 rounded border-border accent-primary"
            />
            <span>过期前自动压缩</span>
          </label>
        </div>

        <div className="grid gap-3 sm:grid-cols-3">
          <label className="block space-y-1 text-xs">
            <span className="font-medium text-foreground">触发上下文阈值（Tokens）</span>
            <input
              type="number"
              min={100_000}
              max={1_000_000}
              step={10_000}
              value={compactionConfig.minContextTokens}
              onChange={(e) =>
                setCompactionConfig((prev) => ({
                  ...prev,
                  minContextTokens: Number(e.target.value) || 200_000,
                }))
              }
              className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs text-foreground"
            />
          </label>

          <label className="block space-y-1 text-xs">
            <span className="font-medium text-foreground">订阅账号缓存窗口（分钟）</span>
            <input
              type="number"
              min={5}
              max={180}
              value={compactionConfig.subscriptionTtlMinutes}
              onChange={(e) =>
                setCompactionConfig((prev) => ({
                  ...prev,
                  subscriptionTtlMinutes: Number(e.target.value) || 60,
                }))
              }
              className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs text-foreground"
            />
          </label>

          <label className="block space-y-1 text-xs">
            <span className="font-medium text-foreground">API Key 缓存窗口（分钟）</span>
            <input
              type="number"
              min={2}
              max={60}
              value={compactionConfig.apiTtlMinutes}
              onChange={(e) =>
                setCompactionConfig((prev) => ({
                  ...prev,
                  apiTtlMinutes: Number(e.target.value) || 5,
                }))
              }
              className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs text-foreground"
            />
          </label>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={savingCompaction}
            onClick={() => void handleSaveCompaction()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            {savingCompaction ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
            保存压缩策略
          </button>
          {compactionMessage && (
            <span className={`text-xs ${compactionMessage.kind === 'ok' ? 'text-emerald-600 dark:text-emerald-400' : 'text-destructive'}`}>
              {compactionMessage.text}
            </span>
          )}
        </div>
      </section>
    </div>
  );
}
