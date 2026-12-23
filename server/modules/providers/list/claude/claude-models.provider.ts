import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';

import { claudeAccounts } from '@/modules/claude-accounts/index.js';
import { sessionsDb } from '@/modules/database/index.js';
import { connectionService } from '@/modules/codex-connections/index.js';
import { resolveManagedCli } from '@/shared/index.js';
import type { IProviderModels } from '@/shared/interfaces.js';
import type {
  ProviderCurrentActiveModel,
  ProviderModelOption,
  ProviderModelsDefinition,
} from '@/shared/types.js';
import {
  buildDefaultProviderCurrentActiveModel,
  isPlaceholderProviderModel,
  stripAnsiSequences,
} from '@/shared/utils.js';

/**
 * Ultracode is not one of the SDK's reasoning-effort levels. Selecting it runs the turn at
 * `xhigh` effort with standing dynamic-workflow orchestration, which the Claude runtime
 * translates into the session-scoped `ultracode` setting. It is therefore only offered on
 * models this catalog already marks as xhigh-capable.
 */
export const CLAUDE_ULTRACODE_EFFORT = 'ultracode';

const ULTRACODE_EFFORT_OPTION = {
  value: CLAUDE_ULTRACODE_EFFORT,
  description: 'Highest effort plus standing workflow orchestration.',
};

const FULL_EFFORT_WITH_ULTRACODE = {
  default: 'medium',
  values: [
    { value: 'low' },
    { value: 'medium' },
    { value: 'high' },
    { value: 'xhigh' },
    { value: 'max' },
    ULTRACODE_EFFORT_OPTION,
  ],
};

const FOUR_LEVEL_EFFORT = {
  default: 'medium',
  values: [
    { value: 'low' },
    { value: 'medium' },
    { value: 'high' },
    { value: 'max' },
  ],
};

export const CLAUDE_PREDEFINED_MODELS: ProviderModelsDefinition = {
  OPTIONS: [
    {
      value: 'default',
      label: 'Default (recommended)',
      description: 'Opus 5.6 · Best for everyday, complex tasks',
      effort: FULL_EFFORT_WITH_ULTRACODE,
    },
    {
      value: 'opus',
      label: 'Opus 5.6',
      description: 'For complex work and everyday tasks',
      effort: FULL_EFFORT_WITH_ULTRACODE,
    },
    {
      value: 'sonnet',
      label: 'Sonnet 5.6',
      description: 'Most efficient for simpler tasks',
      effort: FULL_EFFORT_WITH_ULTRACODE,
    },
    {
      value: 'fable',
      label: 'Fable 5.2',
      description: 'For your toughest challenges',
      effort: FULL_EFFORT_WITH_ULTRACODE,
    },
    {
      value: 'haiku',
      label: 'Haiku 5.5',
      description: 'Fastest for quick answers',
      effort: FULL_EFFORT_WITH_ULTRACODE,
    },
    {
      value: 'claude-fable-5-1',
      label: 'Fable 5.1',
      description: 'Most capable for your hardest and longest-running tasks',
      effort: FULL_EFFORT_WITH_ULTRACODE,
    },
    {
      value: 'claude-haiku-4-5-20251001',
      label: 'Haiku 4.5',
      description: 'Fastest for quick answers',
    },
    {
      value: 'claude-sonnet-5',
      label: 'Sonnet 5',
      description: 'Efficient for routine tasks',
      effort: FULL_EFFORT_WITH_ULTRACODE,
    },
    {
      value: 'claude-opus-5',
      label: 'Opus 5',
      description: 'Best for everyday, complex tasks',
      effort: FULL_EFFORT_WITH_ULTRACODE,
    },
    {
      value: 'claude-fable-5',
      label: 'Fable 5',
      description: 'Most capable for your hardest and longest-running tasks',
      effort: FULL_EFFORT_WITH_ULTRACODE,
    },
    {
      value: 'claude-opus-4-8',
      label: 'Opus 4.8',
      description: 'Best for everyday, complex tasks',
      effort: FULL_EFFORT_WITH_ULTRACODE,
    },
    {
      value: 'claude-opus-4-7',
      label: 'Opus 4.7',
      description: 'Best for everyday, complex tasks',
      effort: FULL_EFFORT_WITH_ULTRACODE,
    },
    {
      value: 'claude-opus-4-6',
      label: 'Opus 4.6',
      description: 'Best for everyday, complex tasks',
      effort: FOUR_LEVEL_EFFORT,
    },
    {
      value: 'claude-sonnet-4-6',
      label: 'Sonnet 4.6',
      description: 'Efficient for routine tasks',
      effort: FOUR_LEVEL_EFFORT,
    },
  ],
  DEFAULT: 'default',
};

export type ClaudeSdkModelInfo = {
  value?: string;
  displayName?: string;
  description?: string;
  supportsEffort?: boolean;
  supportedEffortLevels?: string[];
};

