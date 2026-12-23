import { sessionsDb } from '@/modules/database/index.js';
import type { AnyRecord } from '@/shared/types.js';

/** How a turn runs, next to the model, effort and Fast choice, which have session columns of their own. */
const ENGINE_SETTINGS = ['connectionId', 'useClaudeAgy', 'useArmor', 'useTransam', 'useAgyFast'];

/** What a turn may do without asking. */
const PERMISSION_SETTINGS = ['permissionMode', 'toolsSettings', 'skipPermissions'];

function pick(options: AnyRecord, keys: string[]): AnyRecord {
  return Object.fromEntries(keys.filter((key) => options[key] !== undefined).map((key) => [key, options[key]]));
}

/** Used by the chat gateway to keep the settings of every turn it dispatches for `lastTurnSettings`. */
export function recordTurnSettings(sessionId: string, options: AnyRecord): void {
  sessionsDb.setSessionRunSettings(sessionId, pick(options, [...ENGINE_SETTINGS, ...PERMISSION_SETTINGS]));
}

/**
 * The settings a session's last turn ran with, as `chat.send` options.
 *
 * Used by the scheduled-messages, orchestrator, github, guest-links and
 * external-mcp modules for turns no composer sends, which would otherwise run
 * on the default account, engine and effort. `permissions` adds what the last
 * turn was allowed to do. Only a turn that carries on the user's own work may
 * take that over, never one whose prompt comes from somebody else.
 */
export function lastTurnSettings(sessionId: string, include: { permissions: boolean }): AnyRecord {
  const session = sessionsDb.getSessionById(sessionId);
  return {
    ...(session?.model ? { model: session.model } : {}),
    ...(session?.effort ? { effort: session.effort } : {}),
    ...pick(
      sessionsDb.getSessionRunSettings(sessionId),
      include.permissions ? [...ENGINE_SETTINGS, ...PERMISSION_SETTINGS] : ENGINE_SETTINGS,
    ),
  };
}
