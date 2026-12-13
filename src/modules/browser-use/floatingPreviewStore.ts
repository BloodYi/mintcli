import { useSyncExternalStore } from 'react';

type FloatingPreviewState = {
  open: boolean;
  sessionId: string | null;
};

let state: FloatingPreviewState = { open: false, sessionId: null };
const listeners = new Set<() => void>();

function emit() {
  listeners.forEach((l) => l());
}

export function openFloatingBrowserPreview(sessionId: string) {
  state = { open: true, sessionId };
  emit();
}

export function closeFloatingBrowserPreview() {
  state = { open: false, sessionId: null };
  emit();
}

export function useFloatingBrowserPreview() {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    () => state,
    () => state,
  );
}
