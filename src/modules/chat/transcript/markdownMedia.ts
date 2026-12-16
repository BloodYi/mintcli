import { api } from '@/shared/api';
import { isAppAssetPath } from '@/shared/utils';

const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg|avif|bmp|ico)$/i;
const VIDEO_EXT_RE = /\.(?:mp4|webm|mov|m4v|ogv)$/i;

/** Sources the browser can load directly without an authenticated blob fetch. */
export const isBrowserLoadableMediaSrc = (src: string): boolean =>
  src.startsWith('/downloads/') || /^(https?:|data:|blob:)/i.test(src);

const stripQueryAndHash = (value: string): string => value.split('#')[0].split('?')[0];

/**
 * Normalize a markdown media reference (workspace path, `file://`, `sandbox:`,
 * or `/api/download?path=...`) into the path expected by the file endpoints.
 */
export const extractMediaPath = (raw: string): string => {
  let workspacePath = raw.trim();
  if (workspacePath.startsWith('/api/download?')) {
    const param = new URL(workspacePath, 'http://localhost').searchParams.get('path')?.trim();
    workspacePath = param || '';
  }
  if (workspacePath.startsWith('sandbox:/mnt/data/')) {
    workspacePath = workspacePath.slice('sandbox:'.length);
  }
  if (workspacePath.startsWith('file://')) {
    workspacePath = workspacePath.replace(/^file:\/\/+/, '/');
  }
  if (workspacePath.startsWith('./')) {
    workspacePath = workspacePath.slice(2);
  }
  try {
    workspacePath = decodeURI(workspacePath);
  } catch {
    // Keep the raw value when it is not valid percent-encoding.
  }
  return workspacePath;
};

export const isImagePath = (value?: string): boolean => {
  if (!value) {
    return false;
  }
  const target = value.trim().startsWith('/api/download?') ? extractMediaPath(value) : value.trim();
  return IMAGE_EXT_RE.test(stripQueryAndHash(target));
};

export const isVideoPath = (value?: string): boolean => {
  if (!value) {
    return false;
  }
  const target = value.trim().startsWith('/api/download?') ? extractMediaPath(value) : value.trim();
  return VIDEO_EXT_RE.test(stripQueryAndHash(target));
};

const isPreviewableMediaHref = (href?: string): boolean => {
  if (!href) return false;
  const trimmed = href.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('/downloads/') || trimmed.startsWith('/api/download?')) {
    return isImagePath(trimmed) || isVideoPath(trimmed);
  }
  if (/^(https?:|mailto:|tel:|data:)/i.test(trimmed) || trimmed.startsWith('#')) {
    return false;
  }
  return isImagePath(trimmed) || isVideoPath(trimmed);
};

/**
 * Canonical comparison key for deduplicating repeated inline previews of the
 * same image/video (e.g. `![preview](video.mp4)` paired with
 * `[📥 点击下载 video.mp4](/api/download?path=/abs/video.mp4)`).
 */
export const normalizeMediaDedupeKey = (raw: string): string => {
  let target = extractMediaPath(raw).replace(/\\/g, '/');
  target = stripQueryAndHash(target).trim();
  try {
    target = decodeURIComponent(target);
  } catch {
    // Preserve literal percent signs when not valid URI-encoded text.
  }
  target = target.replace(/\/{2,}/g, '/');
  if (target.startsWith('./')) {
    target = target.slice(2);
  }
  return target;
};

export const isSameMediaPath = (a: string, b: string): boolean => {
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.startsWith('/') && !b.startsWith('/')) {
    return a.endsWith(`/${b}`);
  }
  if (b.startsWith('/') && !a.startsWith('/')) {
    return b.endsWith(`/${a}`);
  }
  return false;
};

const FENCED_CODE_RE = /(?:^|\n)[ \t]{0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]{0,3}\1[ \t]*(?=\n|$)|$)/g;
const MARKDOWN_MEDIA_REF_RE = /!?\[[^\]]*\]\(([^)\r\n]+)\)/g;

