import { useEffect, useMemo, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { AlertTriangle, CheckCircle2, Lock, ShieldCheck, Sparkles, XCircle } from 'lucide-react';

import { api } from '@/shared/api';
import type { ExternalMcpScope, OAuthAuthorizePreviewPayload } from '@/modules/chatgpt-dots/types';

const SCOPE_DESCRIPTIONS: Record<ExternalMcpScope, { label: string; desc: string }> = {
  'mintcli:read': {
    label: '读取工作区与状态 (mintcli:read)',
    desc: '查看项目列表、会话列表、运行状态、消息记录、可用模型与待审批列表。',
  },
  'mintcli:write': {
    label: '派发与中止任务 (mintcli:write)',
    desc: '新建会话、向 Claude / Codex / Antigravity / Cursor / OpenCode 发送指令、中止任务及管理 Webhook。',
  },
  'mintcli:approve': {
    label: '远程审批工具执行 (mintcli:approve)',
    desc: '远程批准/拒绝 Agent 的敏感工具执行请求，或代为回答交互式提问。',
  },
};

type OAuthAuthorizePageProps = {
  onRedirect?: (url: string) => void;
};

/**
 * OAuth 2.1 consent page mounted at `/oauth/authorize` inside `ProtectedRoute`.
 * Reuses mintcli's authenticated session to issue PKCE S256 authorization codes
 * with RFC 9207 `iss` and RFC 8707 `resource` binding for ChatGPT Dots.
 */
export default function OAuthAuthorizePage({ onRedirect }: OAuthAuthorizePageProps) {
  const location = useLocation();
  const [preview, setPreview] = useState<OAuthAuthorizePreviewPayload | null>(null);
  const [selectedScopes, setSelectedScopes] = useState<ExternalMcpScope[]>([]);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState<'approve' | 'deny' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const queryParams = useMemo(() => {
    const sp = new URLSearchParams(location.search);
    return {
      response_type: sp.get('response_type') || '',
      client_id: sp.get('client_id') || '',
      redirect_uri: sp.get('redirect_uri') || '',
      state: sp.get('state') || '',
      code_challenge: sp.get('code_challenge') || '',
      code_challenge_method: sp.get('code_challenge_method') || '',
      scope: sp.get('scope') || '',
      resource: sp.get('resource') || '',
    };
  }, [location.search]);

  useEffect(() => {
    let active = true;
    void api.externalMcp.oauth
      .authorizePreview(location.search)
      .then(async (res) => {
        const json = (await res.json().catch(() => ({}))) as {
          success?: boolean;
          data?: OAuthAuthorizePreviewPayload;
          error?: { message?: string } | string;
        };
        if (!active) return;
        if (!res.ok || !json.data) {
          const message = typeof json.error === 'string'
            ? json.error
            : json.error?.message || `授权参数校验失败 (HTTP ${res.status})`;
          setError(message);
          setPreview(null);
        } else {
          setError(null);
          setPreview(json.data);
          setSelectedScopes(json.data.scopes);
        }
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : '无法加载 OAuth 授权信息');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [location.search]);

  const toggleScope = (scope: ExternalMcpScope) => {
    setSelectedScopes((prev) => {
      if (prev.includes(scope)) {
        const next = prev.filter((item) => item !== scope);
        return next.length > 0 ? next : prev;
      }
      return [...prev, scope];
    });
  };

  const handleDecision = async (decision: 'approve' | 'deny') => {
    setSubmitting(decision);
    setError(null);
    try {
      const res = await api.externalMcp.oauth.authorizeDecision({
        ...queryParams,
        decision,
        scopes: selectedScopes,
      });
      const json = (await res.json().catch(() => ({}))) as {
        data?: { redirectUrl?: string };
        error?: { message?: string } | string;
      };
      if (!res.ok || !json.data?.redirectUrl) {
        const message = typeof json.error === 'string'
          ? json.error
          : json.error?.message || `授权提交失败 (HTTP ${res.status})`;
        setError(message);
        setSubmitting(null);
        return;
      }
      if (onRedirect) {
        onRedirect(json.data.redirectUrl);
      } else {
        window.location.assign(json.data.redirectUrl);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '提交授权决定失败');
      setSubmitting(null);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-background p-4 text-foreground">
      <div className="w-full max-w-lg rounded-2xl border border-border bg-card p-6 shadow-xl">
        <div className="flex items-start gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-500">
            <Sparkles className="h-5 w-5" />
          </div>
          <div className="min-w-0 flex-1">
            <h1 className="text-base font-semibold">授权 ChatGPT Dots 控制 mintcli</h1>
            <p className="mt-1 text-xs text-muted-foreground">
              确认后将通过 OAuth 2.1 (PKCE S256) 向外部 MCP 客户端签发可随时吊销的访问令牌。
            </p>
          </div>
        </div>

        {loading && (
          <div className="mt-6 rounded-xl border border-border bg-muted/40 p-4 text-center text-xs text-muted-foreground">
            正在校验 OAuth 2.1 客户端元数据与回调地址...
          </div>
        )}

        {!loading && error && (
          <div className="mt-5 flex items-start gap-2.5 rounded-xl border border-destructive/40 bg-destructive/10 p-3.5 text-xs text-destructive">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <div className="min-w-0 flex-1">
              <div className="font-medium">无法完成 OAuth 授权请求</div>
              <div className="mt-1 break-all opacity-90">{error}</div>
            </div>
          </div>
        )}

        {!loading && preview && (
          <div className="mt-5 space-y-4">
            <div className="space-y-2 rounded-xl border border-border bg-background/80 p-3.5 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">请求方客户端</span>
                <span className="font-medium text-foreground">{preview.client.clientName}</span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">回调域名</span>
                <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px]">{preview.redirectHost}</code>
              </div>
              {preview.resource && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">目标资源 (aud)</span>
                  <code className="max-w-[260px] truncate rounded bg-muted px-1.5 py-0.5 font-mono text-[11px]">
                    {preview.resource}
                  </code>
                </div>
              )}
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">权限上限</span>
                <span className="inline-flex items-center gap-1 rounded bg-amber-500/15 px-1.5 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300">
                  <Lock className="h-3 w-3" />
                  {preview.maxPermissionMode}
                </span>
              </div>
              {preview.localChatgptAccount && (
                <div className="flex items-center justify-between gap-2 border-t border-border pt-2">
                  <span className="text-muted-foreground">本机 GPT 账号</span>
                  <span className="text-right font-medium text-emerald-700 dark:text-emerald-300">
                    {preview.localChatgptAccount.name}
                    {preview.localChatgptAccount.email ? ` (${preview.localChatgptAccount.email})` : ''}
                  </span>
                </div>
              )}
            </div>

            <div className="space-y-2">
              <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                <ShieldCheck className="h-4 w-4 text-primary" />
                选择授予此连接的权限范围
              </div>
              <div className="space-y-2">
                {preview.allowedScopes.map((scope) => {
                  const info = SCOPE_DESCRIPTIONS[scope];
                  const checked = selectedScopes.includes(scope);
                  return (
                    <label
                      key={scope}
                      className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-border bg-background/60 p-3 text-xs hover:bg-accent/40"
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleScope(scope)}
                        className="mt-0.5 h-4 w-4 accent-primary"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="font-medium text-foreground">{info.label}</div>
                        <div className="mt-0.5 text-[11px] text-muted-foreground">{info.desc}</div>
                      </div>
                    </label>
                  );
                })}
              </div>
            </div>

            <div className="flex items-center justify-end gap-2.5 pt-2">
              <button
                type="button"
                disabled={submitting !== null}
                onClick={() => void handleDecision('deny')}
                className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3.5 py-2 text-xs font-medium hover:bg-accent disabled:opacity-50"
              >
                <XCircle className="h-4 w-4" />
                {submitting === 'deny' ? '处理中...' : '拒绝'}
              </button>
              <button
                type="button"
                disabled={submitting !== null || selectedScopes.length === 0}
                onClick={() => void handleDecision('approve')}
                className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-4 py-2 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
              >
                <CheckCircle2 className="h-4 w-4" />
                {submitting === 'approve' ? '正在回跳 ChatGPT...' : '允许授权'}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
