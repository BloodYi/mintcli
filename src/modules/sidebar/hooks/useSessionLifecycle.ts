import { useSyncExternalStore } from 'react';

export type SessionLifecycleBucket = 'all' | 'attention' | 'working' | 'active' | 'settled' | 'snoozed';

type LifecycleState = {
  settledIds: string[];
  snoozedUntil: Record<string, number>;
  bucketFilter: SessionLifecycleBucket;
  undoToast: {
    id: string;
    label: string;
    expiresAt: number;
    onUndo: () => void | Promise<void>;
  } | null;
};

const STORAGE_KEY = 'mintcli_session_lifecycle_v1';
const UNDO_TTL_MS = 5_000;

function readInitial(): Omit<LifecycleState, 'undoToast' | 'bucketFilter'> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { settledIds: [], snoozedUntil: {} };
    const parsed = JSON.parse(raw) as Partial<LifecycleState>;
    return {
      settledIds: Array.isArray(parsed.settledIds) ? parsed.settledIds.filter((s) => typeof s === 'string') : [],
      snoozedUntil:
        parsed.snoozedUntil && typeof parsed.snoozedUntil === 'object'
          ? (parsed.snoozedUntil as Record<string, number>)
          : {},
    };
  } catch {
    return { settledIds: [], snoozedUntil: {} };
  }
}

let state: LifecycleState = {
  ...readInitial(),
  bucketFilter: 'all',
  undoToast: null,
};
let undoTimer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();

function emit() {
  listeners.forEach((l) => l());
}

function persist() {
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        settledIds: state.settledIds,
        snoozedUntil: state.snoozedUntil,
      }),
    );
  } catch {
    // ignore storage errors
  }
}

export function pushUndoAction(label: string, onUndo: () => void | Promise<void>): void {
  if (undoTimer) clearTimeout(undoTimer);
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  state = {
    ...state,
    undoToast: {
      id,
      label,
      expiresAt: Date.now() + UNDO_TTL_MS,
      onUndo,
    },
  };
  emit();
  undoTimer = setTimeout(() => {
    if (state.undoToast?.id === id) {
      state = { ...state, undoToast: null };
      emit();
    }
  }, UNDO_TTL_MS);
}

export function dismissUndoToast(): void {
  if (undoTimer) clearTimeout(undoTimer);
  undoTimer = null;
  if (state.undoToast) {
    state = { ...state, undoToast: null };
    emit();
  }
}

export async function triggerUndoToast(): Promise<boolean> {
  const current = state.undoToast;
  if (!current) return false;
  dismissUndoToast();
  await current.onUndo();
  return true;
}

export function setSessionSettled(sessionId: string, settled: boolean, label?: string): void {
  const prevSettled = state.settledIds.includes(sessionId);
  const nextIds = settled
    ? Array.from(new Set([...state.settledIds, sessionId]))
    : state.settledIds.filter((id) => id !== sessionId);
  state = { ...state, settledIds: nextIds };
  persist();
  emit();
  if (settled && !prevSettled) {
    pushUndoAction(label || '已将对话标记为已收尾 (Settled)', () => {
      setSessionSettled(sessionId, false);
    });
  }
}

export function snoozeSession(sessionId: string, durationMs = 60 * 60 * 1000, label?: string): void {
  const prev = state.snoozedUntil[sessionId];
  const next = { ...state.snoozedUntil, [sessionId]: Date.now() + durationMs };
  state = { ...state, snoozedUntil: next };
  persist();
  emit();
  pushUndoAction(label || '已静默对话', () => {
    const restored = { ...state.snoozedUntil };
    if (prev) restored[sessionId] = prev;
    else delete restored[sessionId];
    state = { ...state, snoozedUntil: restored };
    persist();
    emit();
  });
}

export function unsnoozeSession(sessionId: string): void {
  if (!(sessionId in state.snoozedUntil)) return;
  const next = { ...state.snoozedUntil };
  delete next[sessionId];
  state = { ...state, snoozedUntil: next };
  persist();
  emit();
}

export function setLifecycleBucketFilter(bucket: SessionLifecycleBucket): void {
  if (state.bucketFilter === bucket) return;
  state = { ...state, bucketFilter: bucket };
  emit();
}

export function isSessionSnoozed(sessionId: string, now = Date.now()): boolean {
  const until = state.snoozedUntil[sessionId];
  return typeof until === 'number' && until > now;
}

export function isSessionSettled(sessionId: string): boolean {
  return state.settledIds.includes(sessionId);
}

export function useSessionLifecycle() {
  const snap = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    () => state,
    () => state,
  );
  return {
    ...snap,
    setBucketFilter: setLifecycleBucketFilter,
    setSettled: setSessionSettled,
    snooze: snoozeSession,
    unsnooze: unsnoozeSession,
    pushUndo: pushUndoAction,
    triggerUndo: triggerUndoToast,
    dismissUndo: dismissUndoToast,
    isSettled: (id: string) => snap.settledIds.includes(id),
    isSnoozed: (id: string) => {
      const until = snap.snoozedUntil[id];
      return typeof until === 'number' && until > Date.now();
    },
  };
}
