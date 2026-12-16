import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';

import { api } from '@/shared/api';
import type { ChatImage } from '@/shared/types';

type ChatMessageImagesProps = {
  images: ChatImage[];
  projectId?: string | null;
};

const THUMBNAIL_PREVIEW_WIDTH = 640;

type ChatImageState = {
  key: string;
  candidateIndex: number;
  blobAttempted: boolean;
  blobUrl: string | null;
  failed: boolean;
};

function createInitialChatImageState(key: string): ChatImageState {
  return {
    key,
    candidateIndex: 0,
    blobAttempted: false,
    blobUrl: null,
    failed: false,
  };
}

/**
 * Fullscreen image overlay in the claude.ai style: dark backdrop, centered
 * image, closes on backdrop click, close button, or Escape.
 *
 * When `previewSrc` is supplied alongside a full-resolution `src`, the cached
 * preview displays immediately while the full-resolution image streams in.
 */
export function ImageLightbox({
  src,
  previewSrc,
  alt,
  onClose,
}: {
  src: string;
  previewSrc?: string;
  alt: string;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [fullLoaded, setFullLoaded] = useState(!previewSrc || previewSrc === src);

  useEffect(() => {
    setFullLoaded(!previewSrc || previewSrc === src);
  }, [previewSrc, src]);

  useEffect(() => {
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('keydown', handleKeyDown, true);
    return () => document.removeEventListener('keydown', handleKeyDown, true);
  }, [onClose]);

  return createPortal(
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/80 backdrop-blur-sm"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={alt}
    >
      <button
        type="button"
        onClick={onClose}
        aria-label={t('chat:misc.closeImagePreview')}
        className="absolute right-4 top-4 rounded-full bg-white/10 p-2 text-white transition-colors hover:bg-white/20"
      >
        <X className="h-5 w-5" />
      </button>
      {previewSrc && !fullLoaded && (
        <img
          src={previewSrc}
          alt={alt}
          onClick={(event) => event.stopPropagation()}
          className="max-h-[90vh] max-w-[92vw] rounded-lg object-contain shadow-2xl"
        />
      )}
      <img
        src={src}
        alt={alt}
        onLoad={() => setFullLoaded(true)}
        onClick={(event) => event.stopPropagation()}
        className={`max-h-[90vh] max-w-[92vw] rounded-lg object-contain shadow-2xl ${
          previewSrc && !fullLoaded ? 'sr-only' : ''
        }`}
      />
    </div>,
    document.body,
  );
}

function ChatMessageImage({ image, projectId }: { image: ChatImage; projectId?: string | null }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const alt = image.name || 'Attached image';
  const imagePath = image.path || '';
  const filename = imagePath.split(/[\\/]/).pop() || '';
  const key = `${projectId ?? ''}:${image.data ? 'data' : imagePath}`;

  const { previewCandidates, fullCandidates } = useMemo(() => {
    if (image.data) {
      return { previewCandidates: [image.data], fullCandidates: [image.data] };
    }
    if (!imagePath) {
      return { previewCandidates: [] as string[], fullCandidates: [] as string[] };
    }
    const previews: string[] = [];
    const fulls: string[] = [];
    if (filename && typeof api.assets?.imageUrl === 'function') {
      previews.push(api.assets.imageUrl(filename, { preview: true, width: THUMBNAIL_PREVIEW_WIDTH }));
      fulls.push(api.assets.imageUrl(filename));
    }
    if (projectId && typeof api.fileContentUrl === 'function') {
      previews.push(api.fileContentUrl(projectId, imagePath, { preview: true, width: THUMBNAIL_PREVIEW_WIDTH }));
      fulls.push(api.fileContentUrl(projectId, imagePath));
    }
    return { previewCandidates: previews, fullCandidates: fulls };
  }, [filename, image.data, imagePath, projectId]);

  const [state, setState] = useState<ChatImageState>(() => createInitialChatImageState(key));
  const current = state.key === key ? state : createInitialChatImageState(key);

  const directPreviewUrl = previewCandidates[current.candidateIndex] ?? null;
  const directFullUrl = fullCandidates[current.candidateIndex] ?? directPreviewUrl;
  const shouldFetchBlobFallback =
    !image.data
    && Boolean(imagePath)
    && !directPreviewUrl
    && !current.blobAttempted
    && !current.failed;

  useEffect(() => {
    if (!shouldFetchBlobFallback) {
      return;
    }

    let objectUrl: string | null = null;
    const controller = new AbortController();

    const candidateRequests: Array<() => Promise<Response>> = [
      ...(filename && typeof api.assets?.image === 'function'
        ? [() => api.assets.image(filename, { signal: controller.signal })]
        : []),
      ...(projectId && typeof api.readFileBlob === 'function'
        ? [() => api.readFileBlob(projectId, imagePath, { signal: controller.signal })]
        : []),
    ];

    const load = async () => {
      for (const requestCandidate of candidateRequests) {
        try {
          const response = await requestCandidate();
          if (!response.ok) continue;
          const blob = await response.blob();
          if (controller.signal.aborted) return;
          objectUrl = URL.createObjectURL(blob);
          setState((prev) => ({
            ...(prev.key === key ? prev : createInitialChatImageState(key)),
            blobAttempted: true,
            blobUrl: objectUrl,
            failed: false,
          }));
          return;
        } catch (error) {
          if (error instanceof Error && error.name === 'AbortError') {
            return;
          }
        }
      }
      setState((prev) => ({
        ...(prev.key === key ? prev : createInitialChatImageState(key)),
        blobAttempted: true,
        blobUrl: null,
        failed: true,
      }));
    };

    void load();

    return () => {
      controller.abort();
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [filename, imagePath, key, projectId, shouldFetchBlobFallback]);

  const activeUrl = directPreviewUrl ?? current.blobUrl;
  const lightboxUrl = directFullUrl ?? current.blobUrl ?? activeUrl;

  if (current.failed || (!image.data && !imagePath)) {
    return (
      <div className="flex h-28 w-28 items-center justify-center rounded-xl border border-border/50 bg-muted px-2 text-center text-[10px] text-muted-foreground">
        {alt}
      </div>
    );
  }

  if (!activeUrl) {
    return <div className="h-28 w-28 animate-pulse rounded-xl border border-border/50 bg-muted" />;
  }

  const handleError = () => {
    setState((prev) => {
      const base = prev.key === key ? prev : createInitialChatImageState(key);
      const nextIndex = base.candidateIndex + 1;
      if (nextIndex < previewCandidates.length) {
        return { ...base, candidateIndex: nextIndex };
      }
      if (!image.data && !base.blobAttempted && directPreviewUrl) {
        return { ...base, candidateIndex: nextIndex };
      }
      return { ...base, failed: true };
    });
  };

  return (
    <>
      <button
        type="button"
        onClick={() => setExpanded(true)}
        aria-label={t('chat:misc.expandImage', { name: alt })}
        className="block overflow-hidden rounded-xl border border-border/50 shadow-sm focus:outline-none focus:ring-2 focus:ring-primary/60"
      >
        <img
          src={activeUrl}
          alt={alt}
          loading="lazy"
          decoding="async"
          onError={handleError}
          className="h-28 w-28 cursor-zoom-in object-cover transition-transform duration-200 hover:scale-105"
        />
      </button>
      {expanded && lightboxUrl && (
        <ImageLightbox
          src={lightboxUrl}
          previewSrc={lightboxUrl !== activeUrl ? activeUrl : undefined}
          alt={alt}
          onClose={() => setExpanded(false)}
        />
      )}
    </>
  );
}

/**
 * Image attachments for a user turn, rendered claude.ai-style: standalone
 * rounded square cards shown above the message bubble. Each thumbnail
 * expands to a fullscreen lightbox on click.
 *
 * Rendered by chat's MessageComponent for the images attached to a user turn.
 */
export default function ChatMessageImages({ images, projectId }: ChatMessageImagesProps) {
  if (!images || images.length === 0) {
    return null;
  }

  return (
    <div className="flex flex-wrap justify-end gap-2">
      {images.map((image, index) => (
        <ChatMessageImage key={image.path || image.name || index} image={image} projectId={projectId} />
      ))}
    </div>
  );
}
