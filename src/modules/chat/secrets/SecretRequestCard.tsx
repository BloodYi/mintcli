import { useCallback, useEffect, useState } from 'react';
import { Eye, EyeOff, KeyRound, Lock, ShieldCheck, X } from 'lucide-react';

import { api } from '@/shared/api';
import { useWebSocket } from '@/shared/context/WebSocketContext';

type PendingSecretRequest = {
  requestId: string;
  sessionId: string;
  label: string;
  description: string | null;
  deliveryMode: 'direct' | 'file';
  envVarName: string | null;
  expiresAt: string;
};

/**
 * Private out-of-band credential input card rendered above ChatComposer when
 * the Agent calls `request_secret`. Entered values are NEVER saved in chat history.
 */
export default function SecretRequestCard({ sessionId }: { sessionId: string | null }) {
  const { subscribe } = useWebSocket();
  const [requests, setRequests] = useState<PendingSecretRequest[]>([]);
  const [values, setValues] = useState<Record<string, string>>({});
  const [revealed, setRevealed] = useState<Record<string, boolean>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadPending = useCallback(async () => {
    if (!sessionId) {
      setRequests([]);
      return;
    }
    try {
      const res = await api.secrets.listPending(sessionId);
      if (res.ok) {
        const json = (await res.json()) as { data?: { requests?: PendingSecretRequest[] } };
        setRequests(Array.isArray(json.data?.requests) ? json.data.requests : []);
      }
    } catch {
      // ignore in tests
    }
  }, [sessionId]);

  useEffect(() => {
    void loadPending();
  }, [loadPending]);

  useEffect(() => {
    if (!sessionId) return undefined;
    return subscribe((raw: unknown) => {
      if (!raw || typeof raw !== 'object') return;
      const frame = raw as {
        kind?: string;
        sessionId?: string;
        request?: PendingSecretRequest;
        requestId?: string;
      };
      if (frame.kind === 'secret_request_created' && frame.sessionId === sessionId && frame.request) {
        setRequests((prev) =>
          prev.some((r) => r.requestId === frame.request!.requestId) ? prev : [...prev, frame.request!],
        );
      } else if (frame.kind === 'secret_request_resolved' && frame.requestId) {
        setRequests((prev) => prev.filter((r) => r.requestId !== frame.requestId));
      }
    });
  }, [sessionId, subscribe]);

  if (requests.length === 0) return null;

  const handleSubmit = async (req: PendingSecretRequest) => {
    const val = values[req.requestId] || '';
    if (!val) return;
    setBusyId(req.requestId);
    setError(null);
    try {
      const res = await api.secrets.submit(req.requestId, val);
      if (!res.ok) {
        throw new Error(`提交凭据失败 (HTTP ${res.status})`);
      }
      setValues((prev) => {
        const next = { ...prev };
        delete next[req.requestId];
        return next;
      });
      setRequests((prev) => prev.filter((r) => r.requestId !== req.requestId));
    } catch (err) {
      setError(err instanceof Error ? err.message : '提交凭据失败');
    } finally {
      setBusyId(null);
    }
  };

  const handleCancel = async (requestId: string) => {
    setBusyId(requestId);
    try {
      await api.secrets.cancel(requestId);
      setRequests((prev) => prev.filter((r) => r.requestId !== requestId));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="mx-auto mb-2.5 max-w-[var(--mint-chat-max-width,54.25rem)] space-y-2">
      {requests.map((req) => (
        <div
          key={req.requestId}
          className="space-y-2 rounded-xl border border-emerald-500/40 bg-emerald-500/[0.06] p-3 text-xs shadow-sm"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-start gap-2">
              <KeyRound className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
              <div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-semibold text-foreground">私密凭据请求：{req.label}</span>
                  {req.envVarName && (
                    <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px]">{req.envVarName}</code>
                  )}
                  <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] text-emerald-700 dark:text-emerald-300">
                    {req.deliveryMode === 'file' ? '0600 临时文件 (24h 自动销毁)' : '内存直传工具'}
                  </span>
                </div>
                {req.description && (
                  <p className="mt-0.5 text-[11px] text-muted-foreground">{req.description}</p>
                )}
                <p className="mt-0.5 flex items-center gap-1 text-[10px] text-emerald-700/80 dark:text-emerald-300/80">
                  <ShieldCheck className="h-3 w-3" />
                  该值不会写入聊天记录、数据库或前端日志。
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => void handleCancel(req.requestId)}
              aria-label="取消凭据输入"
              className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          {error && <div className="text-[11px] text-destructive">{error}</div>}

          <form
            className="flex items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void handleSubmit(req);
            }}
          >
            <div className="relative flex-1">
              <Lock className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <input
                type={revealed[req.requestId] ? 'text' : 'password'}
                autoComplete="off"
                value={values[req.requestId] || ''}
                onChange={(e) => setValues((prev) => ({ ...prev, [req.requestId]: e.target.value }))}
                placeholder={`输入 ${req.label}…`}
                className="w-full rounded-lg border border-border bg-background py-1.5 pl-8 pr-8 text-xs text-foreground"
              />
              <button
                type="button"
                onClick={() => setRevealed((prev) => ({ ...prev, [req.requestId]: !prev[req.requestId] }))}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              >
                {revealed[req.requestId] ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
              </button>
            </div>
            <button
              type="button"
              onClick={() => void handleCancel(req.requestId)}
              disabled={busyId === req.requestId}
              className="rounded-lg border border-border bg-background px-3 py-1.5 text-xs hover:bg-accent"
            >
              拒绝
            </button>
            <button
              type="submit"
              disabled={!values[req.requestId] || busyId === req.requestId}
              className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
            >
              安全提交
            </button>
          </form>
        </div>
      ))}
    </div>
  );
}
