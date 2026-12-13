import { useSyncExternalStore } from 'react';

export type PromptStashEntry = {
  id: string;
  prompt: string;
  createdAt: string;
  projectId?: string;
  projectName?: string;
};

export const PROMPT_STASH_STORAGE_KEY = 'mintcli:prompt-stash:v1';
export const MAX_PROMPT_STASH_ENTRIES = 50;

const EMPTY_ENTRIES: PromptStashEntry[] = [];
type Listener = () => void;
const listeners = new Set<Listener>();

let cachedEntries: PromptStashEntry[] = readEntriesFromStorage();

function readEntriesFromStorage(): PromptStashEntry[] {
  if (typeof window === 'undefined') return EMPTY_ENTRIES;
  try {
    const raw = window.localStorage.getItem(PROMPT_STASH_STORAGE_KEY);
    if (!raw) return EMPTY_ENTRIES;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return EMPTY_ENTRIES;
    return parsed.filter(
      (item): item is PromptStashEntry =>
        Boolean(item)
        && typeof item === 'object'
        && typeof item.id === 'string'
        && typeof item.prompt === 'string'
        && typeof item.createdAt === 'string',
    );
  } catch {
    return EMPTY_ENTRIES;
  }
}

function writeEntries(next: PromptStashEntry[]): boolean {
  cachedEntries = next;
  let persisted = true;
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(PROMPT_STASH_STORAGE_KEY, JSON.stringify(next));
    } catch {
      persisted = false;
    }
  }
  listeners.forEach((listener) => listener());
  return persisted;
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key !== PROMPT_STASH_STORAGE_KEY && event.key !== null) return;
    cachedEntries = readEntriesFromStorage();
    listeners.forEach((listener) => listener());
  });
}

export function subscribePromptStash(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getPromptStashEntries(): PromptStashEntry[] {
  return cachedEntries;
}

export function stashPromptText(input: {
  prompt: string;
  projectId?: string;
  projectName?: string;
}): { ok: boolean; entry?: PromptStashEntry; full?: boolean } {
  const prompt = input.prompt.trim();
  if (!prompt) return { ok: false };

  const current = readEntriesFromStorage();
  if (current.length >= MAX_PROMPT_STASH_ENTRIES) {
    return { ok: false, full: true };
  }

  const entry: PromptStashEntry = {
    id: `stash-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    prompt: input.prompt,
    createdAt: new Date().toISOString(),
    ...(input.projectId ? { projectId: input.projectId } : {}),
    ...(input.projectName ? { projectName: input.projectName } : {}),
  };

  const written = writeEntries([entry, ...current]);
  return { ok: written, entry };
}

export function popPromptStashEntry(entryId: string): PromptStashEntry | null {
  const current = readEntriesFromStorage();
  const found = current.find((item) => item.id === entryId) ?? null;
  if (!found) return null;
  writeEntries(current.filter((item) => item.id !== entryId));
  return found;
}

export function deletePromptStashEntry(entryId: string): void {
  const current = readEntriesFromStorage();
  writeEntries(current.filter((item) => item.id !== entryId));
}

export function usePromptStashEntries(): PromptStashEntry[] {
  return useSyncExternalStore(
    subscribePromptStash,
    getPromptStashEntries,
    () => EMPTY_ENTRIES,
  );
}

export function resetPromptStashForTests(): void {
  writeEntries([]);
}
