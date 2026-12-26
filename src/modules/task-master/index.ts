import { lazyPanel } from '@/shared/ui/lazyPanel';

// Most page loads never show these, so their code is fetched when they first render.
export const TaskMasterPanel = lazyPanel(() => import('@/modules/task-master/TaskMasterPanel'), props => props.isVisible);
export const NextTaskBanner = lazyPanel(() => import('@/modules/task-master/NextTaskBanner'));
export { TaskMasterProvider, useTaskMaster } from '@/modules/task-master/context/TaskMasterContext';
export { TasksSettingsProvider, useTasksSettings } from '@/modules/task-master/context/TasksSettingsContext';
export { useTaskMasterProjectSync } from '@/modules/task-master/hooks/useTaskMasterProjectSync';
