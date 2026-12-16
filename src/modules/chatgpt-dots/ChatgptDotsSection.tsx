import { useCallback, useEffect, useState } from 'react';
import {
  Check,
  CheckCircle2,
  Copy,
  Globe,
  KeyRound,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Trash2,
  XCircle,
} from 'lucide-react';

import { api } from '@/shared/api';
import { detectWebMcpContext } from '@/modules/chatgpt-dots/registerMintcliWebMcp';
import type {
  DotsConfig,
  DotsOAuthStatusPayload,
  DotsSelfCheckPayload,
  ExternalMcpScope,
  PermissionCeiling,
} from '@/modules/chatgpt-dots/types';

const SCOPE_LABELS: Record<ExternalMcpScope, string> = {
  'mintcli:read': '只读查询 (read)',
  'mintcli:write': '启动/发送/中止 (write)',
  'mintcli:approve': '远程工具审批 (approve)',
};

const PERMISSION_OPTIONS: Array<{ value: PermissionCeiling; label: string }> = [
  { value: 'plan', label: 'plan（仅规划，不执行写操作）' },
  { value: 'default', label: 'default（写操作需审批，推荐）' },
  { value: 'acceptEdits', label: 'acceptEdits（自动允许编辑）' },
  { value: 'dontAsk', label: 'dontAsk（跳过交互确认）' },
  { value: 'bypassPermissions', label: 'bypassPermissions（完全自动执行）' },
];

/**
 * Settings card for managing ChatGPT Dots Custom MCP Server (OAuth 2.1 + Streamable HTTP),
 * local ChatGPT account binding, endpoint self-check, active tokens, and WebMCP readiness.
 */
