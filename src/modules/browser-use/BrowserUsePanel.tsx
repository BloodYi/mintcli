import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowLeft,
  ArrowRight,
  Bot,
  Clock3,
  Crosshair,
  Download,
  Expand,
  ExternalLink,
  Hand,
  Loader2,
  MessageSquarePlus,
  MonitorPlay,
  PictureInPicture2,
  RefreshCw,
  RotateCw,
  Send,
  Settings,
  Square,
  Trash2,
  X,
} from 'lucide-react';

import { cn } from '@/shared/utils';
import { Badge, Button } from '@/shared/ui';
import { api, readApiJson, ApiRequestError } from '@/shared/api';
import { addReviewComment } from '@/shared/reviewComments';
import type { SettingsMainTab } from '@/shared/types';
import BrowserSessionSpeech from '@/modules/browser-use/BrowserSessionSpeech';
import BrowserDeviceToolbar from '@/modules/browser-use/BrowserDeviceToolbar';
import {
  startBrowserScreenRecording,
  type BrowserRecordingResult,
  type BrowserScreenRecorder,
} from '@/modules/browser-use/browserRecording';
import { openFloatingBrowserPreview } from '@/modules/browser-use/floatingPreviewStore';

type BrowserUseStatus = {
  enabled: boolean;
  available: boolean;
  playwrightInstalled: boolean;
  chromiumInstalled: boolean;
  installInProgress: boolean;
  sessionCount: number;
  message: string;
};

type BrowserUseSession = {
  id: string;
  status: 'ready' | 'stopped' | 'unavailable';
  url: string | null;
  title: string | null;
  screenshotDataUrl: string | null;
  createdAt: string;
  updatedAt: string;
  lastAction: string | null;
  message: string | null;
  createdBy: 'agent';
  profileName: string | null;
  viewport: {
    width: number;
    height: number;
  } | null;
  controlMode?: 'agent' | 'user';
  cursor: {
    x: number;
    y: number;
    actor: 'agent' | 'user';
  } | null;
};

type PickedElementResult = {
  url: string | null;
  title: string | null;
  point: { x: number; y: number };
  element: {
    tagName: string;
    id: string | null;
    className: string | null;
    role: string | null;
    ariaLabel: string | null;
    selector: string;
    text: string;
  } | null;
  screenshotDataUrl: string | null;
};

type BrowserUsePanelProps = {
  isVisible: boolean;
  projectId?: string;
  onShowSettings?: (tab?: SettingsMainTab) => void;
};

type TranslateFn = (key: string, options?: Record<string, unknown>) => string;

const BROWSER_USE_PANEL_ERROR_KEYS: Record<string, string> = {
  BROWSER_USE_STATUS_LOAD_FAILED: 'browserUse.loadFailed',
  BROWSER_USE_SESSIONS_LOAD_FAILED: 'browserUse.loadFailed',
  BROWSER_USE_SESSION_STOP_FAILED: 'browserUse.actionFailed',
  BROWSER_USE_SESSION_DELETE_FAILED: 'browserUse.actionFailed',
  BROWSER_USE_RUNTIME_INSTALL_FAILED: 'browserUse.installFailed',
};

function localizeApiError(err: unknown, fallbackKey: string, t: TranslateFn): string {
  if (err instanceof ApiRequestError && err.code && BROWSER_USE_PANEL_ERROR_KEYS[err.code]) {
    return t(BROWSER_USE_PANEL_ERROR_KEYS[err.code]);
  }
  return t(fallbackKey);
}


function formatRelativeTime(value: string | null, t: TranslateFn): string {
  if (!value) return t('browserUse.never');

  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return t('browserUse.unknown');

  const elapsedSeconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
  if (elapsedSeconds < 10) return t('browserUse.justNow');
  if (elapsedSeconds < 60) return t('browserUse.secondsAgo', { n: elapsedSeconds });
  const elapsedMinutes = Math.round(elapsedSeconds / 60);
  if (elapsedMinutes < 60) return t('browserUse.minutesAgo', { n: elapsedMinutes });
  const elapsedHours = Math.round(elapsedMinutes / 60);
  if (elapsedHours < 24) return t('browserUse.hoursAgo', { n: elapsedHours });
  return t('browserUse.daysAgo', { n: Math.round(elapsedHours / 24) });
}

