import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Code2, Copy, Expand, Sparkles, X } from 'lucide-react';

type HtmlRenderFrameProps = {
  toolInput?: unknown;
  toolResult?: { content?: unknown; isError?: boolean } | null;
};

export function isHtmlRenderToolName(toolName?: string | null): boolean {
  if (!toolName) return false;
  const normalized = toolName.trim().toLowerCase();
  return (
    normalized === 'html_render'
    || normalized.endsWith('__html_render')
    || normalized.endsWith(':html_render')
    || normalized.endsWith('/html_render')
  );
}

function parseArtifact(toolInput: unknown, toolResult?: { content?: unknown } | null) {
  const inputObj = toolInput && typeof toolInput === 'object' ? (toolInput as Record<string, unknown>) : {};
  let parsed: Record<string, unknown> = {};
  if (typeof toolResult?.content === 'string') {
    try {
      const json = JSON.parse(toolResult.content) as Record<string, unknown>;
      parsed = json;
    } catch {
      parsed = {};
    }
  }
  const html =
    typeof parsed.sanitizedHtml === 'string'
      ? parsed.sanitizedHtml
      : typeof inputObj.html === 'string'
        ? inputObj.html
        : '';
  const title =
    typeof parsed.title === 'string'
      ? parsed.title
      : typeof inputObj.title === 'string'
        ? inputObj.title
        : 'Visual Reply';
  const height =
    typeof parsed.height === 'number'
      ? parsed.height
      : typeof inputObj.height === 'number'
        ? inputObj.height
        : 380;
  return { html, title, height };
}

/**
 * Sandboxed, theme-aware iframe renderer for `html_render` visual replies.
 */
export default function HtmlRenderFrame({ toolInput, toolResult }: HtmlRenderFrameProps) {
  const artifact = useMemo(() => parseArtifact(toolInput, toolResult), [toolInput, toolResult]);
  const [frameHeight, setFrameHeight] = useState(artifact.height);
  const [fullscreen, setFullscreen] = useState(false);
  const [copied, setCopied] = useState(false);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);

  const syncTheme = () => {
    const isDark = document.documentElement.classList.contains('dark');
    iframeRef.current?.contentWindow?.postMessage(
      { type: 'mintcli:theme', theme: isDark ? 'dark' : 'light' },
      '*',
    );
  };

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== iframeRef.current?.contentWindow) return;
      if (event.data?.type === 'mintcli:html-render-height' && typeof event.data.height === 'number') {
        setFrameHeight(Math.min(1200, Math.max(140, Math.round(event.data.height))));
      }
    };
    window.addEventListener('message', onMessage);
    const observer = new MutationObserver(syncTheme);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    return () => {
      window.removeEventListener('message', onMessage);
      observer.disconnect();
    };
  }, []);

  if (!artifact.html) return null;

  const handleCopy = () => {
    void navigator.clipboard?.writeText(artifact.html).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    });
  };

  return (
    <div className="my-2 overflow-hidden rounded-xl border border-border bg-card shadow-xs">
      <div className="flex items-center justify-between gap-2 border-b border-border/70 bg-muted/40 px-3 py-1.5 text-xs">
        <div className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
          <Sparkles className="h-3.5 w-3.5 shrink-0 text-indigo-500" />
          <span className="truncate">{artifact.title}</span>
          <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-normal text-muted-foreground">
            Sandboxed HTML
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
            title="复制 HTML"
          >
            {copied ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
            {copied ? '已复制' : '源码'}
          </button>
          <button
            type="button"
            onClick={() => setFullscreen(true)}
            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
            title="全屏查看"
          >
            <Expand className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      <iframe
        ref={iframeRef}
        title={artifact.title}
        sandbox="allow-scripts"
        srcDoc={artifact.html}
        onLoad={syncTheme}
        style={{ height: `${frameHeight}px` }}
        className="block w-full border-0 bg-background"
      />

      {fullscreen && (
        <div className="fixed inset-0 z-[75] flex flex-col bg-black/80 p-6 backdrop-blur-xs">
          <div className="flex items-center justify-between rounded-t-xl border border-b-0 border-border bg-background px-4 py-2.5 text-xs">
            <span className="flex items-center gap-1.5 font-semibold">
              <Code2 className="h-4 w-4 text-primary" />
              {artifact.title}
            </span>
            <button
              type="button"
              onClick={() => setFullscreen(false)}
              className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <iframe
            title={`${artifact.title} (Fullscreen)`}
            sandbox="allow-scripts"
            srcDoc={artifact.html}
            className="flex-1 rounded-b-xl border border-border bg-background"
          />
        </div>
      )}
    </div>
  );
}
