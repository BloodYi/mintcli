import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';

import { api } from '@/shared/api';
import { useAuth } from '@/modules/auth';
import { useTasksSettings } from '@/modules/task-master/context/TasksSettingsContext';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import type { Project, ServerEvent, TaskMasterProjectInfo, TaskMasterTask } from '@/shared/types';

type TaskMasterWebSocketMessage = {
  type?: string;
  // Post-migration TaskMaster broadcasts identify projects by `projectId`.
  projectId?: string;
  [key: string]: unknown;
};

type TaskMasterContextValue = {
  currentProject: Project | null;
  /** The selected project's details, or null until they are known. */
  projectTaskMaster: TaskMasterProjectInfo | null;
  /** The details of every project selected so far, by project id. */
  taskMasterByProject: Record<string, TaskMasterProjectInfo>;
  tasks: TaskMasterTask[];
  nextTask: TaskMasterTask | null;
  isLoadingTasks: boolean;
  setCurrentProject: (project: Project | null) => void;
  refreshTasks: () => Promise<void>;
};

const TaskMasterContext = createContext<TaskMasterContextValue | null>(null);

function getNextTask(tasks: TaskMasterTask[]): TaskMasterTask | null {
  return tasks.find((task) => task.status === 'pending' || task.status === 'in-progress') ?? null;
}

export function useTaskMaster() {
  const context = useContext(TaskMasterContext);
  if (!context) {
    throw new Error('useTaskMaster must be used within a TaskMasterProvider');
  }
  return context;
}

/**
 * Mounted by App.tsx; supplies the TaskMaster project and task state that the sidebar module and this
 * module's own components read through useTaskMaster. Asks the server for nothing while tasks are off.
 */
export function TaskMasterProvider({ children }: { children: React.ReactNode }) {
  const { subscribe } = useWebSocket();
  const { user, token, isLoading: isAuthLoading } = useAuth();
  const { tasksEnabled } = useTasksSettings();
  const isActive = Boolean(tasksEnabled && !isAuthLoading && user && token);

  const [currentProject, selectProject] = useState<Project | null>(null);
  // Kept for every project, because the sidebar marks each one it lists.
  const [taskMasterByProject, setTaskMasterByProject] = useState<Record<string, TaskMasterProjectInfo>>({});
  const [tasks, setTasks] = useState<TaskMasterTask[]>([]);
  const [isLoadingTasks, setIsLoadingTasks] = useState(false);

  // Projects are identified by their DB `projectId` everywhere in here.
  const projectId = currentProject?.projectId ?? null;
  const projectIdRef = useRef<string | null>(null);
  const detailsRequestRef = useRef(0);
  const tasksRequestRef = useRef(0);

  useEffect(() => {
    projectIdRef.current = projectId;
  }, [projectId]);

  const loadProjectDetails = useCallback(async (id: string) => {
    if (!isActive) return;
    const request = ++detailsRequestRef.current;
    try {
      const response = await api.projectTaskmaster(id);
      if (!response.ok) {
        throw new Error(`Failed to fetch TaskMaster details: ${response.status}`);
      }
      const { taskmaster } = (await response.json()) as { taskmaster?: TaskMasterProjectInfo };
      // A later request has the newer answer.
      if (taskmaster && request === detailsRequestRef.current) {
        setTaskMasterByProject((previous) => ({ ...previous, [id]: taskmaster }));
      }
    } catch (error) {
      console.error('Failed to load TaskMaster details:', error);
    }
  }, [isActive]);

  /** Selects a project and reads its details. Selecting the same one again re-reads them, for example after setup. */
  const setCurrentProject = useCallback((project: Project | null) => {
    selectProject(project);
    // Project-scoped task data is reset immediately to avoid stale task rendering.
    setTasks([]);
    if (project?.projectId) {
      void loadProjectDetails(project.projectId);
    } else {
      detailsRequestRef.current += 1;
    }
  }, [loadProjectDetails]);

  // For a project that was already open when the user signed in or switched tasks on.
  useEffect(() => {
    if (projectIdRef.current) {
      void loadProjectDetails(projectIdRef.current);
    }
  }, [loadProjectDetails]);

  const refreshTasks = useCallback(async () => {
    if (!projectId || !isActive) {
      setTasks([]);
      return;
    }

    const request = ++tasksRequestRef.current;
    // The user may have moved on to another project while this was loading, or away and back.
    const isWanted = () => request === tasksRequestRef.current && projectIdRef.current === projectId;
    try {
      setIsLoadingTasks(true);
      const response = await api.taskmaster.tasks(projectId);
      const data = (await response.json()) as { tasks?: TaskMasterTask[]; message?: string };
      if (!response.ok) {
        throw new Error(data.message ?? 'Failed to load tasks');
      }
      if (isWanted()) setTasks(Array.isArray(data.tasks) ? data.tasks : []);
    } catch (error) {
      console.error('Failed to load TaskMaster tasks:', error);
      if (isWanted()) setTasks([]);
    } finally {
      if (request === tasksRequestRef.current) setIsLoadingTasks(false);
    }
  }, [isActive, projectId]);

  // Most projects have no TaskMaster folder, and then there are no tasks to ask for.
  const projectTaskMaster = projectId ? taskMasterByProject[projectId] ?? null : null;
  const usesTaskMaster = Boolean(projectTaskMaster?.hasTaskmaster);
  useEffect(() => {
    if (usesTaskMaster) {
      void refreshTasks();
    }
  }, [refreshTasks, usesTaskMaster]);

  useEffect(() => subscribe((event: ServerEvent) => {
    const message = event as TaskMasterWebSocketMessage;
    // News about another project says nothing about the selected one.
    if (!message.projectId || message.projectId !== projectIdRef.current) return;
    if (message.type === 'taskmaster-project-updated') {
      void loadProjectDetails(message.projectId);
    } else if (message.type === 'taskmaster-tasks-updated') {
      void refreshTasks();
    }
  }), [loadProjectDetails, refreshTasks, subscribe]);

  const nextTask = useMemo(() => getNextTask(tasks), [tasks]);

  const contextValue = useMemo<TaskMasterContextValue>(
    () => ({
      currentProject,
      projectTaskMaster,
      taskMasterByProject,
      tasks,
      nextTask,
      isLoadingTasks,
      setCurrentProject,
      refreshTasks,
    }),
    [
      currentProject,
      isLoadingTasks,
      nextTask,
      projectTaskMaster,
      refreshTasks,
      setCurrentProject,
      taskMasterByProject,
      tasks,
    ],
  );

  return <TaskMasterContext.Provider value={contextValue}>{children}</TaskMasterContext.Provider>;
}
