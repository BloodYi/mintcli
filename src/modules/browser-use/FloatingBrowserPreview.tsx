import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Hand,
  MonitorPlay,
  RefreshCw,
  RotateCw,
  Send,
  X,
} from 'lucide-react';

import { api, readApiJson } from '@/shared/api';
import { formatBrowserActionLabel, formatShortDomain } from '@/modules/browser-use/browserToolUtils';
import {
  closeFloatingBrowserPreview,
  useFloatingBrowserPreview,
} from '@/modules/browser-use/floatingPreviewStore';
import type { BrowserInteractPayload, BrowserUseSession } from '@/modules/browser-use/types';

/**
 * Picture-in-Picture draggable floating browser preview window triggered from
 * the full Browser tab so users can continue working while watching or
 * controlling an active Browser-Use page.
 */
export default function FloatingBrowserPreview() {
  const { open, sessionId } = useFloatingBrowserPreview();
  const [session, setSession] = useState<BrowserUseSession | null>(null);
  const [pos, setPos] = useState({ right: 24, bottom: 80 });
  const [urlDraft, setUrlDraft] = useState('');
  const [urlEditing, setUrlEditing] = useState(false);
  const [typeDraft, setTypeDraft] = useState('');
  const dragRef = useRef<{ startX: number; startY: number; origRight: number; origBottom: number } | null>(null);

  const fetchSession = useCallback(async () => {
    if (!open || !sessionId) return;
    try {
      const res = await api.browserUse.sessions();
      const json = await readApiJson<{ data: { sessions: BrowserUseSession[] } }>(res);
      const found = json.data.sessions.find((s) => s.id === sessionId) ?? json.data.sessions[0] ?? null;
      setSession(found);
    } catch {
      // ignore polling hiccups
    }
  }, [open, sessionId]);

  const displayedUrl = urlEditing ? urlDraft : (session?.url || '');

  useEffect(() => {
    if (!open || !sessionId) return undefined;
    void fetchSession();
    const interval = window.setInterval(
      () => void fetchSession(),
      session?.controlMode === 'user' ? 900 : 2000,
    );
    return () => window.clearInterval(interval);
  }, [open, sessionId, fetchSession, session?.controlMode]);

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (!dragRef.current) return;
      setPos({
        right: Math.max(8, dragRef.current.origRight - (e.clientX - dragRef.current.startX)),
        bottom: Math.max(8, dragRef.current.origBottom - (e.clientY - dragRef.current.startY)),
      });
    };
    const onUp = () => {
      dragRef.current = null;
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, []);

  if (!open || !sessionId) return null;

  const isLive = session?.status === 'ready';
  const isUserControl = isLive && session?.controlMode === 'user';

  const sendInteract = async (payload: BrowserInteractPayload) => {
    if (!session || !isLive) return;
    const res = await api.browserUse.interact(session.id, payload);
    if (res.ok) {
      const json = (await res.json()) as { data?: { session?: BrowserUseSession } };
      if (json.data?.session) setSession(json.data.session);
    }
  };

  const handleToggleControl = async () => {
    if (!session || !isLive) return;
    const nextMode = isUserControl ? 'agent' : 'user';
    const res = await api.browserUse.setControl(session.id, nextMode);
    if (res.ok) {
      const json = (await res.json()) as { data?: { session?: BrowserUseSession } };
      if (json.data?.session) setSession(json.data.session);
    }
  };

  const handleRefresh = async () => {
    if (!session) return;
    if (isLive) {
      const res = await api.browserUse.refreshSession(session.id);
      if (res.ok) {
        const json = (await res.json()) as { data?: { session?: BrowserUseSession } };
        if (json.data?.session) {
          setSession(json.data.session);
          return;
        }
      }
    }
    await fetchSession();
  };

  const handleSurfaceClick = async (event: React.MouseEvent<HTMLImageElement>) => {
    if (!session || !isUserControl) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const normX = (event.clientX - rect.left) / rect.width;
    const normY = (event.clientY - rect.top) / rect.height;
    await sendInteract({ action: 'click', normX, normY });
  };

  const cursorStyle = session?.cursor && session.viewport
    ? {
      left: `${Math.max(0, Math.min(100, (session.cursor.x / session.viewport.width) * 100))}%`,
      top: `${Math.max(0, Math.min(100, (session.cursor.y / session.viewport.height) * 100))}%`,
    }
    : null;
  const actionMeta = formatBrowserActionLabel(session?.busyAction || session?.lastAction);

  return (
    <div
      style={{ right: pos.right, bottom: pos.bottom }}
      className="fixed z-[65] flex w-[392px] max-w-[92vw] flex-col overflow-hidden rounded-2xl border border-border bg-background/95 shadow-2xl backdrop-blur-md"
    >
      <div
        onMouseDown={(e) => {
          if ((e.target as HTMLElement).closest('button, input')) return;
          dragRef.current = {
            startX: e.clientX,
            startY: e.clientY,
            origRight: pos.right,
            origBottom: pos.bottom,
          };
        }}
        className="flex cursor-move items-center justify-between gap-2 border-b border-border bg-muted/60 px-2.5 py-1.5 text-xs"
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <MonitorPlay className="h-3.5 w-3.5 shrink-0 text-primary" />
          <span className="truncate font-medium text-foreground">
            {session?.title || formatShortDomain(session?.url) || '悬浮浏览器预览'}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {isLive && (
            <button
              type="button"
              onClick={() => void handleToggleControl()}
              className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                isUserControl
                  ? 'bg-amber-500 text-neutral-950'
                  : 'border border-border text-muted-foreground hover:bg-accent hover:text-foreground'
              }`}
              title={isUserControl ? '归还控制权给 Agent' : '人工接管点击'}
            >
              <Hand className="h-2.5 w-2.5" />
              {isUserControl ? '归还' : '接管'}
            </button>
          )}
          <button
            type="button"
            onClick={() => void handleRefresh()}
            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
            title="刷新画面"
          >
            <RefreshCw className="h-3 w-3" />
          </button>
          <button
            type="button"
            onClick={closeFloatingBrowserPreview}
            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
            title="关闭悬浮预览"
            aria-label="关闭悬浮预览"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {isLive && (
        <div className="flex items-center gap-1 border-b border-border/60 bg-muted/30 px-2 py-1">
          <button
            type="button"
            onClick={() => void sendInteract({ action: 'back' })}
            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
            title="后退"
          >
            <ArrowLeft className="h-3 w-3" />
          </button>
          <button
            type="button"
            onClick={() => void sendInteract({ action: 'forward' })}
            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
            title="前进"
          >
            <ArrowRight className="h-3 w-3" />
          </button>
          <button
            type="button"
            onClick={() => void sendInteract({ action: 'reload' })}
            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
            title="重新加载"
          >
            <RotateCw className="h-3 w-3" />
          </button>
          <form
            className="min-w-0 flex-1"
            onSubmit={(e) => {
              e.preventDefault();
              if (urlDraft.trim()) {
                setUrlEditing(false);
                void sendInteract({ action: 'navigate', url: urlDraft.trim() });
              }
            }}
          >
            <input
              type="text"
              value={displayedUrl}
              onFocus={() => {
                setUrlDraft(session?.url || '');
                setUrlEditing(true);
              }}
              onBlur={() => setUrlEditing(false)}
              onChange={(e) => setUrlDraft(e.target.value)}
              placeholder="输入 URL 跳转…"
              className="h-6 w-full rounded border border-border/70 bg-background px-2 font-mono text-[11px] text-foreground"
            />
          </form>
        </div>
      )}

      <div
        className="relative flex items-center justify-center bg-neutral-950"
        onWheel={(e) => {
          if (isUserControl) {
            e.preventDefault();
            void sendInteract({ action: 'scroll', deltaY: Math.round(e.deltaY) });
          }
        }}
      >
        {session?.screenshotDataUrl ? (
          <div className="relative inline-block">
            <img
              src={session.screenshotDataUrl}
              alt="Floating browser preview"
              draggable={false}
              onClick={(e) => void handleSurfaceClick(e)}
              className={`block max-h-[240px] w-full object-contain ${isUserControl ? 'cursor-crosshair' : ''}`}
            />
            {cursorStyle && isLive && (
              <div
                className="pointer-events-none absolute h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white bg-primary/80"
                style={cursorStyle}
              />
            )}
          </div>
        ) : (
          <div className="flex h-40 items-center justify-center text-xs text-neutral-400">
            等待页面画面…
          </div>
        )}
      </div>

      {isUserControl && (
        <form
          className="flex items-center gap-1 border-t border-amber-500/25 bg-amber-500/[0.06] px-2 py-1"
          onSubmit={(e) => {
            e.preventDefault();
            if (typeDraft) {
              const text = typeDraft;
              setTypeDraft('');
              void sendInteract({ action: 'type', text });
            }
          }}
        >
          <input
            type="text"
            value={typeDraft}
            onChange={(e) => setTypeDraft(e.target.value)}
            placeholder="输入文字发送按键…"
            className="h-6 min-w-0 flex-1 rounded border border-border bg-background px-2 text-[11px]"
          />
          <button
            type="submit"
            disabled={!typeDraft}
            className="rounded bg-amber-500 p-1 text-neutral-950 hover:bg-amber-400 disabled:opacity-40"
            title="发送"
          >
            <Send className="h-3 w-3" />
          </button>
          <button
            type="button"
            onClick={() => void sendInteract({ action: 'press', key: 'Enter' })}
            className="rounded border border-border bg-background px-1.5 py-0.5 font-mono text-[10px] hover:bg-accent"
          >
            Enter
          </button>
        </form>
      )}

      <div className="flex items-center justify-between gap-2 border-t border-border/60 bg-muted/25 px-2.5 py-1 text-[10px] text-muted-foreground">
        <span className="truncate">
          {actionMeta.label}{actionMeta.detail ? ` · ${actionMeta.detail}` : ''}
        </span>
        <span className="shrink-0">{isUserControl ? '人工接管中' : isLive ? 'Agent 控制中' : '已停止'}</span>
      </div>
    </div>
  );
}
