// The HTTP surface for scheduling a message to a session, mounted by the app.
export { default as scheduledMessagesRoutes } from './scheduled-messages.routes.js';

// The timer that sends them, started and stopped with the server.
export {
  initializeScheduledMessageDispatcher,
  closeScheduledMessageDispatcher,
  dispatchQueuedMessagesSoon,
} from './services/scheduled-message-dispatcher.service.js';

export {
  idleCompactionService,
  evaluateIdleCompaction,
} from './services/idle-compaction.service.js';

export {
  usageLimitRecoveryService,
  parseUsageLimitReset,
  validateRecoveryResetTime,
} from './services/usage-limit-recovery.service.js';

// Used by server/index.ts lifecycle hooks, scheduled-message-dispatcher, and tests for cross-window quota auto-continue.
export {
  quotaAutoContinueService,
  inspectQuotaSnapshotForAutoContinue,
  buildAutoContinuePrompt,
  evaluateTurnOutcomeForAutoContinue,
  computeQuotaRetryDelayMs,
  type QuotaAutoContinueState,
  type QuotaAutoContinueStatus,
  type QuotaAutoContinueBlockingWindow,
  type QuotaAutoContinueWindowSummary,
  type QuotaAutoContinueSnapshotSummary,
} from './services/quota-auto-continue.service.js';

export {
  goalLoopService,
  parseGoalSlashCommand,
  type SessionGoalRecord,
  type SessionGoalStatus,
} from './services/goal-loop.service.js';

export {
  restartContinuationService,
  buildRestartContinuationPrompt,
  evaluateRestartContinuationCandidate,
  type RestartContinuationConfig,
  type InterruptedRunRecord,
} from './services/restart-continuation.service.js';

export {
  backgroundCompactionService,
  extractTokenUsageFromBudget,
  buildDeterministicCompactionDigest,
  type BackgroundCompactionConfig,
  type BackgroundCompactionRecord,
} from './services/background-compaction.service.js';
