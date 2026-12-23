export { WS_OPEN_STATE, connectedClients } from './services/websocket-state.service.js';
export { createWebSocketServer } from './services/websocket-server.service.js';
export { closeAllPtySessions } from './services/shell-websocket.service.js';
export { chatRunRegistry } from './services/chat-run-registry.service.js';
// Consumed by the providers module's sessions watcher, which announces the
// sessions it (re)indexed from disk through the same builder the chat gateway
// uses, so both paths put the identical delta on the wire.
export { broadcastSessionUpserted, broadcastSessionUpsertedBatch } from './services/session-upsert-broadcast.service.js';
// runDetachedChatTurn / queueOrRunDetachedChatTurn: used by scheduled messages
// and cross-provider subagent wake-ups when no browser socket initiated the turn.
export { queueOrRunDetachedChatTurn, runDetachedChatTurn } from './services/chat-websocket.service.js';
// lastTurnSettings: used by the modules that start such turns in an existing session.
export { lastTurnSettings } from './services/turn-settings.service.js';
// abortChatRun: used by providers (recall), orchestrator (cancelled sub-agents)
// and external-mcp (abort tool) to stop a turn exactly as the Stop button does.
export { abortChatRun } from './services/chat-websocket.service.js';
// waitForRunToClose: used by providers (recall) once such a turn has been stopped.
export { waitForRunToClose } from './services/chat-websocket.service.js';
export type { ProviderRuntimeGateway } from './services/chat-websocket.service.js';
