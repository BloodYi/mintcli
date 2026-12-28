import { createContext } from 'react';

/** WorkspaceHeader owns the memory store. Only the draft recovery list subscribes to edits. */
export function createReplyDraftStore() {
  const values = new Map<string, string>();
  const listeners = new Set<() => void>();
  let revision = 0;
  return {
    values,
    update(key: string, value: string | null) {
      if (value) values.set(key, value);
      else values.delete(key);
      revision++;
      listeners.forEach(listener => listener());
    },
    revision: () => revision,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

/** Shares pending task replies across WorkspaceCenter and SessionDesk without persisting message text. */
export const ReplyDrafts = createContext<ReturnType<typeof createReplyDraftStore> | null>(null);
