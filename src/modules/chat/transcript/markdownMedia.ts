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

/** Direct playback URLs are only available on deployments with browser-native auth. */
export function getDirectVideoSources(raw: string, projectId: string | null): string[] {
  if (isBrowserLoadableMediaSrc(raw)) return [raw];
  const path = extractMediaPath(raw);
  if (!path) return [];
  const url = isAppAssetPath(path)
    ? api.assets?.fileUrl?.(path.split('/').pop()!)
    : projectId && api.fileContentUrl?.(projectId, path);
  return url ? [url] : [];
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
