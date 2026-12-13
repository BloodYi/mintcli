import { useCallback, useEffect, useRef, useState } from 'react';
import { Hand, MonitorPlay, RefreshCw, X } from 'lucide-react';

import { api, readApiJson } from '@/shared/api';
import {
  closeFloatingBrowserPreview,
  useFloatingBrowserPreview,
} from '@/modules/browser-use/floatingPreviewStore';

type FloatingSession = {
  id: string;
  status: string;
  url: string | null;
  title: string | null;
  screenshotDataUrl: string | null;
  controlMode?: 'agent' | 'user';
};

/**
 * Picture-in-Picture draggable floating browser preview window so users can
 * continue chatting while watching or clicking inside the active Browser-Use page.
 */
export default function FloatingBrowserPreview() {
  const { open, sessionId } = useFloatingBrowserPreview();
  const [session, setSession] = useState<FloatingSession | null>(null);
  const [pos, setPos] = useState({ x: 24, y: 80 });
  const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);

  const fetchSession = useCallback(async () => {
    if (!open || !sessionId) return;
    try {
      const res = await api.browserUse.sessions();
      const json = await readApiJson<{ data: { sessions: FloatingSession[] } }>(res);
      const found = json.data.sessions.find((s) => s.id === sessionId) ?? json.data.sessions[0] ?? null;
      setSession(found);
    } catch {
      // ignore polling hiccups
    }
  }, [open, sessionId]);

  useEffect(() => {
    if (!open || !sessionId) return undefined;
    void fetchSession();
    const interval = window.setInterval(
      () => void fetchSession(),
      session?.controlMode === 'user' ? 900 : 2500,
    );
    return () => window.clearInterval(interval);
  }, [open, sessionId, fetchSession, session?.controlMode]);

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (!dragRef.current) return;
      setPos({
        x: Math.max(8, dragRef.current.origX + (e.clientX - dragRef.current.startX)),
        y: Math.max(8, dragRef.current.origY + (e.clientY - dragRef.current.startY)),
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

  const isUserControl = session?.controlMode === 'user';

  const handleToggleControl = async () => {
    if (!session) return;
    const nextMode = isUserControl ? 'agent' : 'user';
    const res = await api.browserUse.setControl(session.id, nextMode);
    if (res.ok) {
      const json = (await res.json()) as { data?: { session?: FloatingSession } };
      if (json.data?.session) setSession(json.data.session);
    }
  };

  const handleSurfaceClick = async (event: React.MouseEvent<HTMLImageElement>) => {
    if (!session || !isUserControl) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const normX = (event.clientX - rect.left) / rect.width;
    const normY = (event.clientY - rect.top) / rect.height;
    const res = await api.browserUse.interact(session.id, { action: 'click', normX, normY });
    if (res.ok) {
      const json = (await res.json()) as { data?: { session?: FloatingSession } };
      if (json.data?.session) setSession(json.data.session);
    }
  };

  return (
    <div
      style={{ right: pos.x, bottom: pos.y }}
      className="fixed z-[65] flex w-[380px] max-w-[92vw] flex-col overflow-hidden rounded-xl border border-border bg-background/95 shadow-2xl backdrop-blur-md"
    >
      <div
        onMouseDown={(e) => {
          dragRef.current = { startX: e.clientX, startY: e.clientY, origX: pos.x, origY: pos.y };
        }}
        className="flex cursor-move items-center justify-between gap-2 border-b border-border bg-muted/60 px-2.5 py-1.5 text-xs"
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <MonitorPlay className="h-3.5 w-3.5 shrink-0 text-primary" />
          <span className="truncate font-medium text-foreground">
            {session?.title || session?.url || '悬浮浏览器预览'}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => void handleToggleControl()}
            className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium ${
              isUserControl
                ? 'bg-amber-500/20 text-amber-600 dark:text-amber-400'
                : 'border border-border text-muted-foreground hover:bg-accent'
            }`}
            title={isUserControl ? '归还控制权给 Agent' : '人工接管点击'}
          >
            <Hand className="h-2.5 w-2.5" />
            {isUserControl ? '归还' : '接管'}
          </button>
          <button
            type="button"
            onClick={() => void fetchSession()}
            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
            title="刷新"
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

      <div className="relative bg-neutral-950">
        {session?.screenshotDataUrl ? (
          <img
            src={session.screenshotDataUrl}
            alt="Floating browser preview"
            onClick={(e) => void handleSurfaceClick(e)}
            className={`block max-h-[240px] w-full object-contain ${isUserControl ? 'cursor-crosshair' : ''}`}
          />
        ) : (
          <div className="flex h-40 items-center justify-center text-xs text-neutral-400">
            等待页面画面…
          </div>
        )}
      </div>
    </div>
  );
}
