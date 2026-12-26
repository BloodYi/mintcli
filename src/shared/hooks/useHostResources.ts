import { useCallback, useEffect, useSyncExternalStore } from 'react';

import { api } from '@/shared/api';

type HostPressureLevel = 'normal' | 'elevated' | 'critical';

type HostAttributedProcess = {
  pid: number;
  name: string;
  command: string;
  rssMb: number;
  cwd: string | null;
  projectName: string | null;
  projectPath: string | null;
  killable: boolean;
};

type HostResourcesSnapshot = {
  timestamp: string;
  hostname: string;
  platform: string;
  uptimeSec: number;
  cpu: {
    cores: number;
    load1m: number;
    load5m: number;
    load15m: number;
    usagePercent: number;
  };
  memory: {
    totalMb: number;
    usedMb: number;
    availableMb: number;
    usedPercent: number;
  };
  disk: {
    path: string;
    totalGb: number;
    usedGb: number;
    freeGb: number;
    usedPercent: number;
  } | null;
  pressure: HostPressureLevel;
  warnings: string[];
  topProcesses: HostAttributedProcess[];
};

type StoreState = {
  snapshot: HostResourcesSnapshot | null;
  loading: boolean;
  error: string | null;
};

const POLL_INTERVAL_MS = 15_000;

// The sidebar, the header's tools menu and its resource panel share a single request and timer. Only an open panel needs command lines.
let store: StoreState = { snapshot: null, loading: false, error: null };
const listeners = new Set<() => void>();
let subscriberCount = 0;
let detailsCount = 0;
let pollTimer: number | null = null;
let inflight: { controller: AbortController; detailed: boolean; done: Promise<void> } | null = null;

function publish(next: StoreState) {
  store = next;
  listeners.forEach(listener => listener());
}

function cancelRequest() {
  inflight?.controller.abort();
  inflight = null;
}

function refreshHostResources(): Promise<void> {
  const detailed = detailsCount > 0;
  if (inflight?.detailed === detailed) return inflight.done;
  cancelRequest();
  const controller = new AbortController();
  const { signal } = controller;

  const done = (async () => {
    try {
      const res = await api.system.hostResources({ signal }, !detailed);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as { data?: HostResourcesSnapshot };
      if (!json.data) throw new Error('Empty host resources response');
      if (signal.aborted) return;
      // Also discard process details sent by an older server when only the summary was requested.
      const snapshot = detailed ? json.data : { ...json.data, topProcesses: [] };
      publish({ snapshot, loading: false, error: null });
    } catch (error) {
      if (!signal.aborted) publish({
        ...store, loading: false,
        error: error instanceof Error ? error.message : 'Failed to load host resources',
      });
    }
  })().finally(() => {
    if (inflight?.controller === controller) inflight = null;
  });
  inflight = { controller, detailed, done };
  publish({ ...store, loading: true });
  return done;
}

function updatePolling() {
  if (pollTimer !== null) window.clearInterval(pollTimer);
  pollTimer = null;
  if (document.hidden || !subscriberCount) {
    cancelRequest();
    // Closing a workspace must not carry a previous user's process list into the next one.
    if (!subscriberCount) publish({ snapshot: null, loading: false, error: null });
    else if (store.loading) publish({ ...store, loading: false });
    return;
  }
  void refreshHostResources();
  pollTimer = window.setInterval(() => { void refreshHostResources(); }, POLL_INTERVAL_MS);
}

function subscribeHostResources(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getHostResourcesSnapshot(): StoreState {
  return store;
}

/** Used by the sidebar pressure warning and by the workspace header's tools menu and resource panel. Only visible details request a process scan. */
export function useHostResources({ includeProcesses = false } = {}) {
  const snap = useSyncExternalStore(subscribeHostResources, getHostResourcesSnapshot, getHostResourcesSnapshot);

  useEffect(() => {
    if (++subscriberCount === 1) {
      document.addEventListener('visibilitychange', updatePolling);
      updatePolling();
    }
    return () => {
      if (--subscriberCount === 0) {
        document.removeEventListener('visibilitychange', updatePolling);
        updatePolling();
      }
    };
  }, []);

  useEffect(() => {
    if (!includeProcesses) return;
    if (++detailsCount === 1 && !document.hidden) void refreshHostResources();
    return () => {
      if (--detailsCount !== 0) return;
      if (inflight?.detailed) cancelRequest();
      if (store.snapshot) publish({ ...store, snapshot: { ...store.snapshot, topProcesses: [] }, loading: false });
      else if (subscriberCount && !document.hidden) void refreshHostResources();
    };
  }, [includeProcesses]);

  const killProcess = useCallback(async (pid: number): Promise<{ ok: boolean; error?: string }> => {
    try {
      const res = await api.system.killPid(pid);
      if (!res.ok) {
        const json = (await res.json().catch(() => null)) as { error?: { message?: string } | string } | null;
        const msg = typeof json?.error === 'string' ? json.error : json?.error?.message;
        return { ok: false, error: msg || `HTTP ${res.status}` };
      }
      await refreshHostResources();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : '终止进程失败' };
    }
  }, []);

  return {
    snapshot: snap.snapshot,
    loading: snap.loading,
    error: snap.error,
    refresh: refreshHostResources,
    killProcess,
  };
}
