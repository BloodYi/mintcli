// Token Monitor reads aggregate OpenCode usage through the provider's native database adapter.
export { providerTokenUsageService } from './services/provider-token-usage.service.js';
export { sessionSynchronizerService } from './services/session-synchronizer.service.js';
export { providerSkillsService } from './services/skills.service.js';
export { providerMcpService } from './services/mcp.service.js';
// Used by WebSocket dispatch and Token Monitor's user-triggered update conversation.
export { providerRuntimeService } from './services/provider-runtime.service.js';

// providerModelsService: used by Commands to list models and resolve the active session model.
export { providerModelsService } from './services/provider-models.service.js';

// sessionsService: Token Monitor also uses it to allocate a dedicated update conversation.
// Used by the websocket module's chat gateway to resolve an
// edited message's resume point, which only the providers module can read.
export { sessionsService } from './services/sessions.service.js';

export { initializeSessionsWatcher } from './services/sessions-watcher.service.js';
export { closeSessionsWatcher } from './services/sessions-watcher.service.js';

// providerAuthService: used by Agent Connections to inspect the native Cursor and OpenCode identities.
export { providerAuthService } from './services/provider-auth.service.js';

// providerCapabilitiesService: used by Orchestrator to inspect permission modes and effort capabilities per provider.
export { providerCapabilitiesService } from './services/provider-capabilities.service.js';
