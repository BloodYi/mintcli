import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Bot,
  ChevronDown,
  ChevronUp,
  CornerDownLeft,
  ExternalLink,
  Globe,
  Hand,
  History,
  Keyboard,
  Loader2,
  Maximize2,
  Minimize2,
  MonitorPlay,
  Play,
  Plus,
  RefreshCw,
  RotateCw,
  Send,
  Square,
  X,
} from 'lucide-react';

import { cn } from '@/shared/utils';
import {
  formatActivityClock,
  formatBrowserActionLabel,
  formatShortDomain,
} from '@/modules/browser-use/browserToolUtils';
import type { UseChatBrowserSessionResult } from '@/modules/browser-use/hooks/useChatBrowserSession';
import type { BrowserUseActivityEntry } from '@/modules/browser-use/types';

type ChatBrowserWidgetProps = {
  browser: UseChatBrowserSessionResult;
  isMobile?: boolean;
  onOpenBrowserTab?: () => void;
};

type ClickRipple = {
  id: number;
  normX: number;
  normY: number;
};

const SPECIAL_KEYS: Array<{ label: string; key: string; title: string }> = [
  { label: 'Enter', key: 'Enter', title: '发送回车键' },
  { label: 'Tab', key: 'Tab', title: '切换焦点 (Tab)' },
  { label: 'Esc', key: 'Escape', title: '发送 Escape' },
  { label: '⌫', key: 'Backspace', title: '退格删除' },
];

/**
 * Dot / Muse-style in-conversation live browser box.
 * Auto-surfaces inside the active chat pane when the conversation invokes a
 * browser so users can watch every agent action in real time and take over
 * clicking, scrolling, navigating, switching tabs, or typing without leaving
 * the conversation.
 */
