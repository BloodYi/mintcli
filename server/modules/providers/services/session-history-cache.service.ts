import fsp from 'node:fs/promises';

import type { FetchHistoryResult } from '@/shared/types.js';

/**
 * Full-transcript cache for session history reads.
 *
 * Every provider history reader materializes the complete normalized
 * transcript and then slices out the requested page, so serving a 20-row page
 * of a large session re-read and re-parsed the whole transcript file on every
 * request — opening a session, each older page while scrolling up, and every
 * post-turn refresh. For a multi-megabyte JSONL that is most of a second of
 * CPU per request.
 *
 * Entries are keyed by app session id and validated with one `stat` per
 * request against the transcript file's identity (path + mtime + size), so
 * only the first read after the file changes pays the parse. Anything that
 * rewrites history (a new turn, an edit, a rewind, a fork) touches the file
 * and invalidates naturally.
 *
 * One thing the file cannot tell: whether the CLI process behind the session
 * is still running. Claude's history reader answers a background agent's
 * status from that, so a session's entry is also dropped explicitly when its
 * process starts or ends (`invalidate`) — otherwise a page read while the
 * process was up would keep reporting `running` after it had gone, until the
 * next row happened to land in the file.
 *
 * Only history readers that read `jsonl_path` itself may use this cache —
 * callers pass `transcriptPath: null` for providers whose messages live
 * elsewhere (Cursor's store.db, OpenCode's shared SQLite), which bypasses
 * caching entirely.
 */

type TranscriptVersion = {
  transcriptPath: string;
  mtimeMs: number;
  /** File size in bytes; doubles as the entry's cost against the byte budget. */
  size: number;
};

type CacheEntry = TranscriptVersion & {
  full: FetchHistoryResult;
};

type GetFullHistoryArgs = {
  sessionId: string;
  /** Path of the file the provider's history reader actually parses, or null to bypass. */
  transcriptPath: string | null | undefined;
  /** Loads the complete transcript (`limit: null, offset: 0`) from the provider. */
  loadFull: () => Promise<FetchHistoryResult>;
};

/**
 * A transcript entry's heap cost is roughly the file it was parsed from, so
 * the budget is expressed in file bytes. The newest entry is always retained
 * even when it alone exceeds the budget — evicting it would just re-parse the
 * same file on the next request.
 */
const MAX_CACHED_TRANSCRIPT_FILE_BYTES = 256 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 8;

export function createSessionHistoryCache(
  maxTotalFileBytes = MAX_CACHED_TRANSCRIPT_FILE_BYTES,
  maxEntries = MAX_CACHE_ENTRIES,
) {
  const entries = new Map<string, CacheEntry>();
  const pendingLoads = new Map<string, TranscriptVersion & { load: Promise<FetchHistoryResult> }>();

  function invalidate(sessionId: string): void {
    entries.delete(sessionId);
    pendingLoads.delete(sessionId);
  }

  function evictOverBudget(): void {
    let totalBytes = 0;
    for (const entry of entries.values()) {
      totalBytes += entry.size;
    }
    for (const key of entries.keys()) {
      if (entries.size <= 1 || (totalBytes <= maxTotalFileBytes && entries.size <= maxEntries)) {
        break;
      }
      totalBytes -= entries.get(key)!.size;
      entries.delete(key);
    }
  }

  return {
    /**
     * Returns the session's full transcript through the cache, or null when
     * the session is not cacheable (no transcript path, or the file cannot be
     * stat'ed) — the caller then falls back to a plain provider read.
     */
    async getFullHistory({ sessionId, transcriptPath, loadFull }: GetFullHistoryArgs): Promise<FetchHistoryResult | null> {
      if (!transcriptPath) {
        invalidate(sessionId);
        return null;
      }

      let stat;
      try {
        stat = await fsp.stat(transcriptPath);
      } catch {
        invalidate(sessionId);
        return null;
      }
      if (!stat.isFile()) {
        invalidate(sessionId);
        return null;
      }

      const matches = (entry: TranscriptVersion) => (
        entry.transcriptPath === transcriptPath
        && entry.mtimeMs === stat.mtimeMs
        && entry.size === stat.size
      );
      const cached = entries.get(sessionId);
      // Release a stale full transcript before materializing its replacement.
      if (cached) {
        entries.delete(sessionId);
        if (matches(cached)) {
          entries.set(sessionId, cached);
          return cached.full;
        }
      }

      // A completion can append the final answer while an older read is in flight.
      // Only readers of the same version can safely share its result.
      const pending = pendingLoads.get(sessionId);
      if (pending && matches(pending)) return pending.load;

      const version = { transcriptPath, mtimeMs: stat.mtimeMs, size: stat.size };
      const request = { ...version, load: loadFull() };
      pendingLoads.set(sessionId, request);
      try {
        const full = await request.load;
        if (pendingLoads.get(sessionId) === request) {
          entries.set(sessionId, { ...version, full });
          evictOverBudget();
        }
        return full;
      } finally {
        if (pendingLoads.get(sessionId) === request) pendingLoads.delete(sessionId);
      }
    },

    /** Forgets a session's entry so the next read re-parses its transcript. */
    invalidate,
  };
}

export const sessionHistoryCache = createSessionHistoryCache();
