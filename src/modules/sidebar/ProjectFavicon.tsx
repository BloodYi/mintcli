import { useEffect, useState } from 'react';
import { Folder } from 'lucide-react';

import { api } from '@/shared/api';

type CacheEntry = string | null;

const faviconUrlCache = new Map<string, CacheEntry>();
const pendingFetches = new Map<string, Promise<CacheEntry>>();

function fetchProjectFaviconUrl(projectId: string): Promise<CacheEntry> {
  if (faviconUrlCache.has(projectId)) {
    return Promise.resolve(faviconUrlCache.get(projectId) ?? null);
  }
  const existing = pendingFetches.get(projectId);
  if (existing) return existing;

  const task = (async (): Promise<CacheEntry> => {
    try {
      if (typeof api.projectFavicon !== 'function') {
        faviconUrlCache.set(projectId, null);
        return null;
      }
      const res = await api.projectFavicon(projectId);
      if (!res.ok) {
        faviconUrlCache.set(projectId, null);
        return null;
      }
      const contentType = res.headers.get('content-type') || '';
      if (!contentType.startsWith('image/')) {
        faviconUrlCache.set(projectId, null);
        return null;
      }
      const blob = await res.blob();
      if (blob.size <= 0) {
        faviconUrlCache.set(projectId, null);
        return null;
      }
      const url = URL.createObjectURL(blob);
      faviconUrlCache.set(projectId, url);
      return url;
    } catch {
      faviconUrlCache.set(projectId, null);
      return null;
    } finally {
      pendingFetches.delete(projectId);
    }
  })();

  pendingFetches.set(projectId, task);
  return task;
}

export function resetProjectFaviconCacheForTests(): void {
  faviconUrlCache.clear();
  pendingFetches.clear();
}

type ProjectFaviconProps = {
  projectId: string;
  className?: string;
};

/**
 * Displays a repository's resolved favicon (from public/favicon.*, index.html, etc.)
 * with module-level caching and a quiet folder icon fallback when absent.
 */
export default function ProjectFavicon({ projectId, className = 'h-4 w-4' }: ProjectFaviconProps) {
  const [iconUrl, setIconUrl] = useState<string | null>(() => faviconUrlCache.get(projectId) ?? null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
    if (!projectId) {
      setIconUrl(null);
      return undefined;
    }
    if (faviconUrlCache.has(projectId)) {
      setIconUrl(faviconUrlCache.get(projectId) ?? null);
      return undefined;
    }
    let cancelled = false;
    void fetchProjectFaviconUrl(projectId).then((url) => {
      if (!cancelled) setIconUrl(url);
    });
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  if (iconUrl && !failed) {
    return (
      <img
        src={iconUrl}
        alt=""
        aria-hidden="true"
        onError={() => setFailed(true)}
        className={`${className} shrink-0 rounded-[4px] object-contain`}
      />
    );
  }

  return <Folder className={`${className} shrink-0 text-muted-foreground/70`} aria-hidden="true" />;
}
