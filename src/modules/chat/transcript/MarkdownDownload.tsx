import { useEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent, ReactNode } from 'react';
import { useMarkdownWorkspaceProjectId } from '@/modules/chat/context/MarkdownWorkspaceContext';
import {
  extractMediaPath,
  getDirectMediaCandidates,
  getVerifiedDownloadUrl,
  probeDownloadUrl,
  triggerBlobDownload,
  triggerNativeDownload,
} from '@/modules/chat/transcript/markdownMedia';
import { api } from '@/shared/api';
import { isAppAssetPath } from '@/shared/utils';

type DownloadStatus = 'idle' | 'pending' | 'started' | 'error';

/**
 * Used by chat markdown to save a generated file through the reader's browser.
 * Prefers direct native browser downloads (zero RAM buffering, immediate browser
 * download progress bar, works with right-click "Save link as") and falls back
 * to authenticated blob fetches only when direct URL builders are unavailable.
 */
export function MarkdownDownload({ path, children }: { path: string; children: ReactNode }) {
  const projectId = useMarkdownWorkspaceProjectId();
  const [status, setStatus] = useState<DownloadStatus>('idle');
  const resetTimerRef = useRef<number | null>(null);

  const normalizedPath = useMemo(() => extractMediaPath(path) || path, [path]);
  const filename = useMemo(() => normalizedPath.split(/[\\/]/).pop() || 'download', [normalizedPath]);
  const directCandidates = useMemo(
    () => getDirectMediaCandidates(path, projectId, 'download'),
    [path, projectId],
  );
  const directHref = getVerifiedDownloadUrl(path, projectId) ?? directCandidates[0] ?? null;

  useEffect(() => () => {
    if (resetTimerRef.current !== null) {
      window.clearTimeout(resetTimerRef.current);
    }
  }, []);

  const flashStarted = () => {
    setStatus('started');
    if (resetTimerRef.current !== null) {
      window.clearTimeout(resetTimerRef.current);
    }
    resetTimerRef.current = window.setTimeout(() => {
      resetTimerRef.current = null;
      setStatus((prev) => (prev === 'started' ? 'idle' : prev));
    }, 2000);
  };

  const downloadViaBlobFallback = async () => {
    setStatus('pending');
    try {
      let response = isAppAssetPath(normalizedPath)
        ? await api.assets.file(filename)
        : projectId ? await api.readFileBlob(projectId, normalizedPath) : null;
      if ((!response || !response.ok) && api.antigravity?.download) {
        response = await api.antigravity.download(normalizedPath);
      }
      if (!response || !response.ok) throw new Error('File unavailable');
      triggerBlobDownload(await response.blob(), filename);
      flashStarted();
    } catch {
      setStatus('error');
    }
  };

  const handleDirectClick = async (event: MouseEvent<HTMLAnchorElement>) => {
    if (status === 'pending') {
      event.preventDefault();
      return;
    }

    // Fast path: a sibling preview or previous click already confirmed which
    // backend route serves this file, or it is a direct immutable app asset.
    // Let the native <a download> click proceed synchronously with 0ms delay.
    const verifiedUrl = getVerifiedDownloadUrl(path, projectId);
    if (verifiedUrl) {
      if (verifiedUrl !== directHref) {
        event.preventDefault();
        triggerNativeDownload(verifiedUrl, filename);
      }
      flashStarted();
      return;
    }
    if (directCandidates.length === 1 && isAppAssetPath(normalizedPath)) {
      flashStarted();
      return;
    }

    // Otherwise run a lightweight 0-byte HEAD probe first so a missing file or
    // fallback route never navigates the tab away to an error page.
    event.preventDefault();
    setStatus('pending');
    try {
      const resolvedUrl = await probeDownloadUrl(path, projectId);
      if (!resolvedUrl) {
        setStatus('error');
        return;
      }
      triggerNativeDownload(resolvedUrl, filename);
      flashStarted();
    } catch {
      setStatus('error');
    }
  };

  return (
    <>
      {directHref ? (
        <a
          href={directHref}
          download={filename}
          onClick={(event) => void handleDirectClick(event)}
          aria-busy={status === 'pending' || undefined}
          className={`text-blue-600 hover:underline dark:text-blue-400 ${
            status === 'pending' ? 'pointer-events-none opacity-60' : ''
          }`}
        >
          {children}
        </a>
      ) : (
        <button
          type="button"
          disabled={status === 'pending'}
          className="text-blue-600 hover:underline disabled:opacity-60 dark:text-blue-400"
          onClick={() => void downloadViaBlobFallback()}
        >
          {children}
        </button>
      )}
      {status === 'pending' && (
        <span className="ml-1.5 text-[11px] text-muted-foreground">正在准备下载…</span>
      )}
      {status === 'started' && (
        <span className="ml-1.5 text-[11px] text-emerald-600 dark:text-emerald-400">已开始下载</span>
      )}
      {status === 'error' && (
        <span role="alert" className="ml-1 text-red-600 dark:text-red-400"> 文件读取失败，请检查文件是否仍存在。</span>
      )}
    </>
  );
}
