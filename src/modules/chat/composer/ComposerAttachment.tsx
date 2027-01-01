import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertCircleIcon, CheckIcon, FileIcon, Loader2Icon, RotateCwIcon, XIcon } from 'lucide-react';

import { ImageLightbox } from '@/modules/chat/transcript/ChatMessageImages';
import { api } from '@/shared/api';
import type { ChatAttachment } from '@/shared/types';

export type AttachmentUploadStatus = 'uploading' | 'uploaded' | 'error';

export type AttachmentUploadState = {
  status: AttachmentUploadStatus;
  /** 0-99 while uploading / finalizing on server, 100 once persisted. */
  progress: number;
  loaded: number;
  total: number;
  attachment?: ChatAttachment;
  error?: string;
};

type ComposerAttachmentProps = {
  file: File;
  projectId?: string;
  onRemove: () => void;
  error?: string;
  uploadState?: AttachmentUploadState;
  onRetry?: () => void;
};

const formatFileSize = (size: number) => {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${Math.round(size / 1024)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
};

/**
 * Rendered by chat's ChatComposer for each pending attachment, showing its
 * thumbnail or file chip, upload progress and remove control.
 */
export default function ComposerAttachment({ file, projectId, onRemove, error, uploadState, onRetry }: ComposerAttachmentProps) {
  const { t } = useTranslation('chat');
  // Object URL retained until this attachment changes or is removed.
  const [local, setLocal] = useState<{ file: File; url: string } | null>(null);
  // Keep the open lightbox and fallback tied to file identity across same-name replacements.
  const [expanded, setExpanded] = useState<File | null>(null);
  // Imported project images may not be in the global asset folder.
  const [fallback, setFallback] = useState<File | null>(null);
  const isImage = file.type.startsWith('image/');
  const isVideo = file.type.startsWith('video/') || /\.(mp4|m4v|mov|webm|mkv|avi|mpeg|mpg|3gp|ogv)$/i.test(file.name);

  const storedPath = !file.size ? uploadState?.attachment?.path : undefined;
  const storedName = storedPath?.split(/[\\/]/).pop();
  const fileSize = storedPath ? uploadState?.attachment?.size : file.size;
  const previewOptions = { preview: true, width: 240 };
  const imageUrl = (options?: typeof previewOptions) => storedPath && storedName && (
    fallback === file && projectId
      ? api.fileContentUrl(projectId, storedPath, options)
      : api.assets.imageUrl(storedName, options)
  );
  const preview = storedName
    ? isImage ? imageUrl(previewOptions) : isVideo ? api.assets.fileUrl(storedName) : undefined
    : local?.file === file ? local.url : undefined;

  const isUploading = uploadState?.status === 'uploading';
  const isUploaded = uploadState?.status === 'uploaded';
  const uploadError = error || (uploadState?.status === 'error' ? uploadState.error : undefined);
  const progress = Math.min(100, Math.max(0, uploadState?.progress ?? 0));
  const uploadingLabel = progress >= 99
    ? t('input.attachments.finalizing', { defaultValue: 'Saving…' })
    : t('input.attachments.uploadingShort', { percent: progress, defaultValue: 'Uploading {{percent}}%' });
  const uploadedLabel = t('input.attachments.uploadedShort', { defaultValue: 'Uploaded' });
  const failedLabel = t('input.attachments.failedShort', { defaultValue: 'Upload failed' });
  const retryLabel = t('input.attachments.retry', { defaultValue: 'Retry' });

  useEffect(() => {
    if (storedPath || (!isImage && !isVideo)) return;
    const url = URL.createObjectURL(file);
    setLocal({ file, url });
    return () => URL.revokeObjectURL(url);
  }, [file, isImage, isVideo, storedPath]);

  return (
    <div className="group relative max-w-full">
      {isImage ? (
        <div className="relative overflow-hidden rounded-xl border border-border/50 shadow-sm">
          <button
            type="button"
            onClick={() => preview && setExpanded(file)}
            aria-label={t('input.attachments.expand', { name: file.name, defaultValue: 'Expand {{name}}' })}
            className="composer-image-preview block focus:outline-none focus:ring-2 focus:ring-primary/60"
          >
            {preview
              ? (
                  <img
                    src={preview}
                    onError={() => setFallback(file)}
                    alt={file.name}
                    className={`h-20 w-20 cursor-zoom-in object-cover transition-opacity ${isUploading ? 'opacity-75' : ''}`}
                  />
                )
              : <div className="h-20 w-20 animate-pulse bg-muted" />}
          </button>

          {isUploading && (
            <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-black/70 px-1.5 pb-1 pt-1 text-white backdrop-blur-[2px]">
              <div className="flex items-center justify-center gap-1 text-[10px] font-medium tabular-nums leading-tight">
                <Loader2Icon className="h-2.5 w-2.5 shrink-0 animate-spin" aria-hidden />
                <span>{progress >= 99 ? '99%' : `${progress}%`}</span>
              </div>
              <div
                role="progressbar"
                aria-label={file.name}
                aria-valuenow={progress}
                aria-valuemin={0}
                aria-valuemax={100}
                className="mt-1 h-1 w-full overflow-hidden rounded-full bg-white/25"
              >
                <div
                  className="h-full rounded-full bg-primary transition-[width] duration-150 ease-out"
                  style={{ width: `${Math.max(6, progress)}%` }}
                />
              </div>
            </div>
          )}

          {isUploaded && !uploadError && (
            <span
              title={uploadedLabel}
              aria-label={uploadedLabel}
              className="pointer-events-none absolute bottom-1 right-1 flex h-4 w-4 items-center justify-center rounded-full bg-emerald-500 text-white shadow-sm"
            >
              <CheckIcon className="h-2.5 w-2.5 stroke-[3]" aria-hidden />
            </span>
          )}
        </div>
      ) : isVideo ? (
        <div className="w-56 max-w-full overflow-hidden rounded-xl border border-border/50 bg-background/80 shadow-sm">
          {preview && (
            <video src={preview} controls preload="metadata" playsInline aria-label={file.name} className="h-28 w-full bg-black object-contain" />
          )}
          <div className="px-3 pb-2 pt-1.5">
            <p className="truncate text-sm font-medium" title={file.name}>{file.name}</p>
            <div className="mt-0.5 flex items-center justify-between gap-2 text-xs text-muted-foreground">
              <span className="shrink-0">{fileSize !== undefined && formatFileSize(fileSize)}</span>
              {isUploading && (
                <span className="inline-flex min-w-0 items-center gap-1 truncate font-medium tabular-nums text-primary">
                  <Loader2Icon className="h-3 w-3 shrink-0 animate-spin" aria-hidden />
                  <span className="truncate">{uploadingLabel}</span>
                </span>
              )}
              {isUploaded && !uploadError && (
                <span className="inline-flex shrink-0 items-center gap-0.5 font-medium text-emerald-600 dark:text-emerald-400">
                  <CheckIcon className="h-3 w-3 stroke-[2.5]" aria-hidden />
                  <span>{uploadedLabel}</span>
                </span>
              )}
              {uploadError && (
                <span className="inline-flex shrink-0 items-center gap-1 font-medium text-destructive">
                  <AlertCircleIcon className="h-3 w-3" aria-hidden />
                  <span>{failedLabel}</span>
                </span>
              )}
            </div>
            {isUploading && (
              <div
                role="progressbar"
                aria-label={file.name}
                aria-valuenow={progress}
                aria-valuemin={0}
                aria-valuemax={100}
                className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-muted"
              >
                <div
                  className="h-full rounded-full bg-primary transition-[width] duration-150 ease-out"
                  style={{ width: `${Math.max(4, progress)}%` }}
                />
              </div>
            )}
            {uploadError && (
              <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-destructive">
                <span className="min-w-0 truncate" title={uploadError}>{uploadError}</span>
                {onRetry && (
                  <button
                    type="button"
                    onClick={onRetry}
                    className="inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 font-medium text-primary hover:bg-primary/10"
                  >
                    <RotateCwIcon className="h-3 w-3" aria-hidden />
                    <span>{retryLabel}</span>
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="composer-file-preview flex min-h-20 w-56 max-w-full items-center gap-3 rounded-xl border border-border/50 bg-background/80 px-3 py-2 shadow-sm">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
            <FileIcon className="h-5 w-5" aria-hidden />
          </div>
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium text-foreground" title={file.name}>{file.name}</p>
            <div className="mt-0.5 flex items-center justify-between gap-1.5 text-xs text-muted-foreground">
              <span className="shrink-0">{fileSize !== undefined && formatFileSize(fileSize)}</span>
              {isUploading && (
                <span className="inline-flex min-w-0 items-center gap-1 truncate font-medium tabular-nums text-primary">
                  <Loader2Icon className="h-3 w-3 shrink-0 animate-spin" aria-hidden />
                  <span className="truncate">{uploadingLabel}</span>
                </span>
              )}
              {isUploaded && !uploadError && (
                <span className="inline-flex shrink-0 items-center gap-0.5 font-medium text-emerald-600 dark:text-emerald-400">
                  <CheckIcon className="h-3 w-3 stroke-[2.5]" aria-hidden />
                  <span>{uploadedLabel}</span>
                </span>
              )}
              {uploadError && (
                <span className="inline-flex shrink-0 items-center gap-0.5 font-medium text-destructive">
                  <AlertCircleIcon className="h-3 w-3" aria-hidden />
                  <span>{failedLabel}</span>
                </span>
              )}
            </div>
            {isUploading && (
              <div
                role="progressbar"
                aria-label={file.name}
                aria-valuenow={progress}
                aria-valuemin={0}
                aria-valuemax={100}
                className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-muted"
              >
                <div
                  className="h-full rounded-full bg-primary transition-[width] duration-150 ease-out"
                  style={{ width: `${Math.max(4, progress)}%` }}
                />
              </div>
            )}
            {uploadError && (
              <div className="mt-1 flex items-center justify-between gap-1.5 text-[11px] text-destructive">
                <span className="min-w-0 truncate" title={uploadError}>{uploadError}</span>
                {onRetry && (
                  <button
                    type="button"
                    onClick={onRetry}
                    className="inline-flex shrink-0 items-center gap-0.5 rounded px-1 py-0.5 font-medium text-primary hover:bg-primary/10"
                  >
                    <RotateCwIcon className="h-3 w-3" aria-hidden />
                    <span>{retryLabel}</span>
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      )}
      {isImage && uploadError && (
        <div
          title={uploadError}
          className="absolute inset-0 flex flex-col items-center justify-center gap-1 rounded-xl bg-red-500/70 px-1 text-center text-white backdrop-blur-[1px]"
        >
          <AlertCircleIcon className="h-4 w-4 shrink-0" aria-hidden />
          {onRetry && (
            <button
              type="button"
              onClick={onRetry}
              className="inline-flex items-center gap-0.5 rounded bg-black/50 px-1.5 py-0.5 text-[10px] font-medium text-white hover:bg-black/70"
            >
              <RotateCwIcon className="h-2.5 w-2.5" aria-hidden />
              <span>{retryLabel}</span>
            </button>
          )}
        </div>
      )}
      <button
        type="button"
        onClick={onRemove}
        className="absolute -right-1.5 -top-1.5 rounded-full border border-border/40 bg-background/90 p-1 text-foreground shadow-sm backdrop-blur transition-opacity hover:bg-background focus:opacity-100 sm:opacity-0 sm:group-hover:opacity-100 [@media(pointer:coarse)]:p-2 [@media(pointer:coarse)]:opacity-100 [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:-inset-2"
        aria-label={t('input.attachments.remove', { name: file.name, defaultValue: 'Remove {{name}}' })}
      >
        <XIcon className="h-3 w-3" aria-hidden />
      </button>
      {expanded === file && preview && (
        <ImageLightbox src={imageUrl() || preview} previewSrc={preview} alt={file.name} onClose={() => setExpanded(null)} />
      )}
    </div>
  );
}
