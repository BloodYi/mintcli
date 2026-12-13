import { createContext, useContext } from 'react';

import type { DelegatedTaskRecord } from '@/modules/chat/orchestrator/types';

export type DelegatedTasksContextValue = {
  tasks: DelegatedTaskRecord[];
  onOpenSession?: (sessionId: string) => void;
  onCancelTask?: (taskId: string) => Promise<void>;
};

export const DelegatedTasksContext = createContext<DelegatedTasksContextValue>({
  tasks: [],
});

export function useDelegatedTasksContext(): DelegatedTasksContextValue {
  return useContext(DelegatedTasksContext);
}
