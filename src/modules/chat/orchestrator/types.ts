import type { LLMProvider } from '@/shared/types';

export type DelegatedTaskRole =
  | 'general'
  | 'implementation'
  | 'research'
  | 'review'
  | 'design'
  | 'test';

export type DelegatedTaskIsolation = 'shared' | 'worktree';
export type DelegatedTaskMode = 'async' | 'wait';
export type DelegatedTaskStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export type DelegatedTaskRecord = {
  id: string;
  parentSessionId: string;
  childSessionId: string;
  rootSessionId: string;
  provider: LLMProvider;
  connectionId?: string | null;
  connectionName?: string | null;
  model: string | null;
  effort: string | null;
  role: DelegatedTaskRole;
  title: string;
  taskPrompt: string;
  isolation: DelegatedTaskIsolation;
  worktreePath: string | null;
  branchName: string | null;
  permissionMode: string;
  mode: DelegatedTaskMode;
  status: DelegatedTaskStatus;
  depth: number;
  resultSummary: string | null;
  error: string | null;
  wakeupSent: boolean;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
};

export type ChildPendingApproval = {
  taskId: string;
  childSessionId: string;
  childTitle: string;
  childProvider: LLMProvider;
  requestId: string;
  toolName: string;
  input: unknown;
  isQuestion?: boolean;
  parentWoken?: boolean;
  receivedAt?: string;
};

export type SessionTreeRelation = {
  taskId: string;
  parentSessionId: string;
  childSessionId: string;
  rootSessionId: string;
  provider: LLMProvider;
  connectionId?: string | null;
  connectionName?: string | null;
  model: string | null;
  role: DelegatedTaskRole;
  title: string;
  status: DelegatedTaskStatus;
  branchName: string | null;
  createdAt: string;
};

export type OrchestratorConfig = {
  enabled: boolean;
  maxConcurrencyPerParent: number;
  maxDepth: number;
  defaultWaitTimeoutSec: number;
  autoCleanupWorktrees: boolean;
  autoWakeParentOnQuestion: boolean;
};

export type OrchestratorProviderCapability = {
  provider: LLMProvider;
  installed: boolean;
  authenticated: boolean;
  defaultModel: string | null;
  models: Array<{ value: string; label: string }>;
  permissionModes: string[];
  supportsEffort: boolean;
  effortLevels: string[];
};

export type OrchestratorApiConnectionSummary = {
  id: string;
  connectionId: string;
  name: string;
  agent: 'codex' | 'claude' | 'antigravity' | 'chat';
  provider: LLMProvider;
  protocol: string;
  baseUrl: string;
  defaultModel: string | null;
  authorized: boolean;
  supportsTools: boolean;
};

export type OrchestratorCapabilities = {
  enabled: boolean;
  limits: {
    maxConcurrencyPerParent: number;
    maxDepth: number;
    currentDepth: number;
    canDelegate: boolean;
    defaultWaitTimeoutSec: number;
  };
  providers: OrchestratorProviderCapability[];
  apiConnections?: OrchestratorApiConnectionSummary[];
};
