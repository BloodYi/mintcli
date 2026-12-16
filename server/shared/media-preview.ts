import type { Request, Response } from 'express';

const PREVIEW_ELIGIBLE_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/avif',
  'image/bmp',
  'image/tiff',
]);

// Small images already transfer in a single round-trip; skip re-encoding them.
const MIN_PREVIEW_SOURCE_BYTES = 160 * 1024;
const DEFAULT_PREVIEW_MAX_WIDTH = 1280;
const MIN_PREVIEW_WIDTH = 160;
const MAX_PREVIEW_WIDTH = 1920;
const PREVIEW_WEBP_QUALITY = 82;
const MAX_CACHE_ENTRIES = 64;
const MAX_CACHE_BYTES = 24 * 1024 * 1024;

type PreviewCacheEntry = {
  buffer: Buffer;
  etag: string;
};

type SharpInstance = {
  rotate(): SharpInstance;
  resize(options: { width: number; height: number; fit: 'inside'; withoutEnlargement: boolean }): SharpInstance;
  webp(options: { quality: number }): SharpInstance;
  toBuffer(): Promise<Buffer>;
};

type SharpFactory = (input: string) => SharpInstance;

let sharpLoader: Promise<SharpFactory | null> | null = null;

async function loadSharp(): Promise<SharpFactory | null> {
  if (!sharpLoader) {
    sharpLoader = import('sharp')
      .then((mod) => {
        const candidate = (mod as { default?: unknown }).default ?? mod;
        return typeof candidate === 'function' ? (candidate as SharpFactory) : null;
      })
      .catch(() => null);
  }
  return sharpLoader;
}

const previewCache = new Map<string, PreviewCacheEntry>();
let previewCacheBytes = 0;
const inFlightPreviews = new Map<string, Promise<PreviewCacheEntry | null>>();

function getCachedPreview(key: string): PreviewCacheEntry | null {
  const hit = previewCache.get(key);
  if (!hit) return null;
  // Refresh LRU order.
  previewCache.delete(key);
  previewCache.set(key, hit);
  return hit;
}

function setCachedPreview(key: string, entry: PreviewCacheEntry): void {
  if (entry.buffer.length > MAX_CACHE_BYTES / 2) {
    return;
  }
  const existing = previewCache.get(key);
  if (existing) {
    previewCacheBytes -= existing.buffer.length;
    previewCache.delete(key);
  }
  while (
    previewCache.size >= MAX_CACHE_ENTRIES
    || (previewCacheBytes + entry.buffer.length > MAX_CACHE_BYTES && previewCache.size > 0)
  ) {
    const oldestKey = previewCache.keys().next().value;
    if (!oldestKey) break;
    const oldest = previewCache.get(oldestKey);
    previewCache.delete(oldestKey);
    if (oldest) {
      previewCacheBytes -= oldest.buffer.length;
    }
  }
  previewCache.set(key, entry);
  previewCacheBytes += entry.buffer.length;
}

/**
 * Builds an RFC 5987 Content-Disposition attachment header so both ASCII and
 * Unicode filenames (e.g. CJK) download cleanly across all browsers.
 */
export function buildAttachmentDisposition(filename: string): string {
  const clean = filename.replace(/[\r\n]/g, '_').trim() || 'download';
  const asciiFallback = Array.from(clean, (char) => {
    const code = char.charCodeAt(0);
    return code >= 32 && code < 127 && char !== '"' && char !== '\\' ? char : '_';
  }).join('').trim() || 'download';
  const encodedUtf8 = encodeURIComponent(clean).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodedUtf8}`;
}

/** Returns true when a streaming error was caused by the browser aborting a Range probe or download. */
export function isClientAbortError(error: unknown, req: Request, res: Response): boolean {
  if (req.aborted || res.destroyed || res.writableEnded) return true;
  if (!error || typeof error !== 'object') return false;
  const code = 'code' in error ? String((error as { code?: unknown }).code || '') : '';
  return code === 'ECONNABORTED' || code === 'ECANCELED' || code === 'EPIPE' || code === 'ERR_STREAM_PREMATURE_CLOSE';
}

export function normalizePreviewWidth(rawWidth: unknown): number {
  const parsed = typeof rawWidth === 'string'
    ? Number.parseInt(rawWidth, 10)
    : typeof rawWidth === 'number'
      ? Math.trunc(rawWidth)
      : Number.NaN;
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_PREVIEW_MAX_WIDTH;
  }
  return Math.min(MAX_PREVIEW_WIDTH, Math.max(MIN_PREVIEW_WIDTH, parsed));
}

export function getImagePreviewEtag(options: {
  contentType: string;
  size: number;
  mtimeMs: number;
  maxWidth?: number;
}): string | null {
  const normalizedMime = options.contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (!PREVIEW_ELIGIBLE_MIME_TYPES.has(normalizedMime)) {
    return null;
  }
  if (options.size < MIN_PREVIEW_SOURCE_BYTES) {
    return null;
  }
  const width = normalizePreviewWidth(options.maxWidth);
  return `W/"prev-${options.size}-${Math.trunc(options.mtimeMs)}-${width}"`;
}

export function matchesIfNoneMatch(headerValue: string | string[] | undefined, etag: string): boolean {
  if (!headerValue) return false;
  const raw = Array.isArray(headerValue) ? headerValue.join(',') : headerValue;
  const normalizedTarget = etag.replace(/^W\//, '');
  return raw
    .split(',')
    .map((part) => part.trim())
    .some((candidate) => candidate === '*' || candidate === etag || candidate.replace(/^W\//, '') === normalizedTarget);
}

/**
 * Generates and caches a compact WebP preview for large raster images so chat
 * transcripts load quickly over high-latency links while keeping the original
 * untouched for lightbox expansion and downloads.
 */
export async function tryBuildImagePreview(options: {
  filePath: string;
  contentType: string;
  size: number;
  mtimeMs: number;
  maxWidth?: number;
}): Promise<{ buffer: Buffer; contentType: 'image/webp'; etag: string } | null> {
  const etag = getImagePreviewEtag(options);
  if (!etag) {
    return null;
  }
  const width = normalizePreviewWidth(options.maxWidth);
  const cacheKey = `${options.filePath}\0${etag}`;
  const cached = getCachedPreview(cacheKey);
  if (cached) {
    return { buffer: cached.buffer, contentType: 'image/webp', etag: cached.etag };
  }

  let pending = inFlightPreviews.get(cacheKey);
  if (!pending) {
    pending = (async () => {
      const sharp = await loadSharp();
      if (!sharp) {
        return null;
      }
      try {
        const buffer = await sharp(options.filePath)
          .rotate()
          .resize({ width, height: width, fit: 'inside', withoutEnlargement: true })
          .webp({ quality: PREVIEW_WEBP_QUALITY })
          .toBuffer();
        if (buffer.length === 0 || buffer.length >= options.size * 0.85) {
          return null;
        }
        const entry: PreviewCacheEntry = { buffer, etag };
        setCachedPreview(cacheKey, entry);
        return entry;
      } catch {
        return null;
      }
    })();
    inFlightPreviews.set(cacheKey, pending);
    pending.finally(() => {
      if (inFlightPreviews.get(cacheKey) === pending) {
        inFlightPreviews.delete(cacheKey);
      }
    });
  }

  const built = await pending;
  return built ? { buffer: built.buffer, contentType: 'image/webp', etag: built.etag } : null;
}
