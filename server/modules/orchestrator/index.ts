export { orchestratorService } from './orchestrator.service.js';
export { default as orchestratorRoutes } from './orchestrator.routes.js';
export { default as orchestratorMcpRoutes } from './orchestrator-mcp.routes.js';
export {
  buildDelegatedTaskPrompt,
  buildParentWakeupPrompt,
  buildWorktreeBranchName,
  DEFAULT_ORCHESTRATOR_CONFIG,
  deriveTaskTitle,
  extractAssistantSummaryFromMessages,
  normalizeOrchestratorConfig,
  permissionModeRank,
  resolveChildPermissionMode,
} from './orchestrator-policy.js';
export type {
  DelegatedTaskIsolation,
  DelegatedTaskMode,
  DelegatedTaskRecord,
  DelegatedTaskRole,
  DelegatedTaskStatus,
  OrchestratorConfig,
} from './orchestrator-policy.js';

export async function startOrchestratorMcp(): Promise<void> {
  await import('./orchestrator-mcp.js');
}