export default function ChatBrowserWidget({
  browser,
  isMobile = false,
  onOpenBrowserTab,
}: ChatBrowserWidgetProps) {
  const {
    transcriptContext,
    sessions,
    activeSession,
    mode,
    setMode,
    selectSession,
    toggleControl,
    interact,
    refreshSnapshot,
    stopSession,
    startSession,
    isBusy,
    error,
    clearError,
    hasAnyBrowserPresence,
  } = browser;

  const [urlDraft, setUrlDraft] = useState('');
  const [urlEditing, setUrlEditing] = useState(false);
  const [typeDraft, setTypeDraft] = useState('');
  const [showTimeline, setShowTimeline] = useState(false);
  const [showKeyboardBar, setShowKeyboardBar] = useState(false);
  const [ripple, setRipple] = useState<ClickRipple | null>(null);
  const [dragOffset, setDragOffset] = useState({ x: 0, y: 0 });

  const dragRef = useRef<{
    startX: number;
    startY: number;
    origX: number;
    origY: number;
  } | null>(null);
  const wheelTimerRef = useRef<number | null>(null);
  const wheelDeltaRef = useRef<number>(0);

  const isLive = activeSession?.status === 'ready';
  const isUserControl = isLive && activeSession?.controlMode === 'user';
  const liveScreenshot = activeSession?.screenshotDataUrl || transcriptContext.latestScreenshotDataUrl;
  const currentUrl = activeSession?.url || transcriptContext.latestUrl || '';
  const currentTitle = activeSession?.title || transcriptContext.latestTitle || '';
  const tabs = activeSession?.tabs ?? [];

  const activityEntries: BrowserUseActivityEntry[] = useMemo(() => {
    if (activeSession?.activityLog && activeSession.activityLog.length > 0) {
      return activeSession.activityLog;
    }
    return transcriptContext.transcriptActivityLog;
  }, [activeSession?.activityLog, transcriptContext.transcriptActivityLog]);

  const latestActivity = activityEntries.length > 0 ? activityEntries[activityEntries.length - 1] : null;
  const busyRaw = activeSession?.busyAction
    || (transcriptContext.latestCall?.isRunning
      ? `${transcriptContext.latestCall.bareName}${transcriptContext.latestCall.summary ? `:${transcriptContext.latestCall.summary}` : ''}`
      : null);
  const busyMeta = busyRaw ? formatBrowserActionLabel(busyRaw) : null;
  const latestMeta = latestActivity
    ? formatBrowserActionLabel(latestActivity.action)
    : activeSession?.lastAction
      ? formatBrowserActionLabel(activeSession.lastAction)
      : null;

  const cursorStyle = activeSession?.cursor && activeSession.viewport
    ? {
      left: `${Math.max(0, Math.min(100, (activeSession.cursor.x / activeSession.viewport.width) * 100))}%`,
      top: `${Math.max(0, Math.min(100, (activeSession.cursor.y / activeSession.viewport.height) * 100))}%`,
    }
    : null;

  const displayedUrl = urlEditing ? urlDraft : currentUrl;

  useEffect(() => {
    if (mode !== 'expanded') return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setMode('compact');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mode, setMode]);

  useEffect(() => {
    const onMove = (event: MouseEvent) => {
      if (!dragRef.current) return;
      const nextX = dragRef.current.origX + (event.clientX - dragRef.current.startX);
      const nextY = dragRef.current.origY + (event.clientY - dragRef.current.startY);
      setDragOffset({
        x: Math.max(-720, Math.min(24, nextX)),
        y: Math.max(-520, Math.min(24, nextY)),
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

  useEffect(() => () => {
    if (wheelTimerRef.current !== null) {
      window.clearTimeout(wheelTimerRef.current);
    }
  }, []);

  const triggerRipple = useCallback((normX: number, normY: number) => {
    const id = Date.now();
    setRipple({ id, normX, normY });
    window.setTimeout(() => {
      setRipple((current) => (current?.id === id ? null : current));
    }, 550);
  }, []);

  const readNormPoint = (event: React.MouseEvent<HTMLElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return {
      normX: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)),
      normY: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)),
    };
  };

  const handleViewportClick = (event: React.MouseEvent<HTMLImageElement>) => {
    if (!isLive || !isUserControl) return;
    const pt = readNormPoint(event);
    if (!pt) return;
    triggerRipple(pt.normX, pt.normY);
    void interact({ action: 'click', normX: pt.normX, normY: pt.normY });
  };

  const handleViewportDoubleClick = (event: React.MouseEvent<HTMLImageElement>) => {
    if (!isLive || !isUserControl) return;
    const pt = readNormPoint(event);
    if (!pt) return;
    triggerRipple(pt.normX, pt.normY);
    void interact({ action: 'dblclick', normX: pt.normX, normY: pt.normY });
  };

  const handleViewportWheel = (event: React.WheelEvent<HTMLDivElement>) => {
    if (!isLive || !isUserControl) return;
    event.preventDefault();
    wheelDeltaRef.current += Math.round(event.deltaY);
    if (wheelTimerRef.current !== null) return;
    wheelTimerRef.current = window.setTimeout(() => {
      wheelTimerRef.current = null;
      const deltaY = Math.max(-1400, Math.min(1400, wheelDeltaRef.current));
      wheelDeltaRef.current = 0;
      if (deltaY !== 0) {
        void interact({ action: 'scroll', deltaY });
      }
    }, 120);
  };

  const handleNavigateSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = urlDraft.trim();
    if (!trimmed) return;
    setUrlEditing(false);
    if (isLive) {
      void interact({ action: 'navigate', url: trimmed });
    } else {
      void startSession(trimmed);
    }
  };

  const handleTypeSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    if (!typeDraft || !isLive) return;
    const text = typeDraft;
    setTypeDraft('');
    void interact({ action: 'type', text });
  };

  if (!hasAnyBrowserPresence) {
    return null;
  }

  // Hidden state: keep a minimal floating re-open chip ONLY while a live browser session is running.
  if (mode === 'hidden') {
    if (!isLive) {
      return null;
    }
    return (
      <button
        type="button"
        onClick={() => setMode('compact')}
        data-testid="chat-browser-reopen-chip"
        className="absolute bottom-3 right-3 z-30 inline-flex items-center gap-1.5 rounded-full border border-emerald-500/40 bg-background/95 px-2.5 py-1 text-xs font-medium text-foreground shadow-lg backdrop-blur-md transition-all hover:border-emerald-500/70 hover:bg-accent"
        title="展开对话内实时浏览器小窗"
      >
        <span className="h-2 w-2 animate-pulse rounded-full bg-emerald-500" />
        <MonitorPlay className="h-3.5 w-3.5 text-emerald-500" />
        <span>浏览器运行中</span>
      </button>
    );
  }

  // Dot / Muse collapsed live mini-pill.
  if (mode === 'pill') {
    return (
      <div
        data-testid="chat-browser-pill"
        className="absolute bottom-3 right-3 z-30 flex max-w-[min(340px,calc(100%-1.5rem))] items-center gap-2 rounded-full border border-border/80 bg-background/95 py-1 pl-2 pr-1.5 shadow-xl backdrop-blur-md"
      >
        <button
          type="button"
          onClick={() => setMode('compact')}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
          title="展开实时浏览器小窗"
        >
          <span
            className={cn(
              'h-2 w-2 shrink-0 rounded-full',
              isUserControl
                ? 'bg-amber-500'
                : isLive
                  ? 'animate-pulse bg-emerald-500'
                  : 'bg-muted-foreground/50',
            )}
          />
          {liveScreenshot ? (
            <img
              src={liveScreenshot}
              alt="Browser thumbnail"
              className="h-6 w-10 shrink-0 rounded border border-border/60 object-cover"
            />
          ) : (
            <Globe className="h-3.5 w-3.5 shrink-0 text-primary" />
          )}
          <div className="min-w-0 flex-1">
            <div className="truncate text-xs font-medium text-foreground">
              {busyMeta
                ? `${busyMeta.label}${busyMeta.detail ? ` · ${busyMeta.detail}` : ''}`
                : currentTitle || formatShortDomain(currentUrl)}
            </div>
            <div className="truncate text-[10px] text-muted-foreground">
              {isUserControl
                ? '人工接管中'
                : isLive
                  ? (latestMeta ? `${latestMeta.label} · ${formatShortDomain(currentUrl)}` : formatShortDomain(currentUrl))
                  : '浏览器快照 · 点击查看'}
            </div>
          </div>
        </button>
        <button
          type="button"
          onClick={() => setMode('compact')}
          className="rounded-full p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          title="展开浏览器小框"
          aria-label="展开浏览器小框"
        >
          <Maximize2 className="h-3 w-3" />
        </button>
        <button
          type="button"
          onClick={() => setMode('hidden')}
          className="rounded-full p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          title="隐藏"
          aria-label="隐藏浏览器胶囊"
        >
          <X className="h-3 w-3" />
        </button>
      </div>
    );
  }

  const statusBadge = isUserControl
    ? { label: '人工接管', cls: 'bg-amber-500/15 text-amber-600 dark:text-amber-400', dot: 'bg-amber-500' }
    : busyMeta
      ? { label: 'Agent 操作中', cls: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400', dot: 'animate-pulse bg-emerald-500' }
      : isLive
        ? { label: '运行中', cls: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400', dot: 'bg-emerald-500' }
        : activeSession?.status === 'stopped'
          ? { label: '已停止', cls: 'bg-muted text-muted-foreground', dot: 'bg-muted-foreground/60' }
          : { label: '快照', cls: 'bg-muted text-muted-foreground', dot: 'bg-muted-foreground/60' };

  const renderViewport = (expanded: boolean) => (
    <div
      className={cn(
        'group/viewport relative flex items-center justify-center overflow-hidden bg-neutral-950 select-none',
        expanded ? 'min-h-0 flex-1' : 'aspect-[16/10] max-h-[250px] w-full',
      )}
      onWheel={handleViewportWheel}
    >
      {liveScreenshot ? (
        <div className="relative inline-flex max-h-full max-w-full items-center justify-center">
          <img
            src={liveScreenshot}
            alt={currentTitle || currentUrl || '实时浏览器画面'}
            draggable={false}
            onClick={handleViewportClick}
            onDoubleClick={handleViewportDoubleClick}
            className={cn(
              'block object-contain',
              expanded ? 'max-h-[calc(82vh-170px)] max-w-full' : 'max-h-[248px] max-w-full',
              isUserControl ? 'cursor-crosshair' : 'cursor-default',
            )}
          />

          {/* Live agent / user cursor overlay */}
          {cursorStyle && isLive && (
            <div
              className={cn(
                'pointer-events-none absolute h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white transition-all duration-200',
                activeSession?.cursor?.actor === 'user'
                  ? 'bg-amber-500/80 shadow-[0_0_0_5px_rgba(245,158,11,0.28)]'
                  : 'bg-primary/80 shadow-[0_0_0_5px_rgba(99,102,241,0.28)]',
              )}
              style={cursorStyle}
            >
              <span className="absolute left-1/2 top-1/2 h-1.5 w-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white" />
            </div>
          )}

          {/* Optimistic user click ripple */}
          {ripple && (
            <div
              key={ripple.id}
              className="pointer-events-none absolute h-6 w-6 -translate-x-1/2 -translate-y-1/2 animate-ping rounded-full border-2 border-amber-400 bg-amber-400/30"
              style={{
                left: `${ripple.normX * 100}%`,
                top: `${ripple.normY * 100}%`,
              }}
            />
          )}
        </div>
      ) : (
        <div className="flex flex-col items-center justify-center gap-2 px-4 text-center text-neutral-400">
          {busyMeta ? (
            <Loader2 className="h-6 w-6 animate-spin text-emerald-400" />
          ) : (
            <MonitorPlay className="h-6 w-6 text-neutral-500" />
          )}
          <div className="text-xs text-neutral-300">
            {busyMeta ? `正在${busyMeta.label}…` : (activeSession?.message || '等待浏览器画面…')}
          </div>
        </div>
      )}

      {/* Live in-flight action toast */}
      {busyMeta && (
        <div className="pointer-events-none absolute bottom-2 left-2 flex max-w-[85%] items-center gap-1.5 rounded-full border border-emerald-400/30 bg-black/75 px-2.5 py-1 text-[11px] text-emerald-200 shadow backdrop-blur-sm">
          <Loader2 className="h-3 w-3 shrink-0 animate-spin text-emerald-400" />
          <span className="truncate font-medium">
            {busyMeta.label}{busyMeta.detail ? ` · ${busyMeta.detail}` : ''}
          </span>
        </div>
      )}

      {/* One-click takeover affordance on hover when watching in Agent mode */}
      {isLive && !isUserControl && (
        <button
          type="button"
          onClick={() => void toggleControl()}
          disabled={isBusy}
          className="absolute bottom-2 right-2 inline-flex items-center gap-1 rounded-full border border-white/20 bg-black/75 px-2.5 py-1 text-[11px] font-medium text-white opacity-0 shadow backdrop-blur-sm transition-opacity hover:bg-amber-500/90 hover:text-black group-hover/viewport:opacity-100"
        >
          <Hand className="h-3 w-3" />
          点击接管操作
        </button>
      )}
    </div>
  );

  const renderChromeBar = () => (
    <div className="flex items-center gap-1 border-b border-border/60 bg-muted/30 px-2 py-1">
      <button
        type="button"
        onClick={() => void interact({ action: 'back' })}
        disabled={!isLive || isBusy}
        className="rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-40"
        title="后退"
        aria-label="后退"
      >
        <ArrowLeft className="h-3 w-3" />
      </button>
      <button
        type="button"
        onClick={() => void interact({ action: 'forward' })}
        disabled={!isLive || isBusy}
        className="rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-40"
        title="前进"
        aria-label="前进"
      >
        <ArrowRight className="h-3 w-3" />
      </button>
      <button
        type="button"
        onClick={() => (isUserControl ? void interact({ action: 'reload' }) : void refreshSnapshot())}
        disabled={isBusy}
        className="rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-40"
        title={isUserControl ? '重新加载网页' : '刷新画面（不打断 Agent）'}
        aria-label={isUserControl ? '重新加载网页' : '刷新画面'}
      >
        {isUserControl ? (
          <RotateCw className={cn('h-3 w-3', isBusy && 'animate-spin')} />
        ) : (
          <RefreshCw className={cn('h-3 w-3', isBusy && 'animate-spin')} />
        )}
      </button>
      <form onSubmit={handleNavigateSubmit} className="min-w-0 flex-1">
        <input
          type="text"
          value={displayedUrl}
          onFocus={() => {
            setUrlDraft(currentUrl);
            setUrlEditing(true);
          }}
          onBlur={() => setUrlEditing(false)}
          onChange={(e) => setUrlDraft(e.target.value)}
          placeholder="输入网址按回车访问…"
          aria-label="浏览器地址栏"
          className="h-6 w-full rounded-md border border-border/70 bg-background/80 px-2 font-mono text-[11px] text-foreground placeholder:text-muted-foreground/70 focus:border-primary focus:outline-none"
        />
      </form>
      {currentUrl && /^https?:\/\//i.test(currentUrl) && (
        <a
          href={currentUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          title="在新窗口打开此链接"
        >
          <ExternalLink className="h-3 w-3" />
        </a>
      )}
    </div>
  );

  const renderTabsStrip = () => {
    if (!isLive || tabs.length === 0) return null;
    return (
      <div className="flex items-center gap-1 overflow-x-auto border-b border-border/50 bg-muted/20 px-2 py-1 text-[10px]">
        {tabs.map((tab) => (
          <div
            key={tab.index}
            className={cn(
              'group/tab flex max-w-[140px] shrink-0 items-center gap-1 rounded px-1.5 py-0.5 transition-colors',
              tab.active
                ? 'border border-border/80 bg-background font-medium text-foreground shadow-2xs'
                : 'text-muted-foreground hover:bg-accent/70 hover:text-foreground',
            )}
          >
            <button
              type="button"
              onClick={() => void interact({ action: 'select_tab', tabIndex: tab.index })}
              disabled={isBusy}
              className="min-w-0 flex-1 truncate text-left"
              title={tab.url || tab.title || `标签页 ${tab.index + 1}`}
            >
              {tab.title || formatShortDomain(tab.url) || `标签 ${tab.index + 1}`}
            </button>
            {tabs.length > 1 && (
              <button
                type="button"
                onClick={() => void interact({ action: 'close_tab', tabIndex: tab.index })}
                disabled={isBusy}
                className="rounded p-0.5 opacity-60 hover:bg-muted hover:opacity-100"
                title="关闭标签页"
              >
                <X className="h-2.5 w-2.5" />
              </button>
            )}
          </div>
        ))}
        <button
          type="button"
          onClick={() => void interact({ action: 'new_tab' })}
          disabled={isBusy}
          className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
          title="新建标签页"
          aria-label="新建标签页"
        >
          <Plus className="h-3 w-3" />
        </button>
      </div>
    );
  };

  const renderControlBar = (forceVisible = false) => {
    if (!isLive || (!isUserControl && !showKeyboardBar && !forceVisible)) {
      return null;
    }
    return (
      <div className="space-y-1.5 border-t border-amber-500/25 bg-amber-500/[0.06] px-2.5 py-1.5 text-[11px]">
        <form onSubmit={handleTypeSubmit} className="flex items-center gap-1">
          <input
            type="text"
            value={typeDraft}
            onChange={(e) => setTypeDraft(e.target.value)}
            placeholder="输入文字发送到当前焦点…"
            aria-label="输入文字到浏览器"
            className="h-6 min-w-0 flex-1 rounded border border-border bg-background px-2 text-[11px] text-foreground placeholder:text-muted-foreground focus:border-amber-500 focus:outline-none"
          />
          <button
            type="submit"
            disabled={!typeDraft || isBusy}
            className="inline-flex h-6 items-center gap-1 rounded bg-amber-500 px-2 text-[11px] font-medium text-neutral-950 transition-colors hover:bg-amber-400 disabled:opacity-40"
            title="发送文本"
          >
            <Send className="h-3 w-3" />
          </button>
        </form>
        <div className="flex flex-wrap items-center justify-between gap-1">
          <div className="flex flex-wrap items-center gap-1">
            {SPECIAL_KEYS.map((item) => (
              <button
                key={item.key}
                type="button"
                onClick={() => void interact({ action: 'press', key: item.key })}
                disabled={isBusy}
                title={item.title}
                className="inline-flex items-center gap-0.5 rounded border border-border/80 bg-background px-1.5 py-0.5 font-mono text-[10px] text-foreground hover:bg-accent disabled:opacity-40"
              >
                {item.key === 'Enter' && <CornerDownLeft className="h-2.5 w-2.5" />}
                {item.label}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => void interact({ action: 'scroll', deltaY: -420 })}
              disabled={isBusy}
              title="向上滚动"
              className="rounded border border-border/80 bg-background p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
            >
              <ArrowUp className="h-3 w-3" />
            </button>
            <button
              type="button"
              onClick={() => void interact({ action: 'scroll', deltaY: 420 })}
              disabled={isBusy}
              title="向下滚动"
              className="rounded border border-border/80 bg-background p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
            >
              <ArrowDown className="h-3 w-3" />
            </button>
          </div>
        </div>
      </div>
    );
  };

  const renderActivityTimelineList = (maxHeightClass: string) => (
    <div className={cn('divide-y divide-border/40 overflow-y-auto px-2.5 py-1 text-[11px]', maxHeightClass)}>
      {activityEntries.length === 0 ? (
        <div className="py-3 text-center text-muted-foreground">暂无操作动向</div>
      ) : (
        [...activityEntries].reverse().map((entry) => {
          const meta = formatBrowserActionLabel(entry.action);
          return (
            <div key={entry.id} className="flex items-start gap-2 py-1.5">
              <span
                className={cn(
                  'mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full',
                  entry.actor === 'user'
                    ? 'bg-amber-500/15 text-amber-600 dark:text-amber-400'
                    : 'bg-primary/15 text-primary',
                )}
                title={entry.actor === 'user' ? '用户操作' : 'Agent 操作'}
              >
                {entry.actor === 'user' ? <Hand className="h-2.5 w-2.5" /> : <Bot className="h-2.5 w-2.5" />}
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2">
                  <span className={cn('font-medium', entry.ok === false ? 'text-destructive' : 'text-foreground')}>
                    {meta.label}
                  </span>
                  <span className="shrink-0 font-mono text-[10px] text-muted-foreground/80">
                    {formatActivityClock(entry.at)}
                  </span>
                </div>
                {(entry.detail || meta.detail || entry.url) && (
                  <div className="truncate text-[10px] text-muted-foreground" title={entry.detail || meta.detail || entry.url || ''}>
                    {entry.detail || meta.detail || formatShortDomain(entry.url)}
                  </div>
                )}
              </div>
            </div>
          );
        })
      )}
    </div>
  );

  // Expanded interactive modal inside chat.
  if (mode === 'expanded') {
    return (
      <div
        data-testid="chat-browser-expanded"
        className="fixed inset-0 z-[75] flex items-center justify-center bg-black/75 p-3 backdrop-blur-sm sm:p-6"
      >
        <div className="flex h-[min(84vh,780px)] w-[min(1140px,95vw)] flex-col overflow-hidden rounded-2xl border border-border bg-background shadow-2xl">
          {/* Modal Header */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/50 px-3.5 py-2 text-xs">
            <div className="flex min-w-0 items-center gap-2">
              <span className={cn('h-2 w-2 shrink-0 rounded-full', statusBadge.dot)} />
              <MonitorPlay className="h-4 w-4 shrink-0 text-primary" />
              <span className="truncate font-semibold text-foreground">
                {currentTitle || formatShortDomain(currentUrl) || '实时浏览器'}
              </span>
              <span className={cn('shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium', statusBadge.cls)}>
                {statusBadge.label}
              </span>
              {sessions.length > 1 && (
                <select
                  value={activeSession?.id || ''}
                  onChange={(e) => selectSession(e.target.value)}
                  className="h-6 rounded border border-border bg-background px-1.5 text-[11px] text-foreground"
                  aria-label="切换浏览器会话"
                >
                  {sessions.map((s, idx) => (
                    <option key={s.id} value={s.id}>
                      会话 #{idx + 1} · {formatShortDomain(s.url)}
                    </option>
                  ))}
                </select>
              )}
            </div>

            <div className="flex items-center gap-1.5">
              {isLive ? (
                <>
                  <button
                    type="button"
                    onClick={() => void toggleControl()}
                    disabled={isBusy}
                    className={cn(
                      'inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium transition-colors',
                      isUserControl
                        ? 'bg-amber-500 text-neutral-950 hover:bg-amber-400'
                        : 'border border-border bg-background text-foreground hover:bg-accent',
                    )}
                  >
                    <Hand className="h-3.5 w-3.5" />
                    {isUserControl ? '归还给 Agent' : '接管控制'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void stopSession()}
                    disabled={isBusy}
                    className="inline-flex items-center gap-1 rounded-md border border-destructive/30 px-2 py-1 text-xs text-destructive hover:bg-destructive/10"
                    title="停止浏览器会话"
                  >
                    <Square className="h-3 w-3 fill-current" />
                    停止
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => void startSession()}
                  disabled={isBusy}
                  className="inline-flex items-center gap-1 rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground hover:bg-primary/90"
                >
                  <Play className="h-3 w-3" />
                  重新启动
                </button>
              )}
              {onOpenBrowserTab && (
                <button
                  type="button"
                  onClick={() => {
                    setMode('pill');
                    onOpenBrowserTab();
                  }}
                  className="rounded-md border border-border bg-background px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  完整面板
                </button>
              )}
              <button
                type="button"
                onClick={() => setMode('compact')}
                className="rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                title="还原为对话内小框"
                aria-label="还原为对话内小框"
              >
                <Minimize2 className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={() => setMode('pill')}
                className="rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                title="收起为胶囊"
                aria-label="收起"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>

          {error && (
            <div className="flex items-center justify-between gap-2 border-b border-destructive/30 bg-destructive/10 px-3 py-1.5 text-xs text-destructive">
              <span className="truncate">{error}</span>
              <button type="button" onClick={clearError} className="shrink-0 underline">关闭</button>
            </div>
          )}

          {/* Modal Body: Live Browser + Activity Sidebar */}
          <div className="flex min-h-0 flex-1 flex-col md:flex-row">
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
              {renderChromeBar()}
              {renderTabsStrip()}
              {renderViewport(true)}
              {renderControlBar(isUserControl)}
            </div>

            <aside className="flex h-48 w-full flex-col border-t border-border bg-muted/15 md:h-auto md:w-72 md:border-l md:border-t-0">
              <div className="flex items-center justify-between border-b border-border/60 px-3 py-2 text-xs font-semibold text-foreground">
                <span className="inline-flex items-center gap-1.5">
                  <Activity className="h-3.5 w-3.5 text-primary" />
                  浏览器动向
                </span>
                <span className="font-mono text-[10px] font-normal text-muted-foreground">
                  {activityEntries.length} 条记录
                </span>
              </div>
              {renderActivityTimelineList('min-h-0 flex-1')}
            </aside>
          </div>
        </div>
      </div>
    );
  }

  // Default Dot / Muse compact mini browser box docked inside the conversation pane.
  return (
    <div
      data-testid="chat-browser-widget"
      style={
        isMobile
          ? undefined
          : { transform: `translate3d(${dragOffset.x}px, ${dragOffset.y}px, 0)` }
      }
      className={cn(
        'absolute z-30 flex flex-col overflow-hidden rounded-2xl border bg-background/95 shadow-2xl backdrop-blur-md transition-shadow',
        isMobile
          ? 'bottom-2 left-2 right-2'
          : 'bottom-3 right-3 w-[392px] max-w-[calc(100%-1.5rem)]',
        isUserControl
          ? 'border-amber-500/50 ring-1 ring-amber-500/25'
          : busyMeta
            ? 'border-emerald-500/40 ring-1 ring-emerald-500/15'
            : 'border-border/80',
      )}
    >
      {/* Draggable Header */}
      <div
        onMouseDown={(e) => {
          if (isMobile) return;
          if ((e.target as HTMLElement).closest('button, select, input, a')) return;
          dragRef.current = {
            startX: e.clientX,
            startY: e.clientY,
            origX: dragOffset.x,
            origY: dragOffset.y,
          };
        }}
        className={cn(
          'flex items-center justify-between gap-1.5 border-b border-border/70 bg-muted/55 px-2.5 py-1.5 text-xs',
          !isMobile && 'cursor-move',
        )}
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <span className={cn('h-2 w-2 shrink-0 rounded-full', statusBadge.dot)} />
          <span className="truncate font-medium text-foreground" title={currentTitle || currentUrl}>
            {currentTitle || formatShortDomain(currentUrl) || '浏览器'}
          </span>
          <span className={cn('shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium', statusBadge.cls)}>
            {statusBadge.label}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          {isLive && (
            <button
              type="button"
              onClick={() => void toggleControl()}
              disabled={isBusy}
              className={cn(
                'inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-semibold transition-colors',
                isUserControl
                  ? 'bg-amber-500 text-neutral-950 hover:bg-amber-400'
                  : 'border border-border/80 bg-background text-foreground hover:bg-accent',
              )}
              title={isUserControl ? '归还控制权给 Agent' : '人工接管浏览器（可点击/滚动/输入）'}
            >
              <Hand className="h-2.5 w-2.5" />
              {isUserControl ? '归还' : '接管'}
            </button>
          )}
          {isLive && (
            <button
              type="button"
              onClick={() => setShowKeyboardBar((prev) => !prev)}
              className={cn(
                'rounded p-1 transition-colors',
                showKeyboardBar || isUserControl
                  ? 'text-amber-600 hover:bg-accent dark:text-amber-400'
                  : 'text-muted-foreground hover:bg-accent hover:text-foreground',
              )}
              title="键盘与滚动控制栏"
              aria-label="键盘与滚动控制栏"
            >
              <Keyboard className="h-3 w-3" />
            </button>
          )}
          <button
            type="button"
            onClick={() => setMode('expanded')}
            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
            title="放大查看与控制"
            aria-label="放大查看与控制"
          >
            <Maximize2 className="h-3 w-3" />
          </button>
          <button
            type="button"
            onClick={() => setMode('pill')}
            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
            title="收起为胶囊"
            aria-label="收起为胶囊"
          >
            <Minimize2 className="h-3 w-3" />
          </button>
          <button
            type="button"
            onClick={() => setMode('hidden')}
            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
            title="关闭小窗"
            aria-label="关闭小窗"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Session selector when multiple browser sessions exist */}
      {sessions.length > 1 && (
        <div className="flex items-center gap-1 overflow-x-auto border-b border-border/50 bg-muted/25 px-2 py-1 text-[10px]">
          {sessions.map((item, idx) => (
            <button
              key={item.id}
              type="button"
              onClick={() => selectSession(item.id)}
              className={cn(
                'inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 transition-colors',
                item.id === activeSession?.id
                  ? 'bg-primary/15 font-medium text-primary'
                  : 'text-muted-foreground hover:bg-accent hover:text-foreground',
              )}
            >
              <span
                className={cn(
                  'h-1.5 w-1.5 rounded-full',
                  item.status === 'ready' ? 'bg-emerald-500' : 'bg-muted-foreground/50',
                )}
              />
              会话 {idx + 1}
            </button>
          ))}
        </div>
      )}

      {/* Browser Address & Nav Controls */}
      {renderChromeBar()}

      {/* Browser Tabs Strip */}
      {renderTabsStrip()}

      {/* Error Toast */}
      {error && (
        <div className="flex items-center justify-between gap-2 border-b border-destructive/30 bg-destructive/10 px-2.5 py-1 text-[11px] text-destructive">
          <span className="truncate">{error}</span>
          <button type="button" onClick={clearError} className="shrink-0 underline">
            关闭
          </button>
        </div>
      )}

      {/* Live Interactive Viewport */}
      {renderViewport(false)}

      {/* User Keyboard / Scroll Control Bar */}
      {renderControlBar(false)}

      {/* Stopped / Restart Bar */}
      {!isLive && (
        <div className="flex items-center justify-between gap-2 border-t border-border/60 bg-muted/30 px-2.5 py-1.5 text-[11px]">
          <span className="truncate text-muted-foreground">
            {activeSession?.status === 'stopped' ? '浏览器会话已结束' : '当前显示历史截图快照'}
          </span>
          <button
            type="button"
            onClick={() => void startSession()}
            disabled={isBusy}
            className="inline-flex shrink-0 items-center gap-1 rounded-md bg-primary px-2 py-0.5 text-[10px] font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            <Play className="h-2.5 w-2.5" />
            重新启动
          </button>
        </div>
      )}

      {/* Live Activity Summary + Expandable Timeline ("浏览器动向") */}
      <div className="border-t border-border/60 bg-muted/25">
        <div className="flex items-center justify-between gap-2 px-2.5 py-1 text-[11px]">
          <button
            type="button"
            onClick={() => setShowTimeline((prev) => !prev)}
            className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-muted-foreground hover:text-foreground"
          >
            <History className="h-3 w-3 shrink-0 text-primary" />
            <span className="truncate">
              {busyMeta
                ? `进行中：${busyMeta.label}${busyMeta.detail ? ` · ${busyMeta.detail}` : ''}`
                : latestMeta
                  ? `${latestMeta.label}${latestActivity?.detail ? ` · ${latestActivity.detail}` : ''}`
                  : '等待浏览器动向…'}
            </span>
          </button>
          <div className="flex shrink-0 items-center gap-1">
            {isLive && (
              <button
                type="button"
                onClick={() => void stopSession()}
                disabled={isBusy}
                className="rounded px-1 py-0.5 text-[10px] text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                title="停止当前浏览器会话"
              >
                停止
              </button>
            )}
            {onOpenBrowserTab && (
              <button
                type="button"
                onClick={() => {
                  setMode('pill');
                  onOpenBrowserTab();
                }}
                className="rounded px-1 py-0.5 text-[10px] text-muted-foreground hover:bg-accent hover:text-foreground"
                title="打开完整浏览器面板"
              >
                页签
              </button>
            )}
            <button
              type="button"
              onClick={() => setShowTimeline((prev) => !prev)}
              className="inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-[10px] font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
              aria-expanded={showTimeline}
            >
              动向{activityEntries.length > 0 ? `(${activityEntries.length})` : ''}
              {showTimeline ? <ChevronDown className="h-3 w-3" /> : <ChevronUp className="h-3 w-3" />}
            </button>
          </div>
        </div>

        {showTimeline && (
          <div className="border-t border-border/50 bg-background/70">
            {renderActivityTimelineList('max-h-36')}
          </div>
        )}
      </div>
    </div>
  );
}