const LIVE_MODELS_TTL_MS = 5 * 60 * 1000;
const LIVE_MODELS_TIMEOUT_MS = 10_000;
const liveModelsCache = new Map<string, { fetchedAt: number; catalog: ProviderModelsDefinition }>();
const liveModelsJobs = new Map<string, Promise<ProviderModelsDefinition>>();

export function buildClaudeModelsDefinition(
  supportedModels: readonly ClaudeSdkModelInfo[],
): ProviderModelsDefinition {
  const options: ProviderModelOption[] = [];
  const seen = new Set<string>();
  for (const item of supportedModels) {
    const value = typeof item?.value === 'string' ? item.value.trim() : '';
    if (!value || seen.has(value)) continue;
    seen.add(value);
    const label = typeof item.displayName === 'string' && item.displayName.trim()
      ? item.displayName.trim()
      : value;
    const description = typeof item.description === 'string' && item.description.trim()
      ? item.description.trim()
      : undefined;
    const levels = item.supportsEffort && Array.isArray(item.supportedEffortLevels)
      ? item.supportedEffortLevels
        .map((level) => (typeof level === 'string' ? level.trim().toLowerCase() : ''))
        .filter(Boolean)
      : [];
    const option: ProviderModelOption = {
      value,
      label,
      ...(description ? { description } : {}),
    };
    if (levels.length > 0) {
      const effortValues = levels.map((level) => ({ value: level }));
      if (levels.includes('xhigh')) {
        effortValues.push(ULTRACODE_EFFORT_OPTION);
      }
      const defaultEffort = levels.includes('medium')
        ? 'medium'
        : levels.includes('high')
          ? 'high'
          : levels[0];
      option.effort = {
        default: defaultEffort,
        values: effortValues,
      };
    }
    options.push(option);
  }
  if (options.length === 0) {
    return CLAUDE_PREDEFINED_MODELS;
  }
  const defaultValue = options.some((opt) => opt.value === 'default')
    ? 'default'
    : options[0].value;
  return {
    ACCOUNT_SCOPED: true,
    OPTIONS: options,
    DEFAULT: defaultValue,
  };
}

