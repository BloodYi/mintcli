import { useEffect, useState } from 'react';

import { api, readApiErrorMessage } from '@/shared/api';

type GuestMessage = {
  id: string;
  kind: string;
  role?: string;
  content?: string;
  toolName?: string;
  status?: string;
  timestamp?: string;
};

type GuestViewData = {
  sessionId: string;
  title: string;
  provider: string;
  isProcessing: boolean;
  allowProposals: boolean;
  expiresAt: string;
  messages: GuestMessage[];
  proposals: Array<{ id: string; guestName: string; message: string; status: string }>;
};

const REFRESH_MS = 3_000;

/** Used by GuestSessionView for one link. Schedule the next poll only after its predecessor finishes. */
export function useGuestView(token: string) {
  // Retain the last successfully loaded view between polls.
  const [data, setData] = useState<GuestViewData | null>(null);
  // A failed or revoked link replaces the page with the reason.
  const [error, setError] = useState<string | null>(null);
  // A submitted proposal requires a fresh snapshot even when a poll was in progress.
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let timer: number | undefined;
    let active: AbortController | undefined;
    let ended = false;

    function pause() {
      window.clearTimeout(timer);
      active?.abort();
      active = undefined;
    }

    async function read() {
      if (document.hidden || ended || !token || active) return;
      const controller = new AbortController();
      active = controller;
      const { signal } = controller;
      try {
        const response = await api.guest.view(token, signal);
        const body = await response.json().catch(() => null) as { data?: GuestViewData } | null;
        if (signal.aborted) return;
        if (!response.ok || !body?.data) {
          ended = [401, 403, 404, 410].includes(response.status);
          if (ended) setData(null);
          setError(readApiErrorMessage(body) ?? `无法访问此访客链接 (HTTP ${response.status})`);
          return;
        }
        setData(body.data);
        setError(null);
      } catch {
        if (!signal.aborted) setError('网络异常，无法加载访客会话。');
      } finally {
        if (active === controller) {
          active = undefined;
          if (!ended && !document.hidden) timer = window.setTimeout(read, REFRESH_MS);
        }
      }
    }

    function onVisibilityChange() {
      pause();
      if (!document.hidden) void read();
    }

    document.addEventListener('visibilitychange', onVisibilityChange);
    void read();
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      pause();
    };
  }, [token, revision]);

  return { data, error, refresh: () => setRevision(previous => previous + 1) };
}
