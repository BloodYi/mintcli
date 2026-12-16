import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ImageOff } from 'lucide-react';

import { api } from '@/shared/api';
import { useMarkdownWorkspaceProjectId } from '@/modules/chat/context/MarkdownWorkspaceContext';
import { ImageLightbox } from '@/modules/chat/transcript/ChatMessageImages';
import { MarkdownVideo } from '@/modules/chat/transcript/MarkdownVideo';
import {
  fetchMediaBlob,
  getDirectMediaCandidates,
  isBrowserLoadableMediaSrc,
  isVideoPath,
  rememberVerifiedMediaSource,
} from '@/modules/chat/transcript/markdownMedia';
import { isAppAssetPath } from '@/shared/utils';

type MarkdownImageProps = {
  node?: unknown;
  src?: string;
  alt?: string;
  title?: string;
};

type ImageState = {
  key: string;
  candidateIndex: number;
  loaded: boolean;
  blobAttempted: boolean;
  blobUrl: string | null;
  failed: boolean;
};

const INLINE_IMAGE_PREVIEW_WIDTH = 1280;

function createInitialImageState(key: string): ImageState {
  return {
    key,
    candidateIndex: 0,
    loaded: false,
    blobAttempted: false,
    blobUrl: null,
    failed: false,
  };
}

function MarkdownImageInner({ src, alt, title }: { src: string; alt?: string; title?: string }) {
  const { t } = useTranslation();
  const projectId = useMarkdownWorkspaceProjectId();
  const passthrough = isBrowserLoadableMediaSrc(src);
  const previewCandidates = useMemo(
    () => getDirectMediaCandidates(src, projectId, 'image', { preview: true, width: INLINE_IMAGE_PREVIEW_WIDTH }),
    [projectId, src],
  );
  const fullCandidates = useMemo(
    () => getDirectMediaCandidates(src, projectId, 'image'),
    [projectId, src],
  );
  const canBlobFetch = Boolean(
    !passthrough && (projectId || api.antigravity?.download || isAppAssetPath(src)),
  );

  const key = `${projectId ?? ''}:${src}`;
  const [state, setState] = useState<ImageState>(() => createInitialImageState(key));
  const [expanded, setExpanded] = useState(false);
  const current = state.key === key ? state : createInitialImageState(key);

  const directPreviewUrl = previewCandidates[current.candidateIndex] ?? null;
  const directFullUrl = fullCandidates[current.candidateIndex] ?? directPreviewUrl;
  const shouldFetchBlobFallback =
    !passthrough
    && canBlobFetch
    && !directPreviewUrl
    && !current.blobAttempted
    && !current.failed;

  useEffect(() => {
    if (!shouldFetchBlobFallback) {
      return;
    }

    let objectUrl: string | null = null;
    const controller = new AbortController();

    const load = async () => {
      try {
        const blob = await fetchMediaBlob(src, projectId, 'image', controller.signal);
        if (controller.signal.aborted) return;
        if (!blob) {
          setState((prev) => ({
            ...(prev.key === key ? prev : createInitialImageState(key)),
            blobAttempted: true,
            blobUrl: null,
            failed: true,
          }));
          return;
        }
        objectUrl = URL.createObjectURL(blob);
        setState((prev) => ({
          ...(prev.key === key ? prev : createInitialImageState(key)),
          blobAttempted: true,
          blobUrl: objectUrl,
          loaded: true,
          failed: false,
        }));
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') {
          return;
        }
        setState((prev) => ({
          ...(prev.key === key ? prev : createInitialImageState(key)),
          blobAttempted: true,
          blobUrl: null,
          failed: true,
        }));
      }
    };

    void load();

    return () => {
      controller.abort();
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [key, projectId, shouldFetchBlobFallback, src]);

  const label = alt || title || src;
  const activeUrl = directPreviewUrl ?? current.blobUrl;
  const lightboxUrl = directFullUrl ?? current.blobUrl ?? activeUrl;
  const unavailable = current.failed || (!passthrough && !directPreviewUrl && !canBlobFetch);

  if (unavailable) {
    return (
      <span
        className="my-1 inline-flex max-w-full items-center gap-1.5 rounded-md border border-border/60 bg-muted px-2 py-1 text-xs text-muted-foreground"
        title={src}
      >
        <ImageOff className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className="truncate">{label}</span>
      </span>
    );
  }

  if (!activeUrl) {
    return <span className="my-2 block h-40 max-w-md animate-pulse rounded-xl border border-border/50 bg-muted" />;
  }

  const handleLoad = () => {
    rememberVerifiedMediaSource(src, projectId, activeUrl);
    setState((prev) => {
      const base = prev.key === key ? prev : createInitialImageState(key);
      return base.loaded ? base : { ...base, loaded: true };
    });
  };

  const handleError = () => {
    setState((prev) => {
      const base = prev.key === key ? prev : createInitialImageState(key);
      const nextIndex = base.candidateIndex + 1;
      if (nextIndex < previewCandidates.length) {
        return { ...base, candidateIndex: nextIndex, loaded: false };
      }
      if (!passthrough && canBlobFetch && !base.blobAttempted && directPreviewUrl) {
        return { ...base, candidateIndex: nextIndex, loaded: false };
      }
      return { ...base, failed: true };
    });
  };

  return (
    <>
      <button
        type="button"
        onClick={() => setExpanded(true)}
        aria-label={t('chat:misc.expandImage', { name: label })}
        className={`my-2 block max-w-full overflow-hidden rounded-xl border border-border/50 shadow-sm focus:outline-none focus:ring-2 focus:ring-primary/60 ${
          current.loaded ? 'bg-muted/30' : 'min-h-[120px] min-w-[160px] animate-pulse bg-muted'
        }`}
      >
        <img
          src={activeUrl}
          alt={alt ?? ''}
          title={title}
          loading="lazy"
          decoding="async"
          onLoad={handleLoad}
          onError={handleError}
          className="block max-h-96 max-w-full cursor-zoom-in object-contain"
        />
      </button>
      {expanded && lightboxUrl && (
        <ImageLightbox
          src={lightboxUrl}
          previewSrc={lightboxUrl !== activeUrl ? activeUrl : undefined}
          alt={label}
          onClose={() => setExpanded(false)}
        />
      )}
    </>
  );
}

/**
 * `img` renderer for chat markdown. Shows images the model references by
 * workspace path (screenshots it took, files it generated) inline via direct
 * cached preview URLs, with click-to-expand full-resolution lightbox. Video
 * paths embedded via `![alt](video.mp4)` are delegated to an inline video player.
 */
export function MarkdownImage({ node: _node, src, alt, title }: MarkdownImageProps) {
  const source = src ?? '';
  if (!source) {
    return null;
  }

  if (isVideoPath(source)) {
    return <MarkdownVideo src={source} alt={alt} title={title} />;
  }

  return <MarkdownImageInner src={source} alt={alt} title={title} />;
}
