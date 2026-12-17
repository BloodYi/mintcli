import { useEffect, useState } from 'react';
import { Check, KeyRound, Loader2, Network, Plug } from 'lucide-react';

import { api } from '@/shared/api';
import { extractApiErrorMessage, type ApiErrorPayload } from '@/shared/apiError';
import { OPEN_ACCOUNT_MANAGER_EVENT } from '@/shared/constants';

type OrchestratorConfigState = {
  enabled: boolean;
  maxConcurrencyPerParent: number;
  maxDepth: number;
  defaultWaitTimeoutSec: number;
  autoCleanupWorktrees: boolean;
  autoWakeParentOnQuestion: boolean;
};

type ProviderCapabilityItem = {
  provider: string;
  installed: boolean;
  authenticated: boolean;
  defaultModel: string | null;
};

type ApiConnectionCapabilityItem = {
  id: string;
  connectionId: string;
  name: string;
  agent: string;
  provider: string;
  protocol: string;
  authorized: boolean;
};

export default function OrchestratorSettingsSection() {
  const [config, setConfig] = useState<OrchestratorConfigState>({
    enabled: true,
    maxConcurrencyPerParent: 4,
    maxDepth: 1,
    defaultWaitTimeoutSec: 300,
    autoCleanupWorktrees: false,
    autoWakeParentOnQuestion: true,
  });
  const [providers, setProviders] = useState<ProviderCapabilityItem[]>([]);
  const [apiConnections, setApiConnections] = useState<ApiConnectionCapabilityItem[]>([]);
  const [saving, setSaving] = useState(false);
  const [syncingMcp, setSyncingMcp] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const res = await api.orchestrator.getConfig();
        if (!cancelled && res.ok) {
          const json = (await res.json()) as {
            data?: {
              config?: Partial<OrchestratorConfigState>;
              capabilities?: {
                providers?: ProviderCapabilityItem[];
                apiConnections?: ApiConnectionCapabilityItem[];
              };
            };
          };
          if (json.data?.config) {
            setConfig((prev) => ({ ...prev, ...json.data?.config }));
          }
          if (Array.isArray(json.data?.capabilities?.providers)) {
            setProviders(json.data.capabilities.providers);
          }
          if (Array.isArray(json.data?.capabilities?.apiConnections)) {
            setApiConnections(json.data.capabilities.apiConnections);
          }
        }
      } catch {
        // Keep defaults in test or offline mode.
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, []);

  const handleSave = async () => {
    setSaving(true);
    setMessage(null);
    try {
      const res = await api.orchestrator.updateConfig(config);
      const json = (await res.json().catch(() => null)) as (ApiErrorPayload & {
        data?: { config?: Partial<OrchestratorConfigState> };
      }) | null;
      if (!res.ok) {
        throw new Error(extractApiErrorMessage(json, `HTTP ${res.status}`));
      }
      if (json?.data?.config) {
        setConfig((prev) => ({ ...prev, ...json.data?.config }));
      }
      setMessage({ kind: 'ok', text: '跨引擎子代理委派配置已保存' });
    } catch (error) {
      setMessage({ kind: 'err', text: error instanceof Error ? error.message : '保存失败' });
    } finally {
      setSaving(false);
    }
  };

  const handleSyncExternalMcp = async (register: boolean) => {
    setSyncingMcp(true);
    setMessage(null);
    try {
      const res = await api.orchestrator.syncMcp(register);
      const json = (await res.json().catch(() => null)) as (ApiErrorPayload & {
        data?: { results?: Array<{ provider: string; ok: boolean; error?: string }> };
      }) | null;
      if (!res.ok) {
        throw new Error(extractApiErrorMessage(json, `HTTP ${res.status}`));
      }
      const summary = (json?.data?.results ?? [])
        .map((item) => `${item.provider}: ${item.ok ? '已同步' : item.error || '失败'}`)
        .join(' · ');
      setMessage({
        kind: 'ok',
        text: `${register ? '已注册' : '已移除'} Cursor / OpenCode / Antigravity MCP 配置（${summary || '完成'}）`,
      });
    } catch (error) {
      setMessage({ kind: 'err', text: error instanceof Error ? error.message : '同步失败' });
    } finally {
      setSyncingMcp(false);
    }
  };

  return (
    <section className="space-y-4 rounded-xl border border-border bg-card/50 p-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <Network className="h-4 w-4 text-indigo-500" />
            跨引擎子代理委派（mintcli_orchestrator）
          </h3>
          <p className="mt-1 text-xs text-muted-foreground">
            允许主会话通过内置 MCP 工具将子任务委派给其它引擎（Claude / Codex / Antigravity / Cursor / OpenCode）并可选独立 Git Worktree。Claude、Codex 与 Antigravity 按会话自动动态注入，子代理严格受父会话权限天花板约束，停止父会话时联动中止运行中的子代理。
          </p>
        </div>
        <label className="inline-flex shrink-0 cursor-pointer items-center gap-2 text-xs font-medium">
          <input
            type="checkbox"
            checked={config.enabled}
            onChange={(event) => setConfig((prev) => ({ ...prev, enabled: event.target.checked }))}
            className="h-4 w-4 rounded border-border accent-primary"
          />
          <span>启用委派</span>
        </label>
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        <label className="block space-y-1 text-xs">
          <span className="font-medium text-foreground">单会话最大并发子代理</span>
          <input
            type="number"
            min={1}
            max={12}
            value={config.maxConcurrencyPerParent}
            onChange={(event) =>
              setConfig((prev) => ({
                ...prev,
                maxConcurrencyPerParent: Number(event.target.value) || 4,
              }))
            }
            className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs text-foreground"
          />
        </label>

        <label className="block space-y-1 text-xs">
          <span className="font-medium text-foreground">最大嵌套深度（防套娃）</span>
          <input
            type="number"
            min={1}
            max={4}
            value={config.maxDepth}
            onChange={(event) =>
              setConfig((prev) => ({
                ...prev,
                maxDepth: Number(event.target.value) || 1,
              }))
            }
            className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs text-foreground"
          />
        </label>

        <label className="block space-y-1 text-xs">
          <span className="font-medium text-foreground">同步等待默认超时（秒）</span>
          <input
            type="number"
            min={15}
            max={600}
            value={config.defaultWaitTimeoutSec}
            onChange={(event) =>
              setConfig((prev) => ({
                ...prev,
                defaultWaitTimeoutSec: Number(event.target.value) || 300,
              }))
            }
            className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs text-foreground"
          />
        </label>
      </div>

      <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-foreground">
        <input
          type="checkbox"
          checked={config.autoWakeParentOnQuestion}
          onChange={(event) =>
            setConfig((prev) => ({
              ...prev,
              autoWakeParentOnQuestion: event.target.checked,
            }))
          }
          className="h-3.5 w-3.5 accent-primary"
        />
        子代理触发 AskUserQuestion 提问时自动唤醒父会话代答（也可在父会话顶部直接人工回答）
      </label>

      {providers.length > 0 && (
        <div className="space-y-1.5 text-[11px]">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-muted-foreground">可用目标引擎：</span>
            {providers.map((item) => (
              <span
                key={item.provider}
                className={`rounded-md border px-2 py-0.5 ${
                  item.installed && item.authenticated
                    ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                    : item.installed
                      ? 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                      : 'border-border bg-muted/40 text-muted-foreground'
                }`}
              >
                {item.provider}
                {item.installed ? (item.authenticated ? ' · 就绪' : ' · 未登录') : ' · 未安装'}
              </span>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-muted-foreground">第三方 API：</span>
            {apiConnections.length > 0 ? (
              apiConnections.map((conn) => (
                <span
                  key={conn.connectionId}
                  className={`rounded-md border px-2 py-0.5 ${
                    conn.authorized
                      ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                      : 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                  }`}
                >
                  API · {conn.name} ({conn.agent})
                  {conn.authorized ? ' · 就绪' : ' · 未填 Key'}
                </span>
              ))
            ) : (
              <span className="text-muted-foreground">暂未配置</span>
            )}
            <button
              type="button"
              onClick={() => window.dispatchEvent(new Event(OPEN_ACCOUNT_MANAGER_EVENT))}
              className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-0.5 text-[11px] font-medium text-primary hover:bg-accent"
            >
              <KeyRound className="h-3 w-3" />
              管理第三方 API
            </button>
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={saving}
          onClick={() => void handleSave()}
          className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
        >
          {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
          保存委派策略
        </button>

        <button
          type="button"
          disabled={syncingMcp}
          onClick={() => void handleSyncExternalMcp(true)}
          className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground hover:bg-accent disabled:opacity-50"
          title="将 mintcli_orchestrator 同步到 Cursor / OpenCode / Antigravity 原生 MCP 配置"
        >
          {syncingMcp ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plug className="h-3.5 w-3.5" />}
          同步 Cursor / OpenCode / Antigravity MCP
        </button>

        <button
          type="button"
          disabled={syncingMcp}
          onClick={() => void handleSyncExternalMcp(false)}
          className="inline-flex items-center gap-1.5 rounded-lg border border-border px-2.5 py-1.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
        >
          移除外部 MCP
        </button>

        {message && (
          <span className={`text-xs ${message.kind === 'ok' ? 'text-emerald-600 dark:text-emerald-400' : 'text-destructive'}`}>
            {message.text}
          </span>
        )}
      </div>
    </section>
  );
}
