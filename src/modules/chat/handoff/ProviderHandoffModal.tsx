import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowRightLeft, Eye, Loader2, X } from 'lucide-react';

import { api } from '@/shared/api';
import type { LLMProvider } from '@/shared/types';
import type { OrchestratorCapabilities } from '@/modules/chat/orchestrator/types';

type ProviderHandoffModalProps = {
  isOpen: boolean;
  sourceSessionId: string;
  sourceProvider: LLMProvider;
  onClose: () => void;
  onHandoffComplete: (targetSessionId: string) => void;
};

const PROVIDERS: Array<{ value: LLMProvider; label: string }> = [
  { value: 'claude', label: 'Claude' },
  { value: 'codex', label: 'Codex' },
  { value: 'antigravity', label: 'Antigravity' },
  { value: 'cursor', label: 'Cursor' },
  { value: 'opencode', label: 'OpenCode' },
];

const BUDGETS = [4000, 8000, 16000, 32000];

export default function ProviderHandoffModal({
  isOpen,
  sourceSessionId,
  sourceProvider,
  onClose,
  onHandoffComplete,
}: ProviderHandoffModalProps) {
  const defaultTarget = PROVIDERS.find((p) => p.value !== sourceProvider)?.value ?? 'codex';
  const [targetSelection, setTargetSelection] = useState<string>(defaultTarget);
  const [targetModel, setTargetModel] = useState('');
  const [tokenBudget, setTokenBudget] = useState(16000);
  const [nextPrompt, setNextPrompt] = useState('');
  const [capabilities, setCapabilities] = useState<OrchestratorCapabilities | null>(null);
  const [preview, setPreview] = useState<{
    estimatedTokens: number;
    includedMessages: number;
    omittedMessages: number;
    prompt: string;
  } | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [executing, setExecuting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    void api.orchestrator
      .getCapabilities()
      .then(async (res) => {
        if (!cancelled && res.ok) {
          const json = (await res.json()) as { data?: OrchestratorCapabilities };
          if (json.data) setCapabilities(json.data);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [isOpen]);

  if (!isOpen) return null;

  const apiConnections = capabilities?.apiConnections ?? [];
  const selectedApiConn = apiConnections.find((item) => item.connectionId === targetSelection) ?? null;
  const targetProvider: LLMProvider = selectedApiConn
    ? selectedApiConn.provider
    : (targetSelection as LLMProvider);
  const targetCap = capabilities?.providers.find((p) => p.provider === targetProvider) ?? null;

  const handlePreview = async () => {
    setPreviewLoading(true);
    setError(null);
    try {
      const res = await api.handoff.preview({
        sourceSessionId,
        targetProvider,
        tokenBudget,
        nextPrompt: nextPrompt.trim() || undefined,
      });
      const json = (await res.json().catch(() => null)) as {
        data?: { estimatedTokens: number; includedMessages: number; omittedMessages: number; prompt: string };
        error?: { message?: string };
      } | null;
      if (!res.ok || !json?.data) {
        throw new Error(json?.error?.message || `HTTP ${res.status}`);
      }
      setPreview(json.data);
    } catch (err) {
      setError(err instanceof Error ? err.message : '预览交接上下文失败');
    } finally {
      setPreviewLoading(false);
    }
  };

  const handleExecute = async () => {
    setExecuting(true);
    setError(null);
    try {
      const res = await api.handoff.execute({
        sourceSessionId,
        targetProvider,
        ...(selectedApiConn ? { targetConnectionId: selectedApiConn.connectionId } : {}),
        targetModel: targetModel.trim() || selectedApiConn?.defaultModel || undefined,
        tokenBudget,
        nextPrompt: nextPrompt.trim() || undefined,
        dispatchNow: true,
      });
      const json = (await res.json().catch(() => null)) as {
        data?: { targetSessionId: string };
        error?: { message?: string };
      } | null;
      if (!res.ok || !json?.data?.targetSessionId) {
        throw new Error(json?.error?.message || `HTTP ${res.status}`);
      }
      onHandoffComplete(json.data.targetSessionId);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '执行引擎交接失败');
    } finally {
      setExecuting(false);
    }
  };

  const modal = (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs">
      <div className="w-full max-w-lg space-y-4 rounded-2xl border border-border bg-background p-4 shadow-2xl">
        <div className="flex items-center justify-between border-b border-border pb-2.5">
          <div className="flex items-center gap-2">
            <ArrowRightLeft className="h-4 w-4 text-primary" />
            <div>
              <h3 className="text-sm font-semibold text-foreground">会中切换引擎交接（Portable Handoff）</h3>
              <p className="text-[11px] text-muted-foreground">
                按 Token 预算打包首条目标 + 近期上下文与关键改动，无缝交给另一引擎继续。
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭交接弹窗"
            className="rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {error && (
          <div className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {error}
          </div>
        )}

        <div className="grid grid-cols-2 gap-3 text-xs">
          <label className="space-y-1">
            <span className="font-medium text-foreground">目标引擎 / 第三方 API</span>
            <select
              value={targetSelection}
              onChange={(e) => {
                const next = e.target.value;
                setTargetSelection(next);
                const matchedApi = apiConnections.find((item) => item.connectionId === next);
                setTargetModel(matchedApi?.defaultModel ?? '');
              }}
              className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs"
            >
              <optgroup label="内置引擎">
                {PROVIDERS.map((p) => (
                  <option key={p.value} value={p.value}>
                    {p.label}{p.value === sourceProvider ? ' (当前引擎·上下文重开)' : ''}
                  </option>
                ))}
              </optgroup>
              {apiConnections.length > 0 && (
                <optgroup label="第三方 API">
                  {apiConnections.map((conn) => (
                    <option key={conn.connectionId} value={conn.connectionId}>
                      API · {conn.name} ({conn.agent}){conn.authorized ? '' : ' · 未填 Key'}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
          </label>

          <label className="space-y-1">
            <span className="font-medium text-foreground">目标模型（可选）</span>
            {selectedApiConn ? (
              <input
                type="text"
                value={targetModel}
                onChange={(e) => setTargetModel(e.target.value)}
                placeholder={selectedApiConn.defaultModel || '输入第三方模型 ID'}
                className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs"
              />
            ) : targetCap && targetCap.models.length > 0 ? (
              <select
                value={targetModel}
                onChange={(e) => setTargetModel(e.target.value)}
                className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs"
              >
                <option value="">默认模型</option>
                {targetCap.models.map((m) => (
                  <option key={m.value} value={m.value}>{m.label}</option>
                ))}
              </select>
            ) : (
              <input
                type="text"
                value={targetModel}
                onChange={(e) => setTargetModel(e.target.value)}
                placeholder="默认模型"
                className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs"
              />
            )}
          </label>
        </div>

        <div className="space-y-1 text-xs">
          <span className="font-medium text-foreground">交接 Token 预算</span>
          <div className="flex flex-wrap gap-1.5">
            {BUDGETS.map((budget) => (
              <button
                key={budget}
                type="button"
                onClick={() => setTokenBudget(budget)}
                className={`rounded-md border px-2.5 py-1 text-xs ${
                  tokenBudget === budget
                    ? 'border-primary bg-primary/10 font-medium text-primary'
                    : 'border-border text-muted-foreground hover:bg-accent'
                }`}
              >
                {(budget / 1000).toFixed(0)}K tokens
              </button>
            ))}
          </div>
        </div>

        <label className="block space-y-1 text-xs">
          <span className="font-medium text-foreground">交给新引擎的下一步指令（永不被截断，可选）</span>
          <textarea
            rows={3}
            value={nextPrompt}
            onChange={(e) => setNextPrompt(e.target.value)}
            placeholder="例如：基于上面的架构方案开始写代码并补齐单测…"
            className="w-full resize-none rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs"
          />
        </label>

        {preview && (
          <div className="space-y-1 rounded-lg border border-border bg-muted/40 p-2.5 text-[11px]">
            <div className="flex items-center justify-between text-muted-foreground">
              <span>已打包 {preview.includedMessages} 条消息（省略 {preview.omittedMessages} 条）</span>
              <span className="font-mono">≈ {preview.estimatedTokens} tokens</span>
            </div>
            <pre className="max-h-36 overflow-auto whitespace-pre-wrap font-mono text-[10px] text-foreground/85">
              {preview.prompt}
            </pre>
          </div>
        )}

        <div className="flex items-center justify-end gap-2 border-t border-border pt-3">
          <button
            type="button"
            disabled={previewLoading}
            onClick={() => void handlePreview()}
            className="inline-flex items-center gap-1 rounded-lg border border-border px-3 py-1.5 text-xs hover:bg-accent disabled:opacity-50"
          >
            {previewLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Eye className="h-3.5 w-3.5" />}
            预览交接包
          </button>
          <button
            type="button"
            disabled={executing}
            onClick={() => void handleExecute()}
            className="inline-flex items-center gap-1 rounded-lg bg-primary px-3.5 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            {executing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ArrowRightLeft className="h-3.5 w-3.5" />}
            立即切换并继续
          </button>
        </div>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modal, document.body) : modal;
}
