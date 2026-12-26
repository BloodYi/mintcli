import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { Dispatch, ReactNode, SetStateAction } from 'react';

import { api } from '@/shared/api';
import { useAuth } from '@/modules/auth';
import {
  readUserPreference,
  subscribeToUserPreferences,
  writeUserPreference,
} from '@/shared/userSettings';
import type { MCPServerStatus } from '@/shared/types';

/** What the server found when it last looked for TaskMaster, and when that was. */
type TaskMasterInstallation = {
  isInstalled: boolean;
  mcpServer: MCPServerStatus;
  checkedAt: number;
};

type TasksSettingsContextValue = {
  tasksEnabled: boolean;
  setTasksEnabled: Dispatch<SetStateAction<boolean>>;
  /** Null until the server has been asked once. */
  isTaskMasterInstalled: boolean | null;
  mcpServerStatus: MCPServerStatus;
  checkInstallation: () => Promise<void>;
};

/**
 * Tasks are off unless the user turns them on. The feature depends on an
 * external TaskMaster install, so defaulting it on put a Tasks tab and a chat
 * banner in front of everyone who had never heard of it.
 */
const TASKS_ENABLED_DEFAULT = false;

const INSTALLATION_STORAGE_KEY = 'taskmaster-installation';

/**
 * Looking for TaskMaster starts a process on the server, and an install rarely
 * changes, so one that was found is not looked for again on every page load.
 */
const INSTALLATION_MAX_AGE_MS = 24 * 60 * 60_000;

function readStoredInstallation(): TaskMasterInstallation | null {
  try {
    const stored = JSON.parse(localStorage.getItem(INSTALLATION_STORAGE_KEY) ?? 'null') as TaskMasterInstallation | null;
    return typeof stored?.isInstalled === 'boolean' && typeof stored.checkedAt === 'number' ? stored : null;
  } catch {
    return null;
  }
}

function storeInstallation(found: TaskMasterInstallation): void {
  try {
    localStorage.setItem(INSTALLATION_STORAGE_KEY, JSON.stringify(found));
  } catch {
    // The storage is full. The next page load has to look again, nothing more.
  }
}

const TasksSettingsContext = createContext<TasksSettingsContextValue>({
  tasksEnabled: TASKS_ENABLED_DEFAULT,
  setTasksEnabled: () => {},
  isTaskMasterInstalled: null,
  mcpServerStatus: null,
  checkInstallation: async () => {},
});

export const useTasksSettings = () => {
  const context = useContext(TasksSettingsContext);
  if (!context) {
    throw new Error('useTasksSettings must be used within a TasksSettingsProvider');
  }
  return context;
};

/** Mounted by App.tsx; supplies the tasks-enabled preference and TaskMaster installation status that the chat, sidebar, settings and project-workspace modules read through useTasksSettings. */
export const TasksSettingsProvider = ({ children }: { children: ReactNode }) => {
  const { user } = useAuth();
  const [tasksEnabled, setTasksEnabled] = useState<boolean>(
    () => readUserPreference('tasksEnabled', TASKS_ENABLED_DEFAULT),
  );
  // Starts from the last answer, so the Tasks tab is there on the first render.
  const [installation, setInstallation] = useState<TaskMasterInstallation | null>(readStoredInstallation);

  // Only a deliberate toggle is persisted. Persisting from an effect keyed on
  // the state would also fire on mount, writing the default before the user
  // had touched anything.
  const chooseTasksEnabled = useCallback<Dispatch<SetStateAction<boolean>>>((update) => {
    setTasksEnabled((previous) => {
      const next = typeof update === 'function' ? update(previous) : update;
      writeUserPreference('tasksEnabled', next);
      return next;
    });
  }, []);

  // A choice made on another device arrives with the hydrated preferences.
  useEffect(() => subscribeToUserPreferences(() => {
    setTasksEnabled(readUserPreference('tasksEnabled', TASKS_ENABLED_DEFAULT));
  }), []);

  const checkInstallation = useCallback(async () => {
    try {
      const response = await api.taskmaster.installationStatus();
      if (!response.ok) {
        throw new Error(`Installation check failed: ${response.status}`);
      }
      const data = (await response.json()) as {
        installation?: { isInstalled?: boolean };
        mcpServer?: MCPServerStatus;
      };
      const found: TaskMasterInstallation = {
        isInstalled: Boolean(data.installation?.isInstalled),
        mcpServer: data.mcpServer
          ? { hasMCPServer: data.mcpServer.hasMCPServer, isConfigured: data.mcpServer.isConfigured }
          : null,
        checkedAt: Date.now(),
      };
      setInstallation(found);
      storeInstallation(found);
    } catch (error) {
      console.error('Error checking TaskMaster installation:', error);
      // Says nothing about TaskMaster, so it is not stored and does not replace an answer.
      setInstallation((previous) => previous ?? { isInstalled: false, mcpServer: null, checkedAt: 0 });
    }
  }, []);

  const isSignedIn = Boolean(user);
  useEffect(() => {
    if (!isSignedIn || !tasksEnabled) return;
    const known = readStoredInstallation();
    if (known?.isInstalled && Date.now() - known.checkedAt < INSTALLATION_MAX_AGE_MS) return;
    void checkInstallation();
  }, [checkInstallation, isSignedIn, tasksEnabled]);

  // A fresh object here would re-render every consumer on any render of this
  // provider, whether or not the settings moved.
  const contextValue = useMemo<TasksSettingsContextValue>(() => ({
    tasksEnabled,
    setTasksEnabled: chooseTasksEnabled,
    isTaskMasterInstalled: installation?.isInstalled ?? null,
    mcpServerStatus: installation?.mcpServer ?? null,
    checkInstallation,
  }), [checkInstallation, chooseTasksEnabled, installation, tasksEnabled]);

  return (
    <TasksSettingsContext.Provider value={contextValue}>
      {children}
    </TasksSettingsContext.Provider>
  );
};