function getDomain(url: string | null, t: TranslateFn): string {
  if (!url) return t('browserUse.noPageLoaded');

  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

function formatAction(action: string | null, t: TranslateFn): string {
  if (!action) return t('browserUse.waitingAction');
  const [name, detail] = action.split(/:(.+)/, 2);
  const label = t(`browserUse.actions.${name}`, { defaultValue: name.replace(/_/g, ' ') });
  return detail ? `${label}: ${detail}` : label;
}

function getStatusTone(status: BrowserUseSession['status']): string {
  if (status === 'ready') {
    return 'border-primary/30 bg-primary/5 text-foreground';
  }
  if (status === 'stopped') {
    return 'border-border bg-muted text-muted-foreground';
  }
  return 'border-border bg-background text-muted-foreground';
}

function getRuntimeTone(status: BrowserUseStatus | null, installing: boolean): string {
  if (!status?.enabled) return 'border-border bg-muted text-muted-foreground';
  if (status.available) return 'border-primary/30 bg-primary/5 text-foreground';
  if (status.installInProgress || installing) return 'border-primary/30 bg-primary/5 text-foreground';
  return 'border-border bg-background text-muted-foreground';
}

function getStatusLabel(status: BrowserUseSession['status'] | undefined, t: TranslateFn): string {
  if (!status) return t('browserUse.statusEmpty');
  if (status === 'ready') return t('browserUse.statusReadySession');
  if (status === 'stopped') return t('browserUse.statusStoppedSession');
  if (status === 'unavailable') return t('browserUse.statusUnavailableSession');
  return status;
}

function getStatusDot(status: BrowserUseSession['status']): string {
  if (status === 'ready') return 'bg-primary';
  if (status === 'stopped') return 'bg-muted-foreground/50';
  return 'bg-border';
}

const PROMPT_KEYS = ['browserUse.prompt1', 'browserUse.prompt2'];
const SESSION_REFRESH_INTERVAL_MS = 4000;

/** Used by the project-workspace module to render the Browser tab's session list and live preview. */
export default function BrowserUsePanel({ isVisible, projectId, onShowSettings }: BrowserUsePanelProps) {
  const { t } = useTranslation('settings');
  const [status, setStatus] = useState<BrowserUseStatus | null>(null);
  const [sessions, setSessions] = useState<BrowserUseSession[]>([]);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isBusy, setIsBusy] = useState(false);
  const [isInstalling, setIsInstalling] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pickerMode, setPickerMode] = useState(false);
  const [navUrlDraft, setNavUrlDraft] = useState('');
  const [typeDraft, setTypeDraft] = useState('');
  const [dragBox, setDragBox] = useState<{ startX: number; startY: number; curX: number; curY: number } | null>(null);
  const [pickedResult, setPickedResult] = useState<PickedElementResult | null>(null);
  const [annotationNote, setAnnotationNote] = useState('');
  const [annotationToast, setAnnotationToast] = useState<string | null>(null);
  const [isRecording, setIsRecording] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [lastRecording, setLastRecording] = useState<BrowserRecordingResult | null>(null);
  const [uploadingRecording, setUploadingRecording] = useState(false);
  const [resizePreview, setResizePreview] = useState<{ width: number; height: number } | null>(null);
  const recorderRef = useRef<BrowserScreenRecorder | null>(null);
  const refreshRequestRef = useRef<AbortController | null>(null);

  const selectedSession = useMemo(
    () => sessions.find((session) => session.id === selectedSessionId) || sessions[0] || null,
    [selectedSessionId, sessions],
  );

  const activeSessions = sessions.filter((session) => session.status === 'ready');
  const needsBrowserBinaries = Boolean(status?.enabled && (!status.playwrightInstalled || !status.chromiumInstalled));
  const runtimeLabel = !status?.enabled
    ? t('browserUse.runtimeDisabled')
    : status.available
      ? t('browserUse.runtimeReady')
      : status.installInProgress || isInstalling
        ? t('browserUse.runtimeInstalling')
        : t('browserUse.runtimeSetupRequired');

  const cursorStyle = selectedSession?.cursor && selectedSession.viewport
    ? {
      left: `${(selectedSession.cursor.x / selectedSession.viewport.width) * 100}%`,
      top: `${(selectedSession.cursor.y / selectedSession.viewport.height) * 100}%`,
    }
    : null;

  const refresh = useCallback(async (showIndicator = true) => {
    if (!showIndicator && refreshRequestRef.current) return;
    refreshRequestRef.current?.abort();
    const request = new AbortController();
    refreshRequestRef.current = request;
    if (showIndicator) setIsRefreshing(true);
    try {
      const [statusResponse, sessionsResponse] = await Promise.all([
        api.browserUse.status(request.signal),
        api.browserUse.sessions(request.signal),
      ]);
      const statusData = await readApiJson<{ data: BrowserUseStatus }>(statusResponse);
      const sessionsData = await readApiJson<{ data: { sessions: BrowserUseSession[] } }>(sessionsResponse);
      if (request.signal.aborted) return;
      const nextSessions = sessionsData.data.sessions;
      setStatus(statusData.data);
      setSessions(nextSessions);
      setSelectedSessionId((current) => (
        current && nextSessions.some((session) => session.id === current)
          ? current
          : nextSessions[0]?.id || null
      ));
      setError(null);
    } catch (err) {
      if (!request.signal.aborted) setError(localizeApiError(err, 'browserUse.loadFailed', t));
    } finally {
      if (refreshRequestRef.current === request) {
        refreshRequestRef.current = null;
        setIsRefreshing(false);
      }
    }
  }, [t]);

  const isUserControl = selectedSession?.controlMode === 'user';

  useEffect(() => {
    if (!isVisible) return;
    void refresh();
    const interval = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') void refresh(false);
    }, isUserControl ? 1000 : SESSION_REFRESH_INTERVAL_MS);
    return () => {
      window.clearInterval(interval);
      refreshRequestRef.current?.abort();
      refreshRequestRef.current = null;
    };
  }, [isVisible, isUserControl, refresh]);

  const applyUpdatedSession = (updated?: BrowserUseSession) => {
    if (!updated) return;
    setSessions((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
  };

  useEffect(() => {
    if (isRecording && recorderRef.current && selectedSession?.screenshotDataUrl) {
      recorderRef.current.updateFrame(selectedSession.screenshotDataUrl);
    }
  }, [isRecording, selectedSession?.screenshotDataUrl]);

  useEffect(() => {
    if (!isRecording) return undefined;
    const timer = window.setInterval(() => {
      setRecordingSeconds((prev) => prev + 1);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [isRecording]);

  useEffect(() => () => {
    recorderRef.current?.abort();
  }, []);

  useEffect(() => () => {
    if (lastRecording?.url) {
      URL.revokeObjectURL(lastRecording.url);
    }
  }, [lastRecording]);

  const handleApplyViewport = useCallback(async (width: number, height: number, deviceLabel?: string) => {
    if (!selectedSession || selectedSession.status !== 'ready') return;
    setIsBusy(true);
    setError(null);
    try {
      const response = await api.browserUse.setViewport(selectedSession.id, { width, height, deviceLabel });
      const json = await readApiJson<{ data: { session: BrowserUseSession } }>(response);
      applyUpdatedSession(json.data.session);
    } catch (err) {
      setError(localizeApiError(err, 'browserUse.actionFailed', t));
    } finally {
      setIsBusy(false);
    }
  }, [selectedSession, t]);

  const handleToggleRecording = useCallback(async () => {
    if (isRecording && recorderRef.current) {
      try {
        const result = await recorderRef.current.stop();
        recorderRef.current = null;
        setIsRecording(false);
        setRecordingSeconds(0);
        setLastRecording((prev) => {
          if (prev?.url) URL.revokeObjectURL(prev.url);
          return result;
        });
      } catch (err) {
        recorderRef.current = null;
        setIsRecording(false);
        setRecordingSeconds(0);
        setError(err instanceof Error ? err.message : '录屏停止失败');
      }
      return;
    }

    if (!selectedSession || selectedSession.status !== 'ready') return;
    try {
      const rec = startBrowserScreenRecording({
        width: selectedSession.viewport?.width ?? 1280,
        height: selectedSession.viewport?.height ?? 800,
        initialFrameUrl: selectedSession.screenshotDataUrl,
      });
      recorderRef.current = rec;
      setRecordingSeconds(0);
      setIsRecording(true);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : '无法启动浏览器录屏');
    }
  }, [isRecording, selectedSession]);

  const handleDownloadRecording = useCallback(() => {
    if (!lastRecording) return;
    const anchor = document.createElement('a');
    anchor.href = lastRecording.url;
    anchor.download = lastRecording.filename;
    anchor.click();
  }, [lastRecording]);

  const handleAttachRecordingToChat = useCallback(async () => {
    if (!lastRecording || uploadingRecording) return;
    setUploadingRecording(true);
    try {
      const formData = new FormData();
      formData.append('files', lastRecording.blob, lastRecording.filename);
      const res = await api.assets.uploadFiles(formData);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as {
        files?: Array<{ name?: string; path?: string; url?: string; storedName?: string }>;
        data?: { files?: Array<{ name?: string; path?: string; url?: string; storedName?: string }> };
      };
      const uploaded = (json.files ?? json.data?.files ?? [])[0];
      const fileRef = uploaded?.path || uploaded?.storedName || lastRecording.filename;
      addReviewComment({
        projectId: projectId || 'default',
        source: 'file',
        filePath: selectedSession?.url || 'browser://recording',
        rangeLabel: `WebM 录屏 (${lastRecording.durationSec}s)`,
        startLine: 1,
        endLine: 1,
        excerpt: `Browser recording uploaded: ${fileRef} (${Math.round(lastRecording.sizeBytes / 1024)} KB)`,
        fenceLanguage: 'text',
        comment: `附上浏览器录屏文件 ${fileRef}，请结合页面回放排查问题。`,
      });
      setAnnotationToast('录屏已上传并注入对话批注区');
      window.setTimeout(() => setAnnotationToast(null), 3000);
    } catch (err) {
      setError(err instanceof Error ? err.message : '上传录屏失败');
    } finally {
      setUploadingRecording(false);
    }
  }, [lastRecording, projectId, selectedSession?.url, uploadingRecording]);

  const startEdgeResize = useCallback((axis: 'x' | 'y' | 'xy', startEvent: React.MouseEvent) => {
    if (!selectedSession || selectedSession.status !== 'ready') return;
    startEvent.preventDefault();
    startEvent.stopPropagation();
    const initialW = selectedSession.viewport?.width ?? 1280;
    const initialH = selectedSession.viewport?.height ?? 800;
    const startX = startEvent.clientX;
    const startY = startEvent.clientY;
    let latestW = initialW;
    let latestH = initialH;
    setResizePreview({ width: latestW, height: latestH });

    const onMove = (moveEvent: MouseEvent) => {
      if (axis === 'x' || axis === 'xy') {
        latestW = Math.max(320, Math.min(2560, Math.round(initialW + (moveEvent.clientX - startX) * 2)));
      }
      if (axis === 'y' || axis === 'xy') {
        latestH = Math.max(320, Math.min(2000, Math.round(initialH + (moveEvent.clientY - startY) * 2)));
      }
      setResizePreview({ width: latestW, height: latestH });
    };

    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      setResizePreview(null);
      if (latestW !== initialW || latestH !== initialH) {
        handleApplyViewport(latestW, latestH, `${latestW}x${latestH}`);
      }
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  }, [handleApplyViewport, selectedSession]);

  const toggleTakeControl = () => runAction(async () => {
    if (!selectedSession) return;
    const nextMode = selectedSession.controlMode === 'user' ? 'agent' : 'user';
    const response = await api.browserUse.setControl(selectedSession.id, nextMode);
    const json = await readApiJson<{ data: { session: BrowserUseSession } }>(response);
    applyUpdatedSession(json.data.session);
    if (nextMode === 'user') setPickerMode(false);
  });

  const sendInteraction = async (payload: Record<string, unknown>) => {
    if (!selectedSession || selectedSession.status !== 'ready') return;
    setIsBusy(true);
    try {
      const response = await api.browserUse.interact(selectedSession.id, payload);
      const json = await readApiJson<{ data: { session: BrowserUseSession } }>(response);
      applyUpdatedSession(json.data.session);
    } catch (err) {
      setError(localizeApiError(err, 'browserUse.actionFailed', t));
    } finally {
      setIsBusy(false);
    }
  };

  const handleSurfaceMouseDown = (event: React.MouseEvent<HTMLDivElement>) => {
    if (!pickerMode) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const normX = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    const normY = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height));
    setDragBox({ startX: normX, startY: normY, curX: normX, curY: normY });
  };

  const handleSurfaceMouseMove = (event: React.MouseEvent<HTMLDivElement>) => {
    if (!pickerMode || !dragBox) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const normX = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    const normY = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height));
    setDragBox((prev) => (prev ? { ...prev, curX: normX, curY: normY } : null));
  };

  const handleSurfaceMouseUp = async (event: React.MouseEvent<HTMLDivElement>) => {
    if (!selectedSession || selectedSession.status !== 'ready') return;
    const rect = event.currentTarget.getBoundingClientRect();
    const normX = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    const normY = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height));

    if (pickerMode && dragBox) {
      const box = dragBox;
      setDragBox(null);
      const x = Math.min(box.startX, normX);
      const y = Math.min(box.startY, normY);
      const w = Math.abs(normX - box.startX);
      const h = Math.abs(normY - box.startY);
      setIsBusy(true);
      try {
        const res = await api.browserUse.pickElement(
          selectedSession.id,
          w > 0.02 && h > 0.02
            ? { rect: { normX: x, normY: y, normWidth: w, normHeight: h } }
            : { normX, normY },
        );
        const json = await readApiJson<{ data: PickedElementResult }>(res);
        setPickedResult(json.data);
      } catch (err) {
        setError(localizeApiError(err, 'browserUse.actionFailed', t));
      } finally {
        setIsBusy(false);
      }
      return;
    }

    if (isUserControl) {
      await sendInteraction({ action: 'click', normX, normY });
    }
  };

  const handleInjectAnnotation = () => {
    if (!pickedResult) return;
    const el = pickedResult.element;
    const descriptor = el
      ? `<${el.tagName}> selector="${el.selector}"${el.text ? ` text="${el.text.slice(0, 100)}"` : ''}`
      : `Region at (${pickedResult.point.x}, ${pickedResult.point.y})`;
    addReviewComment({
      projectId: projectId || 'default',
      source: 'file',
      filePath: pickedResult.url || 'browser://page',
      rangeLabel: el ? el.selector : `(${pickedResult.point.x},${pickedResult.point.y})`,
      startLine: 1,
      endLine: 1,
      excerpt: `URL: ${pickedResult.url || ''}\nTitle: ${pickedResult.title || ''}\nDOM: ${descriptor}`,
      fenceLanguage: 'text',
      comment: annotationNote.trim() || `请检查浏览器页面中的这个 UI 元素：${descriptor}`,
    });
    setAnnotationNote('');
    setPickedResult(null);
    setPickerMode(false);
    setAnnotationToast('已将页面元素与标注注入聊天输入框');
    window.setTimeout(() => setAnnotationToast(null), 3000);
  };

  const runAction = useCallback(async (action: () => Promise<void>) => {
    setIsBusy(true);
    setError(null);
    try {
      await action();
      await refresh();
    } catch (err) {
      setError(localizeApiError(err, 'browserUse.actionFailed', t));
    } finally {
      setIsBusy(false);
    }
  }, [refresh, t]);

  const stopSession = () => runAction(async () => {
    if (!selectedSession) return;
    const response = await api.browserUse.stopSession(selectedSession.id);
    await readApiJson(response);
  });

  const deleteSession = () => runAction(async () => {
    if (!selectedSession) return;
    const response = await api.browserUse.deleteSession(selectedSession.id);
    await readApiJson(response);
    setIsFullscreen(false);
  });

  const installBrowserBinaries = () => runAction(async () => {
    setIsInstalling(true);
    try {
      const response = await api.browserUse.installRuntime();
      await readApiJson(response);
    } finally {
      setIsInstalling(false);
    }
  });

  const renderSessionItem = (session: BrowserUseSession) => {
    const isSelected = selectedSession?.id === session.id;
    return (
      <button
        key={session.id}
        type="button"
        onClick={() => setSelectedSessionId(session.id)}
        className={cn(
          'group w-full rounded-md border px-3 py-2.5 text-left transition-colors',
          isSelected
            ? 'border-primary/50 bg-primary/10 text-foreground'
            : 'border-border/60 bg-card/30 text-muted-foreground hover:bg-muted/50',
        )}
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex min-w-0 items-center gap-2">
              <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', getStatusDot(session.status))} />
              <div className="truncate text-sm font-medium">{session.title || getDomain(session.url, t)}</div>
            </div>
            <div className="mt-1 truncate pl-3.5 text-xs text-muted-foreground">{getDomain(session.url, t)}</div>
          </div>
          <Badge variant="outline" className="shrink-0 border-border bg-background text-[10px] text-muted-foreground">
            {getStatusLabel(session.status, t)}
          </Badge>
        </div>
        <div className="mt-2 flex items-center gap-1.5 text-[11px] text-muted-foreground">
          <Clock3 className="h-3 w-3" />
          <span>{formatRelativeTime(session.updatedAt, t)}</span>
          <span className="truncate">- {formatAction(session.lastAction, t)}</span>
        </div>
      </button>
    );
  };

  const renderEmptyState = () => (
    <div className="flex min-h-0 flex-1 items-center justify-center p-6">
      <div className="w-full max-w-2xl rounded-md border border-border bg-card/40 p-5 shadow-sm">
        <div className="flex items-start gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md border border-border bg-background">
            <MonitorPlay className="h-5 w-5 text-primary" />
          </div>
          <div className="min-w-0">
            <div className="text-sm font-semibold text-foreground">
              {status?.enabled ? t('browserUse.emptyTitleEnabled') : t('browserUse.emptyTitleDisabled')}
            </div>
            <p className="mt-1 max-w-xl text-sm leading-6 text-muted-foreground">
              {status?.enabled
                ? t('browserUse.emptyDescEnabled')
                : t('browserUse.emptyDescDisabled')}
            </p>
          </div>
        </div>

        {needsBrowserBinaries && (
          <div className="mt-4 rounded-md border border-border bg-muted/30 p-3">
            <div className="text-sm font-medium text-foreground">{t('browserUse.runtimeSetupTitle')}</div>
            <p className="mt-1 text-sm text-muted-foreground">{status?.message}</p>
            <Button
              type="button"
              size="sm"
              className="mt-3"
              onClick={installBrowserBinaries}
              disabled={isBusy || isInstalling || status?.installInProgress}
            >
              {isInstalling || status?.installInProgress ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Download className="h-4 w-4" />
              )}
              {isInstalling || status?.installInProgress ? t('browserUse.installing') : t('browserUse.installRuntime')}
            </Button>
          </div>
        )}

        <div className="mt-5 grid gap-2 sm:grid-cols-2">
          {PROMPT_KEYS.map((promptKey) => (
            <div key={promptKey} className="rounded-md border border-border/70 bg-background/70 p-3">
              <div className="mb-2 flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
                <Bot className="h-3.5 w-3.5" />
                {t('browserUse.promptLabel')}
              </div>
              <p className="text-sm leading-6 text-foreground">{t(promptKey)}</p>
            </div>
          ))}
        </div>
      </div>
    </div>
  );

  const renderBrowserSurface = (fullscreen = false) => (
    <div className={cn('flex flex-1 flex-col items-center justify-center bg-neutral-950', fullscreen ? 'min-h-[80vh]' : 'min-h-[420px]')}>
      {isUserControl && selectedSession?.status === 'ready' && (
        <div className="flex w-full flex-wrap items-center gap-1.5 border-b border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs">
          <span className="font-semibold text-amber-400">人工接管中（Agent 已暂停）</span>
          <button type="button" onClick={() => void sendInteraction({ action: 'back' })} className="rounded border border-white/15 p-1 text-white/80 hover:bg-white/10" title="后退">
            <ArrowLeft className="h-3.5 w-3.5" />
          </button>
          <button type="button" onClick={() => void sendInteraction({ action: 'forward' })} className="rounded border border-white/15 p-1 text-white/80 hover:bg-white/10" title="前进">
            <ArrowRight className="h-3.5 w-3.5" />
          </button>
          <button type="button" onClick={() => void sendInteraction({ action: 'reload' })} className="rounded border border-white/15 p-1 text-white/80 hover:bg-white/10" title="刷新">
            <RotateCw className="h-3.5 w-3.5" />
          </button>
          <form
            className="flex min-w-[160px] flex-1 items-center gap-1"
            onSubmit={(e) => {
              e.preventDefault();
              if (navUrlDraft.trim()) {
                void sendInteraction({ action: 'navigate', url: navUrlDraft.trim() });
                setNavUrlDraft('');
              }
            }}
          >
            <input
              type="text"
              value={navUrlDraft}
              onChange={(e) => setNavUrlDraft(e.target.value)}
              placeholder={selectedSession.url || '输入 URL 跳转…'}
              className="h-6 flex-1 rounded border border-white/20 bg-black/50 px-2 text-[11px] text-white placeholder:text-white/40"
            />
          </form>
          <form
            className="flex items-center gap-1"
            onSubmit={(e) => {
              e.preventDefault();
              if (typeDraft) {
                void sendInteraction({ action: 'type', text: typeDraft });
                setTypeDraft('');
              }
            }}
          >
            <input
              type="text"
              value={typeDraft}
              onChange={(e) => setTypeDraft(e.target.value)}
              placeholder="输入文本发送按键…"
              className="h-6 w-36 rounded border border-white/20 bg-black/50 px-2 text-[11px] text-white placeholder:text-white/40"
            />
            <button type="submit" className="rounded bg-white/15 px-1.5 py-1 text-white hover:bg-white/25" title="输入文本">
              <Send className="h-3 w-3" />
            </button>
            <button type="button" onClick={() => void sendInteraction({ action: 'press', key: 'Enter' })} className="rounded border border-white/20 px-1.5 py-0.5 text-[10px] text-white/80 hover:bg-white/15">
              Enter
            </button>
          </form>
        </div>
      )}

      {pickerMode && (
        <div className="flex w-full items-center justify-between border-b border-indigo-500/30 bg-indigo-500/15 px-3 py-1 text-xs text-indigo-200">
          <span>元素拾取 / 画框标注模式：点击任意 DOM 元素或拖拽画框选中 UI 区域</span>
          <button type="button" onClick={() => setPickerMode(false)} className="text-[11px] underline">
            退出
          </button>
        </div>
      )}

      {selectedSession?.screenshotDataUrl ? (
        <div
          className={cn(
            'relative inline-block max-h-full select-none',
            pickerMode ? 'cursor-crosshair' : isUserControl ? 'cursor-pointer' : '',
          )}
          onMouseDown={handleSurfaceMouseDown}
          onMouseMove={handleSurfaceMouseMove}
          onMouseUp={(e) => void handleSurfaceMouseUp(e)}
          onWheel={(e) => {
            if (isUserControl) {
              void sendInteraction({ action: 'scroll', deltaY: Math.round(e.deltaY) });
            }
          }}
        >
          <img
            src={selectedSession.screenshotDataUrl}
            alt={t('browserUse.screenshotAlt')}
            draggable={false}
            className={fullscreen ? 'block max-h-[80vh] w-auto max-w-full object-contain' : 'block max-h-[72vh] w-auto max-w-full object-contain'}
          />
          {dragBox && (
            <div
              className="pointer-events-none absolute border-2 border-indigo-400 bg-indigo-500/20"
              style={{
                left: `${Math.min(dragBox.startX, dragBox.curX) * 100}%`,
                top: `${Math.min(dragBox.startY, dragBox.curY) * 100}%`,
                width: `${Math.abs(dragBox.curX - dragBox.startX) * 100}%`,
                height: `${Math.abs(dragBox.curY - dragBox.startY) * 100}%`,
              }}
            />
          )}
          {cursorStyle && (
            <div
              className="pointer-events-none absolute h-5 w-5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white/90 bg-primary/80 shadow-[0_0_0_6px_hsl(var(--primary)/0.18)]"
              style={cursorStyle}
            >
              <div className="absolute left-1/2 top-1/2 h-2 w-2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white" />
            </div>
          )}
          {selectedSession.status === 'ready' && !fullscreen && (
            <>
              <div
                role="separator"
                aria-label="拖拽调整浏览器视口宽度"
                title="拖拽调整视口宽度"
                onMouseDown={(e) => startEdgeResize('x', e)}
                className="absolute -right-2 top-0 bottom-0 w-2 cursor-ew-resize rounded-r bg-white/10 transition-colors hover:bg-primary/60"
              />
              <div
                role="separator"
                aria-label="拖拽调整浏览器视口高度"
                title="拖拽调整视口高度"
                onMouseDown={(e) => startEdgeResize('y', e)}
                className="absolute -bottom-2 left-0 right-0 h-2 cursor-ns-resize rounded-b bg-white/10 transition-colors hover:bg-primary/60"
              />
              <div
                role="separator"
                aria-label="拖拽同时调整浏览器视口宽高"
                title="拖拽调整视口宽高"
                onMouseDown={(e) => startEdgeResize('xy', e)}
                className="absolute -right-2 -bottom-2 h-3 w-3 cursor-nwse-resize rounded-br bg-primary/60 hover:bg-primary"
              />
            </>
          )}
          {resizePreview && (
            <div className="pointer-events-none absolute bottom-3 right-3 rounded-md bg-black/80 px-2 py-1 font-mono text-xs text-white shadow">
              {resizePreview.width} × {resizePreview.height}
            </div>
          )}
        </div>
      ) : (
        <div className="px-6 text-center">
          <MonitorPlay className="mx-auto h-9 w-9 text-neutral-500" />
          <div className="mt-3 text-sm font-medium text-neutral-100">{selectedSession?.message || t('browserUse.waitingScreenshot')}</div>
          <p className="mt-1 text-xs text-neutral-400">{t('browserUse.waitingScreenshotHint')}</p>
        </div>
      )}

      {pickedResult && (
        <div className="w-full border-t border-border bg-background p-3 text-xs">
          <div className="flex flex-wrap items-start gap-3">
            {pickedResult.screenshotDataUrl && (
              <img
                src={pickedResult.screenshotDataUrl}
                alt="Picked element preview"
                className="h-16 w-24 rounded border border-border object-cover"
              />
            )}
            <div className="min-w-0 flex-1 space-y-1">
              <div className="font-semibold text-foreground">
                已拾取元素：{pickedResult.element ? `<${pickedResult.element.tagName}> ${pickedResult.element.selector}` : `(${pickedResult.point.x}, ${pickedResult.point.y})`}
              </div>
              {pickedResult.element?.text && (
                <div className="truncate text-[11px] text-muted-foreground">文本：{pickedResult.element.text}</div>
              )}
              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  value={annotationNote}
                  onChange={(e) => setAnnotationNote(e.target.value)}
                  placeholder="写下 UI 批注或修改要求（回车注入到聊天框）…"
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleInjectAnnotation();
                  }}
                  className="flex-1 rounded-md border border-border bg-background px-2 py-1 text-xs"
                />
                <Button type="button" size="sm" onClick={handleInjectAnnotation} className="h-7 gap-1 px-2.5 text-xs">
                  <MessageSquarePlus className="h-3.5 w-3.5" />
                  注入到对话
                </Button>
                <Button type="button" variant="ghost" size="sm" onClick={() => setPickedResult(null)} className="h-7 px-2 text-xs">
                  取消
                </Button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex items-center justify-between gap-3 border-b border-border/60 px-4 py-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <MonitorPlay className="h-4 w-4 text-primary" />
            <h3 className="text-sm font-semibold text-foreground">{t('browserUse.title')}</h3>
            <Badge variant="outline" className={cn('text-[10px]', getRuntimeTone(status, isInstalling))}>
              {runtimeLabel}
            </Badge>
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">{t('browserUse.subtitle')}</p>
        </div>
        <div className="flex items-center gap-1.5">
          <BrowserSessionSpeech
            key={selectedSession?.id ?? 'empty'}
            status={selectedSession?.status}
            hasScreenshot={Boolean(selectedSession?.screenshotDataUrl)}
            title={selectedSession?.title}
          />
          {onShowSettings && (
            <Button
              variant="ghost"
              size="sm"
              className="h-7 w-7 p-0"
              onClick={() => onShowSettings('browser')}
              title={t('browserUse.openSettings')}
              aria-label={t('browserUse.openSettings')}
            >
              <Settings className="h-3.5 w-3.5" />
            </Button>
          )}
          <Button
            variant="ghost"
            size="sm"
            className="h-7 w-7 p-0"
            onClick={() => void refresh()}
            disabled={isRefreshing || isBusy}
            title={t('browserUse.refreshSessions')}
            aria-label={t('browserUse.refreshSessions')}
          >
            <RefreshCw className={cn('h-3.5 w-3.5', isRefreshing && 'animate-spin')} />
          </Button>
        </div>
      </div>

      {error && (
        <div className="border-b border-destructive/20 bg-destructive/10 px-4 py-2 text-sm text-destructive">
          {error}
        </div>
      )}
      {annotationToast && (
        <div className="border-b border-emerald-500/20 bg-emerald-500/10 px-4 py-1.5 text-xs text-emerald-700 dark:text-emerald-300">
          {annotationToast}
        </div>
      )}

      {sessions.length > 0 && (
        <div className="border-b border-border/60 bg-muted/20 px-3 py-2 lg:hidden">
          <div className="flex gap-2 overflow-x-auto">
            {sessions.map((session) => (
              <button
                key={session.id}
                type="button"
                onClick={() => setSelectedSessionId(session.id)}
                className={cn(
                  'flex min-w-[180px] items-center gap-2 rounded-md border px-2.5 py-2 text-left',
                  selectedSession?.id === session.id
                    ? 'border-primary/40 bg-primary/5'
                    : 'border-border bg-background',
                )}
              >
                <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', getStatusDot(session.status))} />
                <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
                  {session.title || getDomain(session.url, t)}
                </span>
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[minmax(0,1fr)_320px]">
        <main className="flex min-h-0 flex-col overflow-hidden">
          <div className="flex items-center justify-between gap-3 border-b border-border/60 bg-muted/20 px-4 py-2.5 text-xs text-muted-foreground">
            <div className="min-w-0 truncate">
              {t('browserUse.activeCount', { n: activeSessions.length })}
              <span className="px-1.5">/</span>
              {t('browserUse.totalCount', { n: sessions.length })}
            </div>
            <div className="min-w-0 truncate">
              {t('browserUse.updated', { time: formatRelativeTime(selectedSession?.updatedAt || null, t) })}
            </div>
          </div>

          {sessions.length === 0 ? (
            renderEmptyState()
          ) : (
            <div className="min-h-0 flex-1 overflow-auto bg-muted/20 p-4">
              <div className="mx-auto flex min-h-[500px] max-w-7xl flex-col overflow-hidden rounded-md border border-border bg-background shadow-sm">
                <div className="flex flex-wrap items-center gap-2 border-b border-border/60 px-3 py-2">
                  <Badge variant="outline" className={selectedSession ? cn('text-[10px]', getStatusTone(selectedSession.status)) : 'text-[10px]'}>
                    {getStatusLabel(selectedSession?.status, t)}
                  </Badge>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium text-foreground">
                      {selectedSession?.title || getDomain(selectedSession?.url || null, t)}
                    </div>
                    <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                      <ExternalLink className="h-3.5 w-3.5 shrink-0" />
                      <span className="truncate">{selectedSession?.url || t('browserUse.noPageLoaded')}</span>
                    </div>
                  </div>
                  <div className="hidden text-xs text-muted-foreground md:block">
                    {formatAction(selectedSession?.lastAction || null, t)}
                  </div>
                  <Button
                    variant={isUserControl ? 'default' : 'outline'}
                    size="sm"
                    className="h-7 gap-1 px-2 text-xs"
                    onClick={toggleTakeControl}
                    disabled={isBusy || !selectedSession || selectedSession.status !== 'ready'}
                    title={isUserControl ? '归还浏览器控制权给 Agent' : '人工接管浏览器（手动登录、过验证码或点击页面）'}
                  >
                    <Hand className="h-3.5 w-3.5" />
                    <span>{isUserControl ? '归还控制权' : '人工接管'}</span>
                  </Button>
                  <Button
                    variant={pickerMode ? 'default' : 'outline'}
                    size="sm"
                    className="h-7 gap-1 px-2 text-xs"
                    onClick={() => setPickerMode((prev) => !prev)}
                    disabled={isBusy || !selectedSession || selectedSession.status !== 'ready'}
                    title="点选 DOM 元素或拖拽画框标注 UI 问题并注入对话"
                  >
                    <Crosshair className="h-3.5 w-3.5" />
                    <span>元素标注</span>
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-8 w-8 p-0"
                    onClick={() => selectedSession && openFloatingBrowserPreview(selectedSession.id)}
                    disabled={!selectedSession}
                    title="画中画悬浮预览（切回对话继续观看）"
                    aria-label="悬浮预览"
                  >
                    <PictureInPicture2 className="h-4 w-4" />
                  </Button>
                  <Button variant="ghost" size="sm" className="h-8 w-8 p-0" onClick={() => setIsFullscreen(true)} disabled={!selectedSession?.screenshotDataUrl} title={t('browserUse.fullScreen')} aria-label={t('browserUse.fullScreen')}>
                    <Expand className="h-4 w-4" />
                  </Button>
                  <Button variant="ghost" size="sm" className="h-8 w-8 p-0 lg:hidden" onClick={stopSession} disabled={isBusy || !selectedSession || selectedSession.status !== 'ready'} title={t('browserUse.stopSession')} aria-label={t('browserUse.stopSession')}>
                    <Square className="h-4 w-4" />
                  </Button>
                  <Button variant="ghost" size="sm" className="h-8 w-8 p-0 lg:hidden" onClick={deleteSession} disabled={isBusy || !selectedSession} title={t('browserUse.deleteSession')} aria-label={t('browserUse.deleteSession')}>
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </div>
                <BrowserDeviceToolbar
                  viewport={selectedSession?.viewport ?? null}
                  disabled={isBusy || !selectedSession || selectedSession.status !== 'ready'}
                  onApplyViewport={handleApplyViewport}
                  isRecording={isRecording}
                  recordingSeconds={recordingSeconds}
                  lastRecording={lastRecording}
                  uploadingRecording={uploadingRecording}
                  onToggleRecording={() => void handleToggleRecording()}
                  onDownloadRecording={handleDownloadRecording}
                  onAttachRecording={() => void handleAttachRecordingToChat()}
                />
                {renderBrowserSurface()}
              </div>
            </div>
          )}
        </main>

        <aside className="hidden min-h-0 flex-col border-l border-border/60 bg-background lg:flex">
          <div className="border-b border-border/60 px-4 py-3">
            <div className="flex items-center justify-between gap-2">
              <div>
                <div className="text-sm font-semibold text-foreground">{t('browserUse.sessions')}</div>
                <div className="mt-0.5 text-xs text-muted-foreground">{t('browserUse.totalCount', { n: sessions.length })}</div>
              </div>
              <Badge variant="outline" className="text-[10px]">{t('browserUse.activeCount', { n: activeSessions.length })}</Badge>
            </div>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto p-3">
            {sessions.length > 0 ? (
              <div className="space-y-2">{sessions.map(renderSessionItem)}</div>
            ) : (
              <div className="rounded-md border border-dashed border-border/70 px-3 py-8 text-center text-xs text-muted-foreground">
                {t('browserUse.noSessions')}
              </div>
            )}
          </div>

          <div className="border-t border-border/60 p-3">
            <div className="rounded-md border border-border/70 bg-muted/30 p-3">
              <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
                <Bot className="h-3.5 w-3.5" />
                {t('browserUse.selected')}
              </div>
              <div className="mt-3 space-y-2 text-xs text-muted-foreground">
                <div className="flex items-center justify-between gap-3">
                  <span>{t('browserUse.statusLabel')}</span>
                  <span className="font-medium text-foreground">{getStatusLabel(selectedSession?.status, t)}</span>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <span>{t('browserUse.lastAction')}</span>
                  <span className="truncate font-medium text-foreground">{formatAction(selectedSession?.lastAction || null, t)}</span>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <span>{t('browserUse.profileLabel')}</span>
                  <span className="truncate font-medium text-foreground">{selectedSession?.profileName || t('browserUse.temporaryProfile')}</span>
                </div>
              </div>
              <div className="mt-3 grid grid-cols-2 gap-2">
                <Button variant="outline" size="sm" onClick={stopSession} disabled={isBusy || !selectedSession || selectedSession.status !== 'ready'}>
                  <Square className="h-4 w-4" />
                  {t('browserUse.stop')}
                </Button>
                <Button variant="outline" size="sm" onClick={deleteSession} disabled={isBusy || !selectedSession}>
                  <Trash2 className="h-4 w-4" />
                  {t('browserUse.delete')}
                </Button>
              </div>
            </div>
          </div>
        </aside>
      </div>

      {isFullscreen && selectedSession && (
        <div className="fixed inset-0 z-50 bg-black/90 p-6">
          <div className="flex h-full flex-col rounded-md border border-white/10 bg-black">
            <div className="flex items-center justify-between border-b border-white/10 px-4 py-3 text-sm text-white/80">
              <div className="min-w-0 truncate">{selectedSession.title || selectedSession.url || t('browserUse.sessionFallback')}</div>
              <Button variant="outline" size="sm" onClick={() => setIsFullscreen(false)}>
                <X className="h-4 w-4" />
                {t('browserUse.close')}
              </Button>
            </div>
            {renderBrowserSurface(true)}
          </div>
        </div>
      )}
    </div>
  );
}
