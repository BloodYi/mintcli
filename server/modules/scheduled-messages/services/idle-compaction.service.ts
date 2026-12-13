import { connectionService } from '@/modules/codex-connections/index.js';
import { appConfigDb, sessionsDb } from '@/modules/database/index.js';
import { chatRunRegistry, runDetachedChatTurn } from '@/modules/websocket/index.js';
import type { ProviderRuntimeGateway } from '@/modules/websocket/index.js';
import { usageLimitRecoveryService } from './usage-limit-recovery.service.js';

export const DEFAULT_IDLE_COMPACTION_MIN_TOKENS = 200_000;
export const MIN_ALLOWED_IDLE_COMPACTION_TOKENS = 100_000;
/** Start compacting 2 minutes before prompt cache expires while the cache is still warm. */
export const IDLE_COMPACTION_LEAD_MS = 2 * 60_000;
export const DEFAULT_SUBSCRIPTION_CACHE_TTL_MS = 60 * 60_000;
export const DEFAULT_API_CACHE_TTL_MS = 5 * 60_000;

export type IdleCompactionConfig = {
  /** Opt-in automatic `/compact` before Claude prompt cache expires. Default false for safety. */
  autoCompactEnabled: boolean;
  /** Minimum context tokens before recommending or auto-running compaction. Default 200K. */
  minContextTokens: number;
  /** Estimated prompt cache TTL for Claude subscriptions (default 60 min). */
  subscriptionTtlMinutes: number;
  /** Estimated prompt cache TTL for Claude API key accounts (default 5 min). */
  apiTtlMinutes: number;
};

export type ClaudeCacheObservation = {
  sessionId: string;
  userId: number | null;
  usedTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  isApiKey: boolean;
  lastCommand: string;
  lastTurnWasCompact: boolean;
  lastObservedAt: number;
  completedAt: number | null;
  cacheExpiresAt: number | null;
  lastCompactedCompletedAt: number | null;
};

export type IdleCompactionEvaluation = {
  action: 'none' | 'waiting_window' | 'compact_now' | 'expired_recommend_compact';
  usedTokens: number;
  thresholdTokens: number;
  cacheExpiresAt: string | null;
  remainingMs: number | null;
  autoCompactEnabled: boolean;
};

const CONFIG_KEY = 'idle_compaction_config_v1';
const DEFAULT_CONFIG: IdleCompactionConfig = {
  autoCompactEnabled: false,
  minContextTokens: DEFAULT_IDLE_COMPACTION_MIN_TOKENS,
  subscriptionTtlMinutes: 60,
  apiTtlMinutes: 5,
};

let memoryConfig: IdleCompactionConfig | null = null;
const observations = new Map<string, ClaudeCacheObservation>();
const compactingSessions = new Set<string>();

function normalizeConfig(raw: unknown): IdleCompactionConfig {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
  const minTokens = Number(input.minContextTokens);
  const subMinutes = Number(input.subscriptionTtlMinutes);
  const apiMinutes = Number(input.apiTtlMinutes);
  return {
    autoCompactEnabled: Boolean(input.autoCompactEnabled),
    minContextTokens:
      Number.isFinite(minTokens) && minTokens >= MIN_ALLOWED_IDLE_COMPACTION_TOKENS
        ? Math.min(1_000_000, Math.round(minTokens))
        : DEFAULT_IDLE_COMPACTION_MIN_TOKENS,
    subscriptionTtlMinutes:
      Number.isFinite(subMinutes) && subMinutes >= 5 && subMinutes <= 180
        ? Math.round(subMinutes)
        : 60,
    apiTtlMinutes:
      Number.isFinite(apiMinutes) && apiMinutes >= 2 && apiMinutes <= 60
        ? Math.round(apiMinutes)
        : 5,
  };
}

