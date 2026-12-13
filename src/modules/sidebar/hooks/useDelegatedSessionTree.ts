import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';

import { api } from '@/shared/api';
import type { SessionTreeRelation } from '@/modules/chat';

type DelegatedTreeSnapshot = {
  relations: SessionTreeRelation[];
  loaded: boolean;
};

let snapshot: DelegatedTreeSnapshot = { relations: [], loaded: false };
let inflight: Promise<void> | null = null;
const listeners = new Set<() => void>();

function emit() {
  listeners.forEach((listener) => listener());
}

function subscribeStore(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): DelegatedTreeSnapshot {
  return snapshot;
}

function upsertRelation(relation: SessionTreeRelation) {
  const existingIndex = snapshot.relations.findIndex((item) => item.taskId === relation.taskId);
  const next = existingIndex === -1
    ? [relation, ...snapshot.relations]
    : snapshot.relations.map((item, idx) => (idx === existingIndex ? relation : item));
  snapshot = { relations: next, loaded: true };
  emit();
}

let eventBound = false;
function bindLiveEvents() {
  if (eventBound || typeof window === 'undefined') return;
  eventBound = true;
  window.addEventListener('mintcli:orchestrator-task-updated', (event: Event) => {
    const detail = (event as CustomEvent<{
      id?: string;
      parentSessionId?: string;
      childSessionId?: string;
      rootSessionId?: string;
      provider?: SessionTreeRelation['provider'];
      model?: string | null;
      role?: SessionTreeRelation['role'];
      title?: string;
      status?: SessionTreeRelation['status'];
      branchName?: string | null;
      createdAt?: string;
    }>).detail;
    if (!detail?.id || !detail.parentSessionId || !detail.childSessionId) return;
    upsertRelation({
      taskId: detail.id,
      parentSessionId: detail.parentSessionId,
      childSessionId: detail.childSessionId,
      rootSessionId: detail.rootSessionId || detail.parentSessionId,
      provider: detail.provider || 'claude',
      model: detail.model ?? null,
      role: detail.role || 'general',
      title: detail.title || 'Sub-agent',
      status: detail.status || 'running',
      branchName: detail.branchName ?? null,
      createdAt: detail.createdAt || new Date().toISOString(),
    });
  });
}

function ensureLoaded() {
  if (snapshot.loaded || inflight) return;
  const fetcher = (api as { orchestrator?: { getRelations?: () => Promise<Response> } }).orchestrator?.getRelations;
  if (typeof fetcher !== 'function') {
    snapshot = { relations: [], loaded: true };
    return;
  }
  inflight = Promise.resolve()
    .then(() => fetcher())
    .then(async (response) => {
      if (!response || !response.ok) return;
      const json = (await response.json()) as { data?: { relations?: SessionTreeRelation[] } };
      snapshot = {
        relations: Array.isArray(json.data?.relations) ? json.data.relations : [],
        loaded: true,
      };
      emit();
    })
    .catch(() => {
      snapshot = { ...snapshot, loaded: true };
    })
    .finally(() => {
      inflight = null;
    });
}

export function resetDelegatedSessionTreeForTests() {
  snapshot = { relations: [], loaded: false };
  inflight = null;
  emit();
}

export function useDelegatedSessionTree() {
  const state = useSyncExternalStore(subscribeStore, getSnapshot, getSnapshot);
  const [expandedParents, setExpandedParents] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    bindLiveEvents();
    ensureLoaded();
  }, []);

  const childrenByParent = useMemo(() => {
    const map = new Map<string, SessionTreeRelation[]>();
    for (const rel of state.relations) {
      const existing = map.get(rel.parentSessionId) ?? [];
      existing.push(rel);
      map.set(rel.parentSessionId, existing);
    }
    return map;
  }, [state.relations]);

  const parentByChild = useMemo(() => {
    const map = new Map<string, SessionTreeRelation>();
    for (const rel of state.relations) {
      if (!map.has(rel.childSessionId)) {
        map.set(rel.childSessionId, rel);
      }
    }
    return map;
  }, [state.relations]);

  const toggleParentExpanded = (parentSessionId: string) => {
    setExpandedParents((prev) => {
      const next = new Set(prev);
      if (next.has(parentSessionId)) {
        next.delete(parentSessionId);
      } else {
        next.add(parentSessionId);
      }
      return next;
    });
  };

  return {
    relations: state.relations,
    childrenByParent,
    parentByChild,
    expandedParents,
    toggleParentExpanded,
  };
}
