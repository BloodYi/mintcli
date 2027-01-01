import { useCallback, useEffect, useState } from 'react';
import { Bot, Check, Copy, Plus, Terminal, Trash2, Webhook } from 'lucide-react';

import { api } from '@/shared/api';
import { ChatgptDotsSection } from '@/modules/chatgpt-dots';

type AcpAgentItem = {
  id: string;
  name: string;
  command: string;
  args: string[];
  description?: string;
  builtin?: boolean;
  enabled: boolean;
  installed?: boolean;
};

type WebhookItem = {
  id: string;
  url: string;
  events: string[];
  createdAt: string;
};

/**
 * Settings section for Universal ACP v1/v2 Agent Client Protocol adapters,
 * External MCP Server (`/mcp`), `mintcli thread` CLI, and Event Webhooks.
 */
export default function AcpAndExternalMcpSection() {
  const [agents, setAgents] = useState<AcpAgentItem[]>([]);
  const [webhooks, setWebhooks] = useState<WebhookItem[]>([]);
  const [newName, setNewName] = useState('');
  const [newCommand, setNewCommand] = useState('');
  const [newArgs, setNewArgs] = useState('');
  const [webhookUrl, setWebhookUrl] = useState('');
  const [copiedMcp, setCopiedMcp] = useState(false);

  const load = useCallback(async () => {
    try {
      const [acpRes, hookRes] = await Promise.all([
        api.acp.listAgents(true).catch(() => null),
        api.externalMcp.listWebhooks().catch(() => null),
      ]);
      if (acpRes?.ok) {
        const json = (await acpRes.json()) as { data?: { agents?: AcpAgentItem[] } };
        setAgents(Array.isArray(json.data?.agents) ? json.data.agents : []);
      }
      if (hookRes?.ok) {
        const json = (await hookRes.json()) as { data?: { webhooks?: WebhookItem[] } };
        setWebhooks(Array.isArray(json.data?.webhooks) ? json.data.webhooks : []);
      }
    } catch {
      // ignore in tests
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const mcpEndpoint = typeof window !== 'undefined' ? `${window.location.origin}/mcp` : 'http://127.0.0.1:3122/mcp';

  const handleAddAgent = async () => {
    if (!newName.trim() || !newCommand.trim()) return;
    const args = newArgs.trim() ? newArgs.trim().split(/\s+/) : [];
    const res = await api.acp.upsertAgent({ name: newName.trim(), command: newCommand.trim(), args });
    if (res.ok) {
      setNewName('');
      setNewCommand('');
      setNewArgs('');
      await load();
    }
  };

  const handleAddWebhook = async () => {
    if (!webhookUrl.trim()) return;
    const res = await api.externalMcp.registerWebhook({
      url: webhookUrl.trim(),
      events: ['turn_completed', 'permission_requested'],
    });
    if (res.ok) {
      setWebhookUrl('');
      await load();
    }
  };

  return (
    <div className="space-y-4">
      {/* ChatGPT Dots Custom MCP Server (OAuth 2.1 + WebMCP) */}
      <ChatgptDotsSection />

      {/* Universal ACP Adapter Registry */}
      <section className="space-y-3 rounded-xl border border-border bg-card/50 p-4 text-xs">
        <div>
          <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <Bot className="h-4 w-4 text-indigo-500" />
            通用 ACP 协议适配器（Agent Client Protocol v1/v2）
          </h3>
          <p className="mt-1 text-xs text-muted-foreground">
            注册本地 ACP 兼容代理（Kiro CLI、Gemini CLI、Pi、Devin 或任意自定义 ACP 命令），支持统一权限桥接与通过 <code>delegate_acp</code> 工具委派执行。
          </p>
        </div>

        <div className="space-y-1.5">
          {agents.map((agent) => (
            <div
              key={agent.id}
              className="flex items-center justify-between gap-2 rounded-lg border border-border bg-background/80 px-2.5 py-2"
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="font-medium text-foreground">{agent.name}</span>
                  <code className="rounded bg-muted px-1 text-[10px]">{agent.id}</code>
                  <span
                    className={`rounded px-1.5 py-0.5 text-[10px] ${
                      agent.installed
                        ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                        : 'bg-muted text-muted-foreground'
                    }`}
                  >
                    {agent.installed ? '已检测' : '未安装'}
                  </span>
                </div>
                <div className="truncate font-mono text-[10px] text-muted-foreground">
                  {agent.command} {agent.args.join(' ')}
                </div>
              </div>
              {!agent.builtin && (
                <button
                  type="button"
                  onClick={() => void api.acp.removeAgent(agent.id).then(() => load())}
                  className="rounded p-1 text-destructive hover:bg-destructive/10"
                  title="删除自定义 ACP 代理"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          ))}
        </div>

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          <input
            type="text"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            placeholder="自定义代理名称"
            className="rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs"
          />
          <input
            type="text"
            value={newCommand}
            onChange={(e) => setNewCommand(e.target.value)}
            placeholder="可执行命令 (如 my-acp-cli)"
            className="rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs"
          />
          <div className="flex gap-1.5">
            <input
              type="text"
              value={newArgs}
              onChange={(e) => setNewArgs(e.target.value)}
              placeholder="参数 (如 --acp)"
              className="min-w-0 flex-1 rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs"
            />
            <button
              type="button"
              onClick={() => void handleAddAgent()}
              disabled={!newName.trim() || !newCommand.trim()}
              className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-primary px-2.5 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
            >
              <Plus className="h-3.5 w-3.5" />
              添加
            </button>
          </div>
        </div>
      </section>

      {/* External MCP Server + Host CLI + Webhooks */}
      <section className="space-y-3 rounded-xl border border-border bg-card/50 p-4 text-xs">
        <div>
          <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <Terminal className="h-4 w-4 text-emerald-500" />
            反向 MCP Server（/mcp）、宿主 CLI 与事件 Webhook
          </h3>
          <p className="mt-1 text-xs text-muted-foreground">
            允许外部终端中的 Claude Code、Codex、机器人或脚本通过 API Key 连接本实例，列项目、启动/发送会话并等待完成结果。
          </p>
        </div>

        <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-background px-2.5 py-2 font-mono text-[11px]">
          <span className="truncate">POST {mcpEndpoint}</span>
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard?.writeText(mcpEndpoint);
              setCopiedMcp(true);
              window.setTimeout(() => setCopiedMcp(false), 1800);
            }}
            className="inline-flex shrink-0 items-center gap-1 rounded border border-border px-2 py-0.5 text-[10px] hover:bg-accent"
          >
            {copiedMcp ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
            {copiedMcp ? '已复制' : '复制端点'}
          </button>
        </div>

        <pre className="overflow-x-auto rounded-lg bg-muted/60 p-2.5 font-mono text-[10px] text-muted-foreground">
{`mintcli thread configure --url ${mcpEndpoint.replace(/\/mcp$/, '')} --api-key <API_KEY>
mintcli thread start . "运行测试并修复失败用例" --provider claude --wait
mintcli thread send <sessionId> "继续优化性能" --wait`}
        </pre>

        <div className="space-y-1.5 border-t border-border pt-2">
          <div className="flex items-center gap-1.5 font-medium text-foreground">
            <Webhook className="h-3.5 w-3.5 text-primary" />
            事件 Webhook 订阅 ({webhooks.length})
          </div>
          <div className="flex gap-2">
            <input
              type="url"
              value={webhookUrl}
              onChange={(e) => setWebhookUrl(e.target.value)}
              placeholder="https://example.com/mintcli-webhook"
              aria-label="Webhook URL"
              className="min-w-0 flex-1 rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs"
            />
            <button
              type="button"
              onClick={() => void handleAddWebhook()}
              disabled={!webhookUrl.trim()}
              className="rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
            >
              订阅
            </button>
          </div>
          {webhooks.map((hook) => (
            <div
              key={hook.id}
              className="flex items-center justify-between gap-2 rounded-lg border border-border bg-background/80 px-2.5 py-1.5"
            >
              <div className="min-w-0 flex-1">
                <div className="truncate font-mono text-[11px]">{hook.url}</div>
                <div className="text-[10px] text-muted-foreground">{hook.events.join(', ')}</div>
              </div>
              <button
                type="button"
                onClick={() => void api.externalMcp.deleteWebhook(hook.id).then(() => load())}
                className="rounded p-1 text-destructive hover:bg-destructive/10"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
