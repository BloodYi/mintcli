import { useCallback } from 'react';

import { PROVIDER_PERMISSION_PREFERENCE_KEYS } from '@/shared/constants';
import { readUserPreference } from '@/shared/userSettings';
import type { LLMProvider, PermissionMode, ProjectSession, QueuedSendOptions } from '@/shared/types';

/** What a notification calls the session: its title, or else the start of the message. Used here and by useChatComposerState. */
export const getNotificationSessionSummary = (
  selectedSession: ProjectSession | null,
  fallbackInput: string,
): string | null => {
  const sessionSummary = selectedSession?.summary || selectedSession?.name || selectedSession?.title;
  if (typeof sessionSummary === 'string' && sessionSummary.trim()) {
    const normalized = sessionSummary.replace(/\s+/g, ' ').trim();
    return normalized.length > 80 ? `${normalized.slice(0, 77)}...` : normalized;
  }

  const normalizedFallback = fallbackInput.replace(/\s+/g, ' ').trim();
  if (!normalizedFallback) {
    return null;
  }

  return normalizedFallback.length > 80 ? `${normalizedFallback.slice(0, 77)}...` : normalizedFallback;
};

type UseSendOptionsArgs = {
  connectionId?: string;
  provider: LLMProvider;
  selectedSession: ProjectSession | null;
  currentProviderModel: string;
  currentProviderEffort: string;
  fastMode?: boolean;
  agyUseClaude?: boolean;
  agyArmor?: boolean;
  agyTransam?: boolean;
  agyFast?: boolean;
  permissionMode: PermissionMode | string;
  resolvePermissionModeForProvider: (provider: LLMProvider, requestedMode: PermissionMode | string) => PermissionMode;
};

/** Collects the settings a message is sent with. Used by useChatComposerState. */
export function useSendOptions({
  connectionId,
  provider,
  selectedSession,
  currentProviderModel,
  currentProviderEffort,
  fastMode,
  agyUseClaude,
  agyArmor,
  agyTransam,
  agyFast,
  permissionMode,
  resolvePermissionModeForProvider,
}: UseSendOptionsArgs) {
  // Snapshot of everything `chat.send` needs beyond the text itself. Built at
  // send time for immediate sends and at queue time for queued ones, so a
  // queued message keeps the provider settings it was composed under even if
  // it is later dispatched outside this composer (app-level auto-send).
  const buildSendOptions = useCallback((currentInput: string): QueuedSendOptions => {
    const getToolsSettings = () => readUserPreference(
      PROVIDER_PERMISSION_PREFERENCE_KEYS[provider],
      {
        allowedTools: [],
        disallowedTools: [],
        skipPermissions: false,
      },
    );

    const toolsSettings = getToolsSettings();

    return {
      connectionId,
      model: currentProviderModel,
      effort: currentProviderEffort,
      ...(provider === 'codex' && fastMode !== undefined ? { fastMode } : {}),
      ...(provider === 'antigravity' && agyUseClaude ? { useClaudeAgy: true } : {}),
      ...(provider === 'antigravity' && agyArmor ? { useArmor: true } : {}),
      ...(provider === 'antigravity' && agyTransam ? { useTransam: true } : {}),
      ...(provider === 'antigravity' && agyFast ? { useAgyFast: true } : {}),
      permissionMode: resolvePermissionModeForProvider(provider, permissionMode),
      toolsSettings,
      skipPermissions: toolsSettings?.skipPermissions || false,
      sessionSummary: getNotificationSessionSummary(selectedSession, currentInput),
    };
  }, [
    agyArmor,
    agyFast,
    agyTransam,
    agyUseClaude,
    connectionId,
    fastMode,
    currentProviderEffort,
    currentProviderModel,
    permissionMode,
    provider,
    resolvePermissionModeForProvider,
    selectedSession,
  ]);

  return buildSendOptions;
}
