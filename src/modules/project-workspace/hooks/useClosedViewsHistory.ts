import { useEffect, useRef, useState } from 'react';
import type { NavigateFunction } from 'react-router-dom';

import type { AppTab, Project, ProjectSession } from '@/shared/types';

export type ClosedViewEntry = {
  sessionId: string | null;
  projectId: string | null;
  tab: AppTab;
  title: string;
  closedAt: number;
};

const MAX_CLOSED_VIEWS = 20;

/**
 * Tracks recently left sessions / workspace tabs and binds `Cmd/Ctrl+Shift+T`
 * to reopen the previous session or tab, mirroring browser tab restoration.
 */
export function useClosedViewsHistory({
  selectedProject,
  selectedSession,
  activeTab,
  setActiveTab,
  navigate,
}: {
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  activeTab: AppTab;
  setActiveTab: (tab: AppTab) => void;
  navigate: NavigateFunction;
}) {
  const stackRef = useRef<ClosedViewEntry[]>([]);
  const prevRef = useRef<ClosedViewEntry | null>(null);
  const restoringRef = useRef(false);
  const [reopenNotice, setReopenNotice] = useState<string | null>(null);

  useEffect(() => {
    const current: ClosedViewEntry = {
      sessionId: selectedSession?.id ? String(selectedSession.id) : null,
      projectId: selectedProject?.projectId ?? null,
      tab: activeTab,
      title: String(selectedSession?.summary || selectedProject?.displayName || selectedProject?.name || activeTab),
      closedAt: Date.now(),
    };

    const prev = prevRef.current;
    if (
      prev
      && !restoringRef.current
      && (prev.sessionId !== current.sessionId || prev.tab !== current.tab)
      && (prev.sessionId || prev.tab !== 'chat')
    ) {
      stackRef.current = [
        prev,
        ...stackRef.current.filter(
          (item) => !(item.sessionId === prev.sessionId && item.tab === prev.tab),
        ),
      ].slice(0, MAX_CLOSED_VIEWS);
    }
    restoringRef.current = false;
    prevRef.current = current;
  }, [activeTab, selectedProject?.displayName, selectedProject?.name, selectedProject?.projectId, selectedSession?.id, selectedSession?.summary]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 't') {
        const entry = stackRef.current.shift();
        if (!entry) return;
        event.preventDefault();
        restoringRef.current = true;
        setActiveTab(entry.tab);
        if (entry.sessionId) {
          navigate(`/session/${entry.sessionId}`);
        }
        setReopenNotice(`已恢复视图：${entry.title}`);
        window.setTimeout(() => setReopenNotice(null), 2400);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [navigate, setActiveTab]);

  return { reopenNotice };
}
