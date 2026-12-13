import { useEffect, useRef, useState } from 'react';
import { AppWindow, ShieldAlert } from 'lucide-react';

type McpAppPayload = {
  title: string;
  html: string;
  resourceUri?: string;
};

type PendingAppAction = {
  rpcId: string | number;
  method: string;
  params: unknown;
};

/**
 * Extracts MCP Apps (`ext-apps`) HTML UI resource payloads from MCP tool results.
 */
export function extractMcpAppPayload(toolResult?: { content?: unknown; toolUseResult?: unknown } | null): McpAppPayload | null {
  const candidates = [toolResult?.toolUseResult, toolResult?.content];
  for (const raw of candidates) {
    let obj: Record<string, unknown> | null = null;
    if (raw && typeof raw === 'object') {
      obj = raw as Record<string, unknown>;
    } else if (typeof raw === 'string' && raw.trim().startsWith('{')) {
      try {
        obj = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        obj = null;
      }
    }
    if (!obj) continue;
    const meta = (obj._meta ?? obj.meta) as Record<string, unknown> | undefined;
    const ui = (meta?.ui ?? obj.mcpApp) as Record<string, unknown> | undefined;
    const html = typeof ui?.html === 'string'
      ? ui.html
      : typeof obj.uiHtml === 'string'
        ? obj.uiHtml
        : '';
    if (html.trim()) {
      return {
        title: typeof ui?.title === 'string' ? ui.title : 'MCP App',
        html,
        resourceUri: typeof ui?.resourceUri === 'string' ? ui.resourceUri : undefined,
      };
    }
  }
  return null;
}

/**
 * Sandboxed renderer for MCP Apps (`ext-apps`) UI outputs with explicit user
 * approval gating for mutating `tools/call` postMessage requests.
 */
export default function McpAppFrame({
  payload,
  onDispatchAction,
}: {
  payload: McpAppPayload;
  onDispatchAction?: (method: string, params: unknown) => Promise<unknown>;
}) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [pendingAction, setPendingAction] = useState<PendingAppAction | null>(null);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== iframeRef.current?.contentWindow) return;
      const msg = event.data as { jsonrpc?: string; id?: string | number; method?: string; params?: unknown } | null;
      if (!msg || msg.jsonrpc !== '2.0' || !msg.method) return;

      if (msg.method === 'ui/initialize' && msg.id !== undefined) {
        iframeRef.current?.contentWindow?.postMessage(
          {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: '2025-06-18',
              hostInfo: { name: 'mintcli', version: '1.0.0' },
              theme: document.documentElement.classList.contains('dark') ? 'dark' : 'light',
            },
          },
          '*',
        );
        return;
      }

      if ((msg.method === 'tools/call' || msg.method === 'ui/call-tool') && msg.id !== undefined) {
        setPendingAction({ rpcId: msg.id, method: msg.method, params: msg.params });
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  const handleDecision = async (approved: boolean) => {
    if (!pendingAction) return;
    const action = pendingAction;
    setPendingAction(null);
    if (!approved) {
      iframeRef.current?.contentWindow?.postMessage(
        { jsonrpc: '2.0', id: action.rpcId, error: { code: -32000, message: 'User rejected MCP App action.' } },
        '*',
      );
      return;
    }
    try {
      const result = onDispatchAction ? await onDispatchAction(action.method, action.params) : { ok: true };
      iframeRef.current?.contentWindow?.postMessage(
        { jsonrpc: '2.0', id: action.rpcId, result },
        '*',
      );
    } catch (error) {
      iframeRef.current?.contentWindow?.postMessage(
        {
          jsonrpc: '2.0',
          id: action.rpcId,
          error: { code: -32000, message: error instanceof Error ? error.message : 'Action failed' },
        },
        '*',
      );
    }
  };

  return (
    <div className="my-2 overflow-hidden rounded-xl border border-indigo-500/30 bg-card shadow-xs">
      <div className="flex items-center justify-between border-b border-border/70 bg-indigo-500/[0.06] px-3 py-1.5 text-xs">
        <div className="flex items-center gap-1.5 font-medium text-foreground">
          <AppWindow className="h-3.5 w-3.5 text-indigo-500" />
          <span>{payload.title}</span>
          <span className="rounded bg-indigo-500/15 px-1.5 py-0.5 text-[10px] text-indigo-700 dark:text-indigo-300">
            MCP App
          </span>
        </div>
        {payload.resourceUri && (
          <span className="font-mono text-[10px] text-muted-foreground">{payload.resourceUri}</span>
        )}
      </div>

      {pendingAction && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs">
          <div className="flex items-center gap-1.5 text-amber-700 dark:text-amber-300">
            <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
            <span>MCP App 请求执行操作：{pendingAction.method}</span>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => void handleDecision(false)}
              className="rounded border border-border bg-background px-2 py-0.5 text-[11px] hover:bg-accent"
            >
              拒绝
            </button>
            <button
              type="button"
              onClick={() => void handleDecision(true)}
              className="rounded bg-primary px-2 py-0.5 text-[11px] font-medium text-primary-foreground hover:bg-primary/90"
            >
              批准执行
            </button>
          </div>
        </div>
      )}

      <iframe
        ref={iframeRef}
        title={payload.title}
        sandbox="allow-scripts"
        srcDoc={payload.html}
        className="block h-[360px] w-full border-0 bg-background"
      />
    </div>
  );
}