export default function ChatgptDotsSection() {
  const [status, setStatus] = useState<DotsOAuthStatusPayload | null>(null);
  const [selfCheck, setSelfCheck] = useState<DotsSelfCheckPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [checking, setChecking] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [copiedVpsUrl, setCopiedVpsUrl] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const webMcp = detectWebMcpContext();

  const loadStatus = useCallback(async () => {
    try {
      const res = await api.externalMcp.oauth.status();
      if (res.ok) {
        const json = (await res.json()) as { data?: DotsOAuthStatusPayload };
        if (json.data) {
          setStatus(json.data);
        }
      }
    } catch {
      // ignore in offline/test renders
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    void api.externalMcp.oauth
      .status()
      .then(async (res) => {
        if (!active || !res.ok) return;
        const json = (await res.json()) as { data?: DotsOAuthStatusPayload };
        if (active && json.data) {
          setStatus(json.data);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const updateConfig = async (patch: Partial<DotsConfig>) => {
    setSaving(true);
    setNotice(null);
    try {
      const res = await api.externalMcp.oauth.updateConfig(patch);
      if (res.ok) {
        await loadStatus();
        setNotice('ChatGPT Dots 入口配置已保存');
      }
    } finally {
      setSaving(false);
    }
  };

  const handleToggleScope = (scope: ExternalMcpScope) => {
    if (!status) return;
    const current = status.config.allowedScopes;
    const next = current.includes(scope)
      ? current.filter((item) => item !== scope)
      : [...current, scope];
    if (next.length === 0) return;
    void updateConfig({ allowedScopes: next });
  };

  const handleRunSelfCheck = async () => {
    setChecking(true);
    setNotice(null);
    try {
      const res = await api.externalMcp.oauth.selfCheck();
      if (res.ok) {
        const json = (await res.json()) as { data?: DotsSelfCheckPayload };
        if (json.data) {
          setSelfCheck(json.data);
        }
      }
    } finally {
      setChecking(false);
    }
  };

  const handleRevokeToken = async (tokenId: string) => {
    const res = await api.externalMcp.oauth.revokeToken(tokenId);
    if (res.ok) {
      setNotice('已吊销该 ChatGPT Dots 连接令牌');
      await loadStatus();
    }
  };

  const handleRevokeAll = async () => {
    const res = await api.externalMcp.oauth.revokeAllTokens();
    if (res.ok) {
      setNotice('已吊销全部 ChatGPT Dots 连接令牌');
      await loadStatus();
    }
  };

  const mcpUrl = status?.endpoints.mcpUrl
    || (typeof window !== 'undefined' ? `${window.location.origin}/mcp` : 'https://your-mintcli-host.example/mcp');
  const vpsMcpUrl = status?.endpoints.vpsMcpUrl || `${mcpUrl}/vps`;
  const vpsControlPort = status?.endpoints.vpsControlPort ?? 3129;
  const activeTokens = (status?.tokens || []).filter((token) => token.active);
  const localChatgptAccounts = status?.localChatgpt.accounts || [];
  const selectedAccount = localChatgptAccounts.find(
    (item) => item.id === (status?.config.preferredChatgptAccountId || status?.localChatgpt.activeAccountId),
  ) || localChatgptAccounts[0] || null;

  return (
    <section className="space-y-3 rounded-xl border border-emerald-500/30 bg-card/60 p-4 text-xs">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <Sparkles className="h-4 w-4 text-emerald-500" />
            ChatGPT Dots 入口（Custom MCP Server · OAuth 2.1 + WebMCP）
          </h3>
          <p className="mt-1 text-xs text-muted-foreground">
            通过 RFC 9728 / OAuth 2.1 (PKCE S256 / CIMD / DCR) + Streamable HTTP 将本实例接入 ChatGPT Dots，随时从云端远程控制项目、派发任务、查进度、中止或审批工具执行。
          </p>
        </div>

        <label className="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs font-medium">
          <input
            type="checkbox"
            checked={status?.config.enabled ?? true}
            disabled={loading || saving}
            onChange={(e) => void updateConfig({ enabled: e.target.checked })}
            className="h-3.5 w-3.5 accent-emerald-500"
          />
          <span>{status?.config.enabled === false ? '已暂停' : '已启用'}</span>
        </label>
      </div>

      {/* Public MCP Endpoint */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-background px-2.5 py-2 font-mono text-[11px]">
          <div className="min-w-0 flex-1">
            <div className="text-[10px] font-sans text-muted-foreground">主 MCP 入口（工作区 + 全集群 VPS 控制 · 32 工具）</div>
            <div className="truncate">{mcpUrl}</div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                void navigator.clipboard?.writeText(mcpUrl);
                setCopiedUrl(true);
                window.setTimeout(() => setCopiedUrl(false), 1800);
              }}
              className="inline-flex items-center gap-1 rounded border border-border px-2 py-0.5 text-[10px] hover:bg-accent"
            >
              {copiedUrl ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
              {copiedUrl ? '已复制' : '复制 MCP URL'}
            </button>
            <button
              type="button"
              onClick={() => void handleRunSelfCheck()}
              disabled={checking}
              className="inline-flex items-center gap-1 rounded bg-emerald-600 px-2 py-0.5 text-[10px] font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
            >
              <RefreshCw className={`h-3 w-3 ${checking ? 'animate-spin' : ''}`} />
              {checking ? '检测中...' : '端点自检'}
            </button>
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 rounded-lg border border-emerald-500/35 bg-emerald-500/5 px-2.5 py-2 font-mono text-[11px]">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5 font-sans text-[10px] text-emerald-700 dark:text-emerald-300">
              <span className="font-medium">VPS 直控专用端口（本机主控 + 全部远端 VPS · 15 个直控/批量/文件/日志工具）</span>
              {vpsControlPort > 0 && (
                <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[9px]">
                  本地端口 :{vpsControlPort}
                </span>
              )}
            </div>
            <div className="truncate">{vpsMcpUrl}</div>
          </div>
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard?.writeText(vpsMcpUrl);
              setCopiedVpsUrl(true);
              window.setTimeout(() => setCopiedVpsUrl(false), 1800);
            }}
            className="inline-flex shrink-0 items-center gap-1 rounded border border-emerald-500/40 px-2 py-0.5 text-[10px] hover:bg-emerald-500/10"
          >
            {copiedVpsUrl ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
            {copiedVpsUrl ? '已复制' : '复制 VPS 端口'}
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
          <span className="inline-flex items-center gap-1 rounded bg-muted px-2 py-0.5">
            <Globe className="h-3 w-3" />
            WebMCP 页面工具：{webMcp.supported ? `已自动注册 (${webMcp.source})` : '当前浏览器未暴露 modelContext'}
          </span>
          {selectedAccount && (
            <span className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-2 py-0.5 text-emerald-700 dark:text-emerald-300">
              本机 GPT 账号：{selectedAccount.name}
              {selectedAccount.email ? ` (${selectedAccount.email})` : ''}
              {selectedAccount.subscriptionTier ? ` · ${selectedAccount.subscriptionTier}` : ''}
            </span>
          )}
        </div>
      </div>

      {/* Local ChatGPT Account selector when multiple exist */}
      {localChatgptAccounts.length > 1 && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-background/60 px-2.5 py-2">
          <span className="text-[11px] font-medium text-foreground">绑定本机 GPT 账号：</span>
          <select
            value={selectedAccount?.id || ''}
            disabled={saving}
            onChange={(e) => void updateConfig({ preferredChatgptAccountId: e.target.value || null })}
            className="rounded border border-border bg-background px-2 py-1 text-[11px]"
          >
            {localChatgptAccounts.map((acc) => (
              <option key={acc.id} value={acc.id}>
                {acc.name}{acc.email ? ` (${acc.email})` : ''}{acc.subscriptionTier ? ` · ${acc.subscriptionTier}` : ''}
              </option>
            ))}
          </select>
        </div>
      )}

      {/* Scopes & Permission Ceiling */}
      {status && (
        <div className="grid gap-3 rounded-lg border border-border bg-background/60 p-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <div className="font-medium text-foreground">允许授予的权限范围 (OAuth Scopes)</div>
            <div className="space-y-1">
              {status.availableScopes.map((scope) => (
                <label key={scope} className="flex cursor-pointer items-center gap-2 text-[11px]">
                  <input
                    type="checkbox"
                    checked={status.config.allowedScopes.includes(scope)}
                    disabled={saving}
                    onChange={() => handleToggleScope(scope)}
                    className="h-3.5 w-3.5 accent-primary"
                  />
                  <span>{SCOPE_LABELS[scope]}</span>
                </label>
              ))}
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="font-medium text-foreground">远程执行权限上限</div>
            <select
              aria-label="ChatGPT Dots 远程执行权限上限"
              value={status.config.maxPermissionMode}
              disabled={saving}
              onChange={(e) => void updateConfig({ maxPermissionMode: e.target.value as PermissionCeiling })}
              className="w-full rounded-lg border border-border bg-background px-2 py-1.5 text-[11px]"
            >
              {PERMISSION_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>{opt.label}</option>
              ))}
            </select>
            <p className="text-[10px] text-muted-foreground">
              通过 ChatGPT Dots OAuth 派发的任务不会超过该权限级别；修改后对已签发令牌立即生效。
            </p>
          </div>
        </div>
      )}

      {/* Self-Check Results */}
      {selfCheck && (
        <div className="space-y-1.5 rounded-lg border border-border bg-background/80 p-2.5">
          <div className="flex items-center justify-between font-medium">
            <span className="flex items-center gap-1.5">
              {selfCheck.ok ? (
                <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500" />
              ) : (
                <ShieldAlert className="h-3.5 w-3.5 text-amber-500" />
              )}
              端点自检结果（{selfCheck.ok ? '全部就绪' : '存在待检查项'}）
            </span>
          </div>
          <div className="space-y-1">
            {selfCheck.checks.map((item) => (
              <div key={item.id} className="flex items-start gap-2 text-[11px]">
                {item.ok ? (
                  <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-500" />
                ) : (
                  <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-destructive" />
                )}
                <div className="min-w-0 flex-1">
                  <span className="font-medium text-foreground">{item.label}</span>
                  <span className="ml-1.5 break-all font-mono text-[10px] text-muted-foreground">{item.detail}</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Quick Connect Instructions */}
      <div className="rounded-lg bg-muted/60 p-2.5 text-[11px] text-muted-foreground">
        <div className="font-medium text-foreground">在 ChatGPT Dots 中添加步骤（一次性）：</div>
        <ol className="mt-1 list-decimal space-y-0.5 pl-4">
          <li>打开 <code>https://chatgpt.com/plugins</code>，点击 <strong>+ → Add custom MCP server</strong>。</li>
          <li>Server URL 填入 <code>{mcpUrl}</code>，鉴权选择 <strong>OAuth</strong>，勾选确认并点击 <strong>Create as a plugin</strong>。</li>
          <li>在弹出的 mintcli 授权页确认权限并点 <strong>允许授权</strong>，启用该 Plugin 后你的 Dot 即可直接调用 32 个 mintcli 控制与全集群 VPS 运维工具；如仅需专注控管本机及全部远端 VPS，也可直接接入专用端点 <code>{vpsMcpUrl}</code>。</li>
        </ol>
      </div>

      {/* Authorized Connections / Active OAuth Tokens */}
      <div className="space-y-1.5 border-t border-border pt-2">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 font-medium text-foreground">
            <KeyRound className="h-3.5 w-3.5 text-emerald-500" />
            已授权的 ChatGPT Dots 连接 ({activeTokens.length})
          </div>
          {activeTokens.length > 0 && (
            <button
              type="button"
              onClick={() => void handleRevokeAll()}
              className="rounded border border-destructive/40 px-2 py-0.5 text-[10px] text-destructive hover:bg-destructive/10"
            >
              全部吊销
            </button>
          )}
        </div>

        {activeTokens.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border px-2.5 py-2 text-[11px] text-muted-foreground">
            尚无已授权的 OAuth 2.1 连接。在 ChatGPT Plugins 中添加上方 MCP URL 并完成授权后会显示在此处。
          </div>
        ) : (
          <div className="space-y-1.5">
            {activeTokens.map((token) => (
              <div
                key={token.id}
                className="flex items-center justify-between gap-2 rounded-lg border border-border bg-background/80 px-2.5 py-2"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium text-foreground">{token.clientName}</span>
                    <code className="rounded bg-muted px-1 text-[10px]">{token.scopes.join(', ')}</code>
                  </div>
                  <div className="mt-0.5 text-[10px] text-muted-foreground">
                    创建于 {new Date(token.createdAt).toLocaleString()}
                    {token.lastUsedAt ? ` · 最近调用 ${new Date(token.lastUsedAt).toLocaleString()}` : ' · 尚未调用'}
                  </div>
                </div>
                <button
                  type="button"
                  title="吊销此连接"
                  onClick={() => void handleRevokeToken(token.id)}
                  className="inline-flex shrink-0 items-center gap-1 rounded border border-destructive/40 px-2 py-1 text-[10px] text-destructive hover:bg-destructive/10"
                >
                  <Trash2 className="h-3 w-3" />
                  吊销
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {notice && (
        <div className="rounded-lg bg-emerald-500/10 px-2.5 py-1.5 text-[11px] text-emerald-700 dark:text-emerald-300">
          {notice}
        </div>
      )}
    </section>
  );
}