const parseMarkdownDestination = (raw: string): string => {
  const trimmed = raw.trim();
  if (trimmed.startsWith('<')) {
    const end = trimmed.indexOf('>');
    if (end > 1) return trimmed.slice(1, end).trim();
  }
  const titleSplit = trimmed.search(/\s+["'(]/);
  return (titleSplit > 0 ? trimmed.slice(0, titleSplit) : trimmed).trim();
};

/**
 * Extracts normalized keys of images/videos already previewed in a settled
 * markdown prefix so streaming splits do not flash a second preview in the
 * pending half before streaming completes.
 */
export const extractPreviewedMediaKeys = (markdown: string): string[] => {
  if (!markdown || !markdown.includes('](')) return [];
  const stripped = markdown.replace(FENCED_CODE_RE, '\n');
  const keys: string[] = [];
  for (const match of stripped.matchAll(MARKDOWN_MEDIA_REF_RE)) {
    const isEmbed = match[0].startsWith('!');
    const dest = parseMarkdownDestination(match[1]);
    if (!dest) continue;
    const isMedia = isEmbed
      ? (isImagePath(dest) || isVideoPath(dest))
      : isPreviewableMediaHref(dest);
    if (!isMedia) continue;
    const key = normalizeMediaDedupeKey(dest);
    if (key && !keys.some(existing => isSameMediaPath(existing, key))) {
      keys.push(key);
    }
  }
  return keys;
};

type HastLikeNode = {
  type?: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastLikeNode[];
};

const walkHast = (node: HastLikeNode, visit: (el: HastLikeNode) => void): void => {
  if (node.type === 'element') {
    visit(node);
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      walkHast(child, visit);
    }
  }
};

/**
 * Rehype plugin that marks `<a>` media links with `data-skip-media-preview="1"`
 * whenever the exact same image/video is already embedded via `![...]` or already
 * previewed by an earlier link in the same message. Preserves the clickable
 * download link while preventing duplicate video players / image previews.
 */
export const createRehypeDeduplicateMediaPreviews = (priorMediaKeys?: readonly string[]) => {
  return () => (tree: HastLikeNode) => {
    const embeddedKeys: string[] = [];
    walkHast(tree, (el) => {
      if (el.tagName !== 'img') return;
      const src = typeof el.properties?.src === 'string' ? el.properties.src : '';
      if (!src || (!isImagePath(src) && !isVideoPath(src))) return;
      const key = normalizeMediaDedupeKey(src);
      if (key && !embeddedKeys.some(existing => isSameMediaPath(existing, key))) {
        embeddedKeys.push(key);
      }
    });

    const previewedKeys: string[] = [...(priorMediaKeys || []), ...embeddedKeys];
    walkHast(tree, (el) => {
      if (el.tagName !== 'a') return;
      const href = typeof el.properties?.href === 'string' ? el.properties.href : '';
      if (!isPreviewableMediaHref(href)) return;
      const key = normalizeMediaDedupeKey(href);
      if (!key) return;
      if (previewedKeys.some(existing => isSameMediaPath(existing, key))) {
        el.properties = el.properties || {};
        el.properties['data-skip-media-preview'] = '1';
      } else {
        previewedKeys.push(key);
      }
    });
  };
};

export const inferVideoMimeType = (path: string, fallbackType?: string): string => {
  if (fallbackType && fallbackType.startsWith('video/')) {
    return fallbackType;
  }
  const clean = stripQueryAndHash(path).toLowerCase();
  if (clean.endsWith('.webm')) return 'video/webm';
  if (clean.endsWith('.mov')) return 'video/quicktime';
  if (clean.endsWith('.ogv')) return 'video/ogg';
  if (clean.endsWith('.mp4') || clean.endsWith('.m4v')) return 'video/mp4';
  return fallbackType || 'video/mp4';
};

type VerifiedMediaSource = 'assets' | 'file-tree' | 'antigravity';

const MAX_VERIFIED_SOURCE_ENTRIES = 500;
const verifiedMediaSources = new Map<string, VerifiedMediaSource>();

const isAntigravityBridgePath = (filePath: string): boolean =>
  filePath.startsWith('/var/lib/mintcli/antigravity-home/')
  || filePath.startsWith('/var/lib/cloudcli/antigravity-home/');

const verifiedSourceCacheKey = (rawSrc: string, projectId: string | null): string =>
  `${projectId ?? ''}:${extractMediaPath(rawSrc)}`;

const inferSourceFromUrl = (url: string): VerifiedMediaSource | null => {
  if (url.startsWith('/api/assets/')) return 'assets';
  if (url.startsWith('/api/file-tree/')) return 'file-tree';
  if (url.startsWith('/api/antigravity/')) return 'antigravity';
  return null;
};

export const rememberVerifiedMediaSource = (
  rawSrc: string,
  projectId: string | null,
  url: string,
): void => {
  const source = inferSourceFromUrl(url);
  if (!source) return;
  const key = verifiedSourceCacheKey(rawSrc, projectId);
  if (!key) return;
  if (verifiedMediaSources.has(key)) {
    verifiedMediaSources.delete(key);
  } else if (verifiedMediaSources.size >= MAX_VERIFIED_SOURCE_ENTRIES) {
    const oldestKey = verifiedMediaSources.keys().next().value;
    if (oldestKey !== undefined) {
      verifiedMediaSources.delete(oldestKey);
    }
  }
  verifiedMediaSources.set(key, source);
};

export const clearVerifiedMediaSourceCache = (): void => {
  verifiedMediaSources.clear();
};

export type DirectMediaCandidateOptions = {
  preview?: boolean;
  width?: number;
};

/**
 * Builds ordered same-origin URLs that `<img>`, `<video>`, and native `<a download>`
 * can load directly using the HttpOnly auth cookie, with full HTTP Range seeking
 * and browser caching instead of buffering the entire file into JS memory.
 */
export const getDirectMediaCandidates = (
  rawSrc: string,
  projectId: string | null,
  kind: 'image' | 'video' | 'download',
  options: DirectMediaCandidateOptions = {},
): string[] => {
  if (isBrowserLoadableMediaSrc(rawSrc)) {
    return [rawSrc];
  }
  const path = extractMediaPath(rawSrc);
  if (!path) {
    return [];
  }

  if (isAppAssetPath(path)) {
    const filename = path.split('/').pop();
    if (!filename) return [];
    if (kind === 'image' && typeof api.assets?.imageUrl === 'function') {
      return [api.assets.imageUrl(filename, options)];
    }
    if ((kind === 'video' || kind === 'download') && typeof api.assets?.fileUrl === 'function') {
      return [api.assets.fileUrl(filename, { download: kind === 'download' })];
    }
    return [];
  }

  const fileTreeUrl = projectId && typeof api.fileContentUrl === 'function'
    ? api.fileContentUrl(
        projectId,
        path,
        kind === 'download'
          ? { download: true }
          : kind === 'image'
            ? { preview: options.preview, width: options.width }
            : {},
      )
    : null;

  const antigravityUrl = typeof api.antigravity?.downloadUrl === 'function'
    ? api.antigravity.downloadUrl(path, kind === 'download' ? {} : { inline: true })
    : null;

  const candidates = isAntigravityBridgePath(path)
    ? [antigravityUrl, fileTreeUrl]
    : [fileTreeUrl, antigravityUrl];

  return candidates.filter((url): url is string => Boolean(url));
};

/**
 * Returns the direct download URL immediately when a sibling preview or earlier
 * probe already confirmed which backend route owns this file.
 */
export const getVerifiedDownloadUrl = (
  rawSrc: string,
  projectId: string | null,
): string | null => {
  if (isBrowserLoadableMediaSrc(rawSrc)) {
    return rawSrc;
  }
  const path = extractMediaPath(rawSrc);
  if (!path) {
    return null;
  }
  const verified = verifiedMediaSources.get(verifiedSourceCacheKey(rawSrc, projectId));
  if (!verified) {
    return null;
  }
  if (verified === 'assets' && typeof api.assets?.fileUrl === 'function') {
    const filename = path.split('/').pop();
    return filename ? api.assets.fileUrl(filename, { download: true }) : null;
  }
  if (verified === 'file-tree' && projectId && typeof api.fileContentUrl === 'function') {
    return api.fileContentUrl(projectId, path, { download: true });
  }
  if (verified === 'antigravity' && typeof api.antigravity?.downloadUrl === 'function') {
    return api.antigravity.downloadUrl(path);
  }
  return null;
};

/** Triggers a native browser file download without buffering the payload into JS memory. */
export const triggerNativeDownload = (url: string, filename: string): void => {
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener';
  link.style.display = 'none';
  document.body.append(link);
  link.click();
  link.remove();
};

/** Downloads an already-in-memory Blob with a generous revoke delay so slow save dialogs do not fail. */
export const triggerBlobDownload = (blob: Blob, filename: string): void => {
  const url = URL.createObjectURL(blob);
  triggerNativeDownload(url, filename);
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
};

/**
 * Lightweight 0-byte HEAD probe that verifies the file exists, resolves which
 * backend endpoint serves it, and ensures the HttpOnly auth cookie is synced
 * before handing the URL to the browser's native download manager.
 */
export async function probeDownloadUrl(
  rawSrc: string,
  projectId: string | null,
  signal?: AbortSignal,
): Promise<string | null> {
  const verified = getVerifiedDownloadUrl(rawSrc, projectId);
  if (verified) {
    return verified;
  }

  const path = extractMediaPath(rawSrc);
  if (!path) {
    return null;
  }

  type ProbeStep = {
    url: string;
    probe: () => Promise<Response>;
  };

  const steps: ProbeStep[] = [];
  if (isAppAssetPath(path)) {
    const filename = path.split('/').pop();
    if (filename && typeof api.assets?.fileUrl === 'function' && typeof api.assets?.file === 'function') {
      steps.push({
        url: api.assets.fileUrl(filename, { download: true }),
        probe: () => api.assets.file(filename, { method: 'HEAD', signal }),
      });
    }
  } else {
    const fileTreeStep: ProbeStep | null =
      projectId && typeof api.fileContentUrl === 'function' && typeof api.readFileBlob === 'function'
        ? {
            url: api.fileContentUrl(projectId, path, { download: true }),
            probe: () => api.readFileBlob(projectId, path, { method: 'HEAD', signal }),
          }
        : null;
    const agyStep: ProbeStep | null =
      typeof api.antigravity?.downloadUrl === 'function' && typeof api.antigravity?.download === 'function'
        ? {
            url: api.antigravity.downloadUrl(path),
            probe: () => api.antigravity.download(path, { method: 'HEAD', signal }),
          }
        : null;

    const ordered = isAntigravityBridgePath(path) ? [agyStep, fileTreeStep] : [fileTreeStep, agyStep];
    for (const step of ordered) {
      if (step) steps.push(step);
    }
  }

  for (const step of steps) {
    try {
      const response = await step.probe();
      if (response.ok || response.status === 405) {
        rememberVerifiedMediaSource(rawSrc, projectId, step.url);
        return step.url;
      }
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        throw error;
      }
    }
  }

  return null;
}

export async function fetchMediaBlob(
  rawSrc: string,
  projectId: string | null,
  kind: 'image' | 'video',
  signal?: AbortSignal,
): Promise<Blob | null> {
  const path = extractMediaPath(rawSrc);
  if (!path) {
    return null;
  }

  let response: Response | null = null;
  if (isAppAssetPath(path)) {
    const filename = path.split('/').pop()!;
    response =
      kind === 'image'
        ? await api.assets.image(filename, { signal })
        : await api.assets.file(filename, { signal });
  } else if (projectId) {
    response = await api.readFileBlob(projectId, path, { signal });
  }

  if ((!response || !response.ok) && api.antigravity?.download) {
    response = await api.antigravity.download(path, { signal });
  }

  if (!response || !response.ok) {
    return null;
  }

  const blob = await response.blob();
  if (kind === 'video' && (!blob.type || !blob.type.startsWith('video/'))) {
    return new Blob([blob], { type: inferVideoMimeType(path, blob.type) });
  }
  return blob;
}
