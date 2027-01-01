// agentConnectionsRoutes: used by the server entrypoint to mount the account list and account management endpoints.
export { agentConnectionsRoutes } from './connections.routes.js';
// agentConnectionsService / assertAccountOverageAllowed / resolveCanonicalConnectionIdForTurn:
// used by runtime dispatchers, Agent API routes, and scheduled-messages auto-continue for CLI balance slots, guards, and active account resolution.
export {
  agentConnectionsService,
  quotaAutoStart,
  assertAccountOverageAllowed,
  resolveCanonicalConnectionIdForTurn,
} from './connections.service.js';
// warmCliAccounts: used by the server entrypoint after startup, while nobody is waiting for the account list yet.
export { warmCliAccounts } from './cli-accounts.service.js';
