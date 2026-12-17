import { useCallback, useEffect, useMemo, useState } from 'react';

import { api } from '@/shared/api';
import { extractApiErrorMessage, type ApiErrorPayload } from '@/shared/apiError';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import type { LLMProvider } from '@/shared/types';
import type { ChildPendingApproval, DelegatedTaskRecord } from '@/modules/chat/orchestrator/types';

type UseDelegatedTasksOptions = {
  sessionId: string | null;
  sendMessage: (message: unknown) => void;
};

type TaskUpdateFrame = {
  kind?: string;
  parentSessionId?: string;
  childSessionId?: string;
  task?: DelegatedTaskRecord;
};

type ChildPermissionFrame = {
  kind?: string;
  parentSessionId?: string;
  taskId?: string;
  childSessionId?: string;
  childTitle?: string;
  childProvider?: LLMProvider;
  eventKind?: 'permission_request' | 'permission_resolved' | 'permission_cancelled';
  requestId?: string;
  toolName?: string;
  input?: unknown;
  isQuestion?: boolean;
  parentWoken?: boolean;
  timestamp?: string;
};

export function useDelegatedTasks({ sessionId, sendMessage }: UseDelegatedTasksOptions) {
  const { subscribe } = useWebSocket();
  const [tasks, setTasks] = useState<DelegatedTaskRecord[]>([]);
  const [parentTask, setParentTask] = useState<DelegatedTaskRecord | null>(null);
  const [childApprovals, setChildApprovals] = useState<ChildPendingApproval[]>([]);
  const [loading, setLoading] = useState(false);

  const refresh = useCallback(async () => {
    if (!sessionId) {
      setTasks([]);
      setParentTask(null);
      setChildApprovals([]);
      return;
    }

    setLoading(true);
    try {
      const response = await api.orchestrator.getSessionTasks(sessionId);
      if (!response.ok) {
        return;
      }
      const payload = (await response.json()) as {
        data?: {
          tasks?: DelegatedTaskRecord[];
          parentTask?: DelegatedTaskRecord | null;
          childApprovals?: ChildPendingApproval[];
        };
      };
      setTasks(Array.isArray(payload.data?.tasks) ? payload.data.tasks : []);
      setParentTask(payload.data?.parentTask ?? null);
      setChildApprovals(Array.isArray(payload.data?.childApprovals) ? payload.data.childApprovals : []);
    } catch {
      // Non-fatal in unit tests or offline state.
    } finally {
      setLoading(false);
    }
  }, [sessionId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!sessionId) {
      return undefined;
    }

    return subscribe((rawMessage: unknown) => {
      if (!rawMessage || typeof rawMessage !== 'object') {
        return;
      }
      const frame = rawMessage as TaskUpdateFrame & ChildPermissionFrame;
      if (frame.kind === 'orchestrator_task_updated' && frame.task) {
        const updatedTask = frame.task;
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('mintcli:orchestrator-task-updated', { detail: updatedTask }));
        }
        if (updatedTask.parentSessionId === sessionId) {
          setTasks((previous) => {
            const existingIndex = previous.findIndex((item) => item.id === updatedTask.id);
            if (existingIndex === -1) {
              return [updatedTask, ...previous];
            }
            const next = [...previous];
            next[existingIndex] = updatedTask;
            return next;
          });
          if (updatedTask.status !== 'running' && updatedTask.status !== 'queued') {
            setChildApprovals((previous) => previous.filter((item) => item.taskId !== updatedTask.id));
          }
        }
        if (updatedTask.childSessionId === sessionId) {
          setParentTask(updatedTask);
        }
        return;
      }

      if (frame.kind === 'orchestrator_child_permission' && frame.parentSessionId === sessionId && frame.requestId) {
        if (frame.eventKind === 'permission_request' && frame.toolName && frame.taskId && frame.childSessionId) {
          const approval: ChildPendingApproval = {
            taskId: frame.taskId,
            childSessionId: frame.childSessionId,
            childTitle: frame.childTitle || 'Sub-agent',
            childProvider: frame.childProvider || 'claude',
            requestId: frame.requestId,
            toolName: frame.toolName,
            input: frame.input,
            isQuestion: frame.isQuestion === true || frame.toolName === 'AskUserQuestion',
            parentWoken: frame.parentWoken === true,
            receivedAt: frame.timestamp,
          };
          setChildApprovals((previous) => {
            if (previous.some((item) => item.requestId === approval.requestId)) {
              return previous;
            }
            return [...previous, approval];
          });
        } else if (frame.eventKind === 'permission_resolved' || frame.eventKind === 'permission_cancelled') {
          setChildApprovals((previous) => previous.filter((item) => item.requestId !== frame.requestId));
        }
      }
    });
  }, [sessionId, subscribe]);

  const cancelTask = useCallback(async (taskId: string) => {
    const response = await api.orchestrator.cancelTask(taskId, 'Cancelled by user.');
    if (response.ok) {
      const payload = (await response.json().catch(() => null)) as { data?: { task?: DelegatedTaskRecord } } | null;
      const updatedTask = payload?.data?.task;
      if (updatedTask) {
        setTasks((previous) => previous.map((item) => (item.id === updatedTask.id ? updatedTask : item)));
      }
      setChildApprovals((previous) => previous.filter((item) => item.taskId !== taskId));
    }
  }, []);

  const sendTaskMessage = useCallback(async (taskId: string, message: string) => {
    const response = await api.orchestrator.sendTaskMessage(taskId, message);
    if (!response.ok) {
      const payload = (await response.json().catch(() => null)) as ApiErrorPayload | null;
      throw new Error(extractApiErrorMessage(payload, `HTTP ${response.status}`));
    }
    const payload = (await response.json().catch(() => null)) as { data?: { task?: DelegatedTaskRecord } } | null;
    const updatedTask = payload?.data?.task;
    if (updatedTask) {
      setTasks((previous) => previous.map((item) => (item.id === updatedTask.id ? updatedTask : item)));
    }
  }, []);

  const createTask = useCallback(async (input: {
    provider: LLMProvider;
    connectionId?: string;
    task: string;
    title?: string;
    model?: string;
    role?: string;
    isolation?: 'shared' | 'worktree';
    parentPermissionMode?: string;
  }) => {
    if (!sessionId) {
      throw new Error('请先建立或选择一个会话后再派发子代理。');
    }
    const response = await api.orchestrator.createTask({
      parentSessionId: sessionId,
      parentPermissionMode: input.parentPermissionMode,
      provider: input.provider,
      connectionId: input.connectionId,
      task: input.task,
      title: input.title,
      model: input.model,
      role: input.role,
      isolation: input.isolation,
      mode: 'async',
    });
    const payload = (await response.json().catch(() => null)) as (ApiErrorPayload & {
      data?: { task?: DelegatedTaskRecord };
    }) | null;
    if (!response.ok) {
      throw new Error(extractApiErrorMessage(payload, `HTTP ${response.status}`));
    }
    const created = payload?.data?.task;
    if (created) {
      setTasks((previous) => [created, ...previous.filter((item) => item.id !== created.id)]);
    }
    return created ?? null;
  }, [sessionId]);

  const resolveChildApproval = useCallback((
    requestId: string,
    decision: { allow: boolean; updatedInput?: unknown; message?: string },
  ) => {
    sendMessage({
      type: 'chat.permission-response',
      requestId,
      allow: decision.allow,
      ...(decision.updatedInput !== undefined ? { updatedInput: decision.updatedInput } : {}),
      message: decision.message,
    });
    setChildApprovals((previous) => previous.filter((item) => item.requestId !== requestId));
  }, [sendMessage]);

  const runningCount = useMemo(
    () => tasks.filter((task) => task.status === 'running' || task.status === 'queued').length,
    [tasks],
  );

  return {
    tasks,
    runningCount,
    parentTask,
    childApprovals,
    loading,
    refresh,
    cancelTask,
    sendTaskMessage,
    createTask,
    resolveChildApproval,
  };
}
