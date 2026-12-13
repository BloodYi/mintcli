import { useEffect, useRef } from 'react';

import { usePaletteOpsRegister } from '@/modules/command-palette';
import { writeSelectedProvider } from '@/shared/selectedProvider';
import { useProjectEffectsState } from '@/modules/project-workspace/context/ProjectsStateContext';
import type { LLMProvider, ProjectWorkspaceShellProps } from '@/shared/types';

/** Headless controller rendered by ProjectWorkspaceShell to register palette operations and handle service-worker navigation messages. */
export default function ProjectEffects({
  navigate,
}: Pick<ProjectWorkspaceShellProps, 'navigate'>) {
  const {
    projects,
    selectedProject,
    handleProjectSelect,
    openSettings,
    refreshProjectsSilently,
    setActiveTab,
    setSidebarOpen,
  } = useProjectEffectsState();
  const deepLinkProjectHandledRef = useRef(false);

  // Honor `?project=<projectId>&provider=<provider>` from shareable Prompt Deep Links
  // before ChatInterface mounts and consumes `?draft=...`.
  useEffect(() => {
    if (deepLinkProjectHandledRef.current || typeof window === 'undefined') return;
    if (projects.length === 0) return;
    const params = new URLSearchParams(window.location.search);
    const targetProjectId = params.get('project');
    const targetProvider = params.get('provider');
    if (!targetProjectId && !targetProvider) {
      deepLinkProjectHandledRef.current = true;
      return;
    }
    deepLinkProjectHandledRef.current = true;
    if (targetProvider) {
      writeSelectedProvider(targetProvider as LLMProvider);
    }
    if (targetProjectId && selectedProject?.projectId !== targetProjectId) {
      const matched = projects.find((p) => p.projectId === targetProjectId);
      if (matched) {
        handleProjectSelect(matched);
      }
    }
  }, [handleProjectSelect, projects, selectedProject?.projectId]);

  usePaletteOpsRegister({
    openSettings,
    refreshProjects: refreshProjectsSilently,
  });

  useEffect(() => {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
      return undefined;
    }

    const handleServiceWorkerMessage = (event: MessageEvent) => {
      const message = event.data;
      if (!message || message.type !== 'notification:navigate') {
        return;
      }

      if (typeof message.provider === 'string' && message.provider.trim()) {
        writeSelectedProvider(message.provider as LLMProvider);
      }

      setActiveTab('chat');
      setSidebarOpen(false);
      void refreshProjectsSilently();

      if (typeof message.sessionId === 'string' && message.sessionId) {
        navigate(`/session/${message.sessionId}`);
        return;
      }

      navigate('/');
    };

    navigator.serviceWorker.addEventListener('message', handleServiceWorkerMessage);

    return () => {
      navigator.serviceWorker.removeEventListener('message', handleServiceWorkerMessage);
    };
  }, [navigate, refreshProjectsSilently, setActiveTab, setSidebarOpen]);

  return null;
}
