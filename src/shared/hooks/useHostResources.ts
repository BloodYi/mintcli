import { useCallback, useEffect, useSyncExternalStore } from 'react';

import { api } from '@/shared/api';

export type HostPressureLevel = 'normal' | 'elevated' | 'critical';

export type HostAttributedProcess = {
  pid: number;
  name: string;
  command: string;
  rssMb: number;
  cwd: string | null;
  projectName: string | null;
  projectPath: string | null;
  killable: boolean;
};

export type HostResourcesSnapshot = {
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

let store: StoreState = { snapshot: null, loading: false, error: null };
const listeners = new Set<() => void>();
let subscriberCount = 0;
let pollTimer: number | null = null;
let inflight: Promise<void> | null = null;

function emit() {
  listeners.forEach((listener) => listener());
}

export async function refreshHostResources(): Promise<void> {
  if (inflight) return inflight;
  store = { ...store, loading: true };
  emit();
  inflight = (async () => {
    try {
      const res = await api.system.hostResources();
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const json = (await res.json()) as { data?: HostResourcesSnapshot };
      if (json.data) {
        store = { snapshot: json.data, loading: false, error: null };
      } else {
        store = { ...store, loading: false };
      }
    } catch (err) {
      store = {
        ...store,
        loading: false,
        error: err instanceof Error ? err.message : 'Failed to load host resources',
      };
    } finally {
      inflight = null;
      emit();
    }
  })();
  return inflight;
}

function startPollingIfNeeded() {
  if (typeof window === 'undefined' || pollTimer !== null) return;
  void refreshHostResources();
  pollTimer = window.setInterval(() => {
    if (document.visibilityState !== 'hidden') {
      void refreshHostResources();
    }
  }, POLL_INTERVAL_MS);
}

function stopPollingIfUnused() {
  if (subscriberCount <= 0 && pollTimer !== null && typeof window !== 'undefined') {
    window.clearInterval(pollTimer);
    pollTimer = null;
  }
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

export function useHostResources(enabled = true) {
  const snap = useSyncExternalStore(
    subscribeHostResources,
    getHostResourcesSnapshot,
    getHostResourcesSnapshot,
  );

  useEffect(() => {
    if (!enabled) return undefined;
    subscriberCount += 1;
    startPollingIfNeeded();
    return () => {
      subscriberCount = Math.max(0, subscriberCount - 1);
      stopPollingIfUnused();
    };
  }, [enabled]);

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