async function fetchLiveClaudeModels(accountId: string, env: Record<string, string>): Promise<ProviderModelsDefinition> {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'claude-models-'));
  let queryInstance: ReturnType<typeof query> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  // Only the CLI's own list is wanted. Even an empty string is a message, and
  // the CLI sent it to the default model, with its whole system prompt and
  // tools, every time the list was read. This input ends without a message.
  let endInput = () => {};
  const inputEnded = new Promise<IteratorResult<never>>((resolve) => {
    endInput = () => resolve({ done: true, value: undefined });
  });
  try {
    const cliPath = process.env.CLAUDE_CLI_PATH || resolveManagedCli('claude') || undefined;
    queryInstance = query({
      prompt: { [Symbol.asyncIterator]: () => ({ next: () => inputEnded }) },
      options: {
        cwd: tmpDir,
        persistSession: false,
        ...(cliPath ? { pathToClaudeCodeExecutable: cliPath } : {}),
        env,
      },
    });
    const supportedModels = await Promise.race([
      queryInstance.supportedModels(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Claude supportedModels timed out')), LIVE_MODELS_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
    return buildClaudeModelsDefinition(supportedModels as ClaudeSdkModelInfo[]);
  } finally {
    if (timer) clearTimeout(timer);
    endInput();
    try { queryInstance?.close(); } catch { /* Already closed. */ }
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

export const findClaudeModelOption = (model: string | undefined | null): ProviderModelOption | null => {
  const normalizedModel = typeof model === 'string' ? model.trim() : '';
  if (!normalizedModel) {
    return null;
  }

  return CLAUDE_PREDEFINED_MODELS.OPTIONS.find((option) => option.value === normalizedModel) ?? null;
};
type ClaudeInitEvent = {
  sessionId?: string;
  session_id?: string;
  type?: string;
  subtype?: string;
  model?: string;
  message?: {
    content?: unknown;
    model?: string;
  };
};

/** Exported for tests. */
export const extractClaudeEventModel = (event: ClaudeInitEvent, sessionId: string): string | null => {
  const eventSessionId = event.sessionId ?? event.session_id;
  if (eventSessionId && eventSessionId !== sessionId) {
    return null;
  }

  const contentModel = extractClaudeModelFromMessageContent(event.message?.content);
  if (contentModel) {
    return contentModel;
  }

  const directModel = event.model?.trim();
  if (directModel && !isPlaceholderProviderModel(directModel)) {
    return directModel;
  }

  const messageModel = event.message?.model?.trim();
  return messageModel && !isPlaceholderProviderModel(messageModel) ? messageModel : null;
};

const extractTaggedContent = (content: string, tagName: string): string | null => {
  const escapedTagName = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`<${escapedTagName}>([\\s\\S]*?)<\\/${escapedTagName}>`).exec(content);
  return match ? match[1] : null;
};

const extractClaudeModelFromTextContent = (content: string): string | null => {
  const localCommandStdout = extractTaggedContent(content, 'local-command-stdout');
  if (localCommandStdout !== null) {
    const cleanedStdout = stripAnsiSequences(localCommandStdout).replace(/\s+/g, ' ').trim();
    const changedModel = /(?:set|changed|switched)\s+model\s+to\s+(.+?)\.?$/i.exec(cleanedStdout);
    const stdoutModel = changedModel?.[1]?.trim();
    // A placeholder stdout hit must not shadow a real <model> tag further down.
    if (stdoutModel && !isPlaceholderProviderModel(stdoutModel)) {
      return stdoutModel;
    }
  }

  const modelTag = extractTaggedContent(content, 'model')?.trim();
  return modelTag && !isPlaceholderProviderModel(modelTag) ? modelTag : null;
};

const extractClaudeModelFromMessageContent = (content: unknown): string | null => {
  if (typeof content === 'string') {
    return extractClaudeModelFromTextContent(content);
  }

  if (!Array.isArray(content)) {
    return null;
  }

  for (const part of content) {
    if (!part || typeof part !== 'object' || !('text' in part) || typeof part.text !== 'string') {
      continue;
    }

    // extractClaudeModelFromTextContent rejects placeholders, so a placeholder
    // part yields null here and a later part can still supply the real model.
    const model = extractClaudeModelFromTextContent(part.text);
    if (model) {
      return model;
    }
  }

  return null;
};

const readClaudeSessionModelFromJsonl = async (
  sessionId: string,
  jsonlPath: string,
): Promise<ProviderCurrentActiveModel | null> => {
  const content = await readFile(jsonlPath, 'utf8');
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const event = JSON.parse(lines[index]) as ClaudeInitEvent;
      const model = extractClaudeEventModel(event, sessionId);
      if (model) {
        return { model };
      }
    } catch {
      // Skip malformed JSONL lines that can happen during concurrent writes.
    }
  }

  return null;
};

export class ClaudeProviderModels implements IProviderModels {
  async getSupportedModels(maxAgeMs = 0): Promise<ProviderModelsDefinition> {
    const api = connectionService.apiForAgent('claude');
    if (api) return connectionService.apiModelCatalog(api.id, maxAgeMs);
    if (process.env.NODE_ENV === 'test' || process.env.CLAUDE_DISABLE_LIVE_MODELS === '1') {
      return CLAUDE_PREDEFINED_MODELS;
    }
    let activeAccountId = '';
    let env: Record<string, string> | null = null;
    try {
      const listed = claudeAccounts.list();
      const active = listed.accounts.find((item) => item.id === listed.activeId);
      if (active?.authorized) {
        activeAccountId = active.id;
        env = claudeAccounts.env(active.id);
      }
    } catch {
      return CLAUDE_PREDEFINED_MODELS;
    }
    if (!activeAccountId || !env) {
      return CLAUDE_PREDEFINED_MODELS;
    }
    // Key by the subscription, not the file's mtime: the CLI rewrites the credentials on every
    // token refresh, which would otherwise re-run the (slow) live probe every few hours.
    let credStamp = '0';
    try {
      const oauth = JSON.parse(await readFile(path.join(env.CLAUDE_CONFIG_DIR, '.credentials.json'), 'utf8'))?.claudeAiOauth;
      credStamp = `${oauth?.subscriptionType ?? ''}:${oauth?.rateLimitTier ?? ''}`;
    } catch { /* Missing or unreadable credentials keep the default stamp. */ }
    const cacheKey = `${activeAccountId}:${credStamp}`;
    const cached = liveModelsCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < Math.max(LIVE_MODELS_TTL_MS, maxAgeMs)) {
      return cached.catalog;
    }
    const inflight = liveModelsJobs.get(cacheKey);
    if (inflight) {
      return inflight;
    }
    const job = fetchLiveClaudeModels(activeAccountId, env)
      .then((catalog) => {
        liveModelsCache.set(cacheKey, { fetchedAt: Date.now(), catalog });
        return catalog;
      })
      .catch((error) => {
        console.warn('[Claude Models] Live supportedModels probe failed, using fallback catalog:', error instanceof Error ? error.message : error);
        return cached?.catalog ?? CLAUDE_PREDEFINED_MODELS;
      })
      .finally(() => {
        liveModelsJobs.delete(cacheKey);
      });
    liveModelsJobs.set(cacheKey, job);
    return job;
  }

  async getCurrentActiveModel(sessionId?: string): Promise<ProviderCurrentActiveModel> {
    if (!sessionId?.trim()) {
      return buildDefaultProviderCurrentActiveModel(await this.getSupportedModels());
    }

    try {
      const jsonlPath = sessionsDb.getSessionById(sessionId)?.jsonl_path;
      const activeModel = jsonlPath
        ? await readClaudeSessionModelFromJsonl(sessionId, jsonlPath)
        : null;
      if (activeModel?.model) {
        return activeModel;
      }
    } catch {
      // Fall through to the provider default when the session-backed lookup fails.
    }

    return buildDefaultProviderCurrentActiveModel(await this.getSupportedModels());
  }
}
