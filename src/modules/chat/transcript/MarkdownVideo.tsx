import { useEffect, useRef, useState } from 'react';
import { Film, VideoOff } from 'lucide-react';

import { useMarkdownWorkspaceProjectId } from '@/modules/chat/context/MarkdownWorkspaceContext';
import {
  fetchMediaBlob,
  getDirectMediaCandidates,
  rememberVerifiedMediaSource,
  isBrowserLoadableMediaSrc,
} from '@/modules/chat/transcript/markdownMedia';

type MarkdownVideoProps = {
  src?: string;
  alt?: string;
  title?: string;
};

/** Used by chat markdown and attachment previews to defer offscreen video requests. */
export function MarkdownVideo({ src, alt, title }: MarkdownVideoProps) {
  const projectId = useMarkdownWorkspaceProjectId();
  if (!src) return null;
  const label = alt || title || src.split('/').pop() || src;
  return <VideoPlayer key={JSON.stringify([projectId, src])} source={src} projectId={projectId} label={label} />;
}

function VideoPlayer({ source, projectId, label }: {
  source: string;
  projectId: string | null;
  label: string;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  // Start loading once per source. Scrolling past a playing video must not pause it.
  const [near, setNear] = useState(() => typeof IntersectionObserver === 'undefined');
  // Try native streaming sources first and only buffer a file when those fail.
  const [index, setIndex] = useState(0);
  // A fallback URL belongs to this mounted player until unmount or retry.
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  // Keep the failure recoverable after a network interruption.
  const [failed, setFailed] = useState(false);
  // Preserve the loading indicator while the browser is reading the metadata.
  const [ready, setReady] = useState(false);
  const direct = near ? getDirectMediaCandidates(source, projectId, 'video')[index] : undefined;
  const fallback = near && !direct && !isBrowserLoadableMediaSrc(source) && !failed;
  const url = direct ?? blobUrl;

  useEffect(() => {
    const node = containerRef.current;
    if (near || !node) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        observer.disconnect();
        setNear(true);
      }
    }, { rootMargin: '300px 0px' });
    observer.observe(node);
    return () => observer.disconnect();
  }, [near]);

  useEffect(() => {
    if (!fallback) return;
    const controller = new AbortController();
    let objectUrl: string | undefined;
    void fetchMediaBlob(source, projectId, 'video', controller.signal).then(blob => {
      if (controller.signal.aborted) return;
      if (!blob) {
        setFailed(true);
        return;
      }
      objectUrl = URL.createObjectURL(blob);
      setBlobUrl(objectUrl);
    }).catch(() => {
      if (!controller.signal.aborted) setFailed(true);
    });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [fallback, projectId, source]);

  const handleReady = () => {
    if (direct) rememberVerifiedMediaSource(source, projectId, direct);
    setReady(true);
  };

  return (
    <div ref={containerRef} className="relative my-2 max-w-2xl overflow-hidden rounded-xl border border-border/50 bg-black/90 shadow-sm">
      {failed ? (
        <button type="button" className="flex h-40 w-full items-center justify-center gap-2 text-sm text-white"
          onClick={() => { setBlobUrl(null); setIndex(0); setFailed(false); }}>
          <VideoOff className="h-4 w-4" aria-hidden="true" />
          视频加载失败，点击重试
        </button>
      ) : url ? (
        <video
          key={url}
          src={url}
          controls
          playsInline
          preload="metadata"
          title={label}
          aria-label={label}
          onLoadedMetadata={handleReady}
          onCanPlay={handleReady}
          onError={() => {
            setReady(false);
            if (direct && !isBrowserLoadableMediaSrc(source)) setIndex(index + 1);
            else setFailed(true);
          }}
          className="block max-h-[420px] min-h-[160px] w-full object-contain"
        />
      ) : <div className="h-40" />}
      {!failed && !ready && (
        <span className="pointer-events-none absolute inset-0 flex items-center justify-center gap-2 text-xs text-white/90">
          <Film className="h-4 w-4" aria-hidden="true" />
          {near ? '正在加载视频…' : label}
        </span>
      )}
    </div>
  );
}