function readConfig(): IdleCompactionConfig {
  const raw = appConfigDb.get(CONFIG_KEY);
  if (!raw) {
    return memoryConfig ? { ...memoryConfig } : { ...DEFAULT_CONFIG };
  }
  try {
    return normalizeConfig(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

function writeConfig(config: IdleCompactionConfig): void {
  memoryConfig = config;
  try {
    appConfigDb.set(CONFIG_KEY, JSON.stringify(config));
  } catch {
    // Allow isolated tests without SQLite.
  }
}

function isClaudeApiKeyActive(): boolean {
  try {
    return Boolean(connectionService.list().apiSelections?.claude);
  } catch {
    return false;
  }
}

/**
 * Pure decision function adapted from t3code's `idleCompactionWindow`:
 * determines whether an idle Claude session should auto-compact now (while warm),
 * wait for its pre-expiry window, or display a "Compact" chip on return (expired).
 */
export function evaluateIdleCompaction(
  observation: ClaudeCacheObservation | null | undefined,
  config: IdleCompactionConfig,
  guards: {
    nowMs: number;
    isProcessing: boolean;
    hasPendingApprovals: boolean;
    hasBackgroundWork: boolean;
    isArchived: boolean;
    isSnoozed: boolean;
  },
): IdleCompactionEvaluation {
  const thresholdTokens = Math.max(MIN_ALLOWED_IDLE_COMPACTION_TOKENS, config.minContextTokens);
  if (
    !observation
    || guards.isArchived
    || guards.isProcessing
    || guards.hasPendingApprovals
    || guards.hasBackgroundWork
    || guards.isSnoozed
    || observation.completedAt === null
    || observation.lastTurnWasCompact
    || observation.lastCompactedCompletedAt === observation.completedAt
    || observation.usedTokens < thresholdTokens
    || observation.cacheExpiresAt === null
  ) {
    return {
      action: 'none',
      usedTokens: observation?.usedTokens ?? 0,
      thresholdTokens,
      cacheExpiresAt: observation?.cacheExpiresAt ? new Date(observation.cacheExpiresAt).toISOString() : null,
      remainingMs: null,
      autoCompactEnabled: config.autoCompactEnabled,
    };
  }

  const remainingMs = observation.cacheExpiresAt - guards.nowMs;
  const cacheExpiresAt = new Date(observation.cacheExpiresAt).toISOString();

  if (remainingMs <= 0) {
    return {
      action: 'expired_recommend_compact',
      usedTokens: observation.usedTokens,
      thresholdTokens,
      cacheExpiresAt,
      remainingMs: 0,
      autoCompactEnabled: config.autoCompactEnabled,
    };
  }

  if (remainingMs <= IDLE_COMPACTION_LEAD_MS) {
    return {
      action: config.autoCompactEnabled ? 'compact_now' : 'waiting_window',
      usedTokens: observation.usedTokens,
      thresholdTokens,
      cacheExpiresAt,
      remainingMs,
      autoCompactEnabled: config.autoCompactEnabled,
    };
  }

  return {
    action: 'waiting_window',
    usedTokens: observation.usedTokens,
    thresholdTokens,
    cacheExpiresAt,
    remainingMs,
    autoCompactEnabled: config.autoCompactEnabled,
  };
}

export const idleCompactionService = {
  getConfig(): IdleCompactionConfig {
    return readConfig();
  },

  updateConfig(patch: Record<string, unknown>): IdleCompactionConfig {
    const current = readConfig();
    const next = normalizeConfig({ ...current, ...patch });
    writeConfig(next);
    return next;
  },

  recordTurnStart(sessionId: string, input: { userId: number | null; command: string; isApiKey?: boolean }): void {
    const previous = observations.get(sessionId);
    const trimmed = input.command.trim().toLowerCase();
    const lastTurnWasCompact = trimmed === '/compact' || trimmed.startsWith('/compact ');
    observations.set(sessionId, {
      sessionId,
      userId: input.userId ?? previous?.userId ?? null,
      usedTokens: previous?.usedTokens ?? 0,
      cacheCreationTokens: previous?.cacheCreationTokens ?? 0,
      cacheReadTokens: previous?.cacheReadTokens ?? 0,
      isApiKey: input.isApiKey ?? isClaudeApiKeyActive(),
      lastCommand: input.command,
      lastTurnWasCompact,
      lastObservedAt: Date.now(),
      completedAt: null,
      cacheExpiresAt: previous?.cacheExpiresAt ?? null,
      lastCompactedCompletedAt: previous?.lastCompactedCompletedAt ?? null,
    });
  },

  recordTokenBudget(
    sessionId: string,
    budget: { used?: unknown; cacheCreationTokens?: unknown; cacheReadTokens?: unknown },
    nowMs = Date.now(),
  ): void {
    const usedTokens = Number(budget.used) || 0;
    const cacheCreationTokens = Number(budget.cacheCreationTokens) || 0;
    const cacheReadTokens = Number(budget.cacheReadTokens) || 0;
    if (usedTokens <= 0) return;

    const config = readConfig();
    const previous = observations.get(sessionId);
    const isApiKey = previous?.isApiKey ?? isClaudeApiKeyActive();
    const ttlMs = (isApiKey ? config.apiTtlMinutes : config.subscriptionTtlMinutes) * 60_000;

    // A request that created or read prompt cache refreshes the cache window.
    const hasCacheActivity = cacheCreationTokens > 0 || cacheReadTokens > 0;
    const cacheExpiresAt = hasCacheActivity
      ? nowMs + ttlMs
      : (previous?.cacheExpiresAt ?? nowMs + ttlMs);

    observations.set(sessionId, {
      sessionId,
      userId: previous?.userId ?? null,
      usedTokens,
      cacheCreationTokens,
      cacheReadTokens,
      isApiKey,
      lastCommand: previous?.lastCommand ?? '',
      lastTurnWasCompact: previous?.lastTurnWasCompact ?? false,
      lastObservedAt: nowMs,
      completedAt: previous?.completedAt ?? null,
      cacheExpiresAt,
      lastCompactedCompletedAt: previous?.lastCompactedCompletedAt ?? null,
    });
  },

  recordTurnCompleted(sessionId: string, nowMs = Date.now()): void {
    const existing = observations.get(sessionId);
    if (!existing) return;
    existing.completedAt = nowMs;
  },

  getSessionHint(
    sessionId: string,
    runtime: Pick<ProviderRuntimeGateway, 'hasBackgroundWork' | 'getPendingApprovalsForSession'>,
    nowMs = Date.now(),
  ): IdleCompactionEvaluation {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session || session.provider !== 'claude') {
      const config = readConfig();
      return {
        action: 'none',
        usedTokens: 0,
        thresholdTokens: config.minContextTokens,
        cacheExpiresAt: null,
        remainingMs: null,
        autoCompactEnabled: config.autoCompactEnabled,
      };
    }

    const obs = observations.get(sessionId);
    return evaluateIdleCompaction(obs, readConfig(), {
      nowMs,
      isProcessing: chatRunRegistry.isProcessing(sessionId),
      hasPendingApprovals: runtime.getPendingApprovalsForSession(sessionId).length > 0,
      hasBackgroundWork: runtime.hasBackgroundWork(sessionId),
      isArchived: Boolean(session.isArchived),
      isSnoozed: usageLimitRecoveryService.isSessionSnoozed(sessionId, nowMs),
    });
  },

  async dispatchDueIdleCompactions(
    runtime: ProviderRuntimeGateway,
    nowMs = Date.now(),
  ): Promise<number> {
    const config = readConfig();
    if (!config.autoCompactEnabled || !runtime.hasRuntime('claude')) {
      return 0;
    }

    let triggered = 0;
    for (const [sessionId, observation] of observations.entries()) {
      if (compactingSessions.has(sessionId)) continue;
      const session = sessionsDb.getSessionById(sessionId);
      if (!session || session.provider !== 'claude' || session.isArchived) {
        observations.delete(sessionId);
        continue;
      }

      const decision = evaluateIdleCompaction(observation, config, {
        nowMs,
        isProcessing: chatRunRegistry.isProcessing(sessionId),
        hasPendingApprovals: runtime.getPendingApprovalsForSession(sessionId).length > 0,
        hasBackgroundWork: runtime.hasBackgroundWork(sessionId),
        isArchived: Boolean(session.isArchived),
        isSnoozed: usageLimitRecoveryService.isSessionSnoozed(sessionId, nowMs),
      });

      if (decision.action !== 'compact_now') continue;

      const completedStamp = observation.completedAt;
      observation.lastCompactedCompletedAt = completedStamp;
      compactingSessions.add(sessionId);
      triggered += 1;

      try {
        await runDetachedChatTurn(
          {
            sessionId,
            userId: observation.userId,
            content: '/compact',
            options: {
              ...(session.model ? { model: session.model } : {}),
              ...(session.effort ? { effort: session.effort } : {}),
              idleCompaction: true,
            },
            interruptActiveRun: false,
          },
          { runtime },
        );
      } catch (error) {
        console.warn('[IdleCompaction] Auto-compact skipped due to error:', sessionId, error);
      } finally {
        compactingSessions.delete(sessionId);
      }
    }

    return triggered;
  },

  resetForTests(): void {
    memoryConfig = null;
    observations.clear();
    compactingSessions.clear();
  },
};
