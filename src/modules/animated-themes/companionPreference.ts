export type CompanionMode = 'dynamic' | 'static' | 'off';

const STORAGE_KEY = 'mintcli-desk-companion-mode';
const EVENT_NAME = 'mintcli:companion-mode-change';

export function readCompanionMode(): CompanionMode {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === 'dynamic' || raw === 'static' || raw === 'off') return raw;
  } catch {
    // Ignore storage access errors in restricted contexts.
  }
  return 'dynamic';
}

export function writeCompanionMode(mode: CompanionMode): void {
  try {
    localStorage.setItem(STORAGE_KEY, mode);
  } catch {
    // Ignore storage write errors.
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent<CompanionMode>(EVENT_NAME, { detail: mode }));
  }
}

export function subscribeCompanionMode(listener: (mode: CompanionMode) => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const handleCustom = (event: Event) => {
    const detail = (event as CustomEvent<CompanionMode>).detail;
    listener(detail ?? readCompanionMode());
  };
  const handleStorage = (event: StorageEvent) => {
    if (event.key === STORAGE_KEY) listener(readCompanionMode());
  };
  window.addEventListener(EVENT_NAME, handleCustom);
  window.addEventListener('storage', handleStorage);
  return () => {
    window.removeEventListener(EVENT_NAME, handleCustom);
    window.removeEventListener('storage', handleStorage);
  };
}
