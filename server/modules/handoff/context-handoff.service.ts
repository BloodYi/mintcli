import { randomUUID } from 'node:crypto';

import type Database from 'better-sqlite3';

import { connectionService } from '@/modules/codex-connections/index.js';
import { getConnection, sessionsDb } from '@/modules/database/index.js';
import {
  providerModelsService,
  providerRuntimeService,
  sessionsService,
} from '@/modules/providers/index.js';
import {
  broadcastSessionUpserted,
  runDetachedChatTurn,
} from '@/modules/websocket/index.js';
import type { LLMProvider, NormalizedMessage } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

export type HandoffRecord = {
  id: string;
  sourceSessionId: string;
  targetSessionId: string;
  sourceProvider: LLMProvider;
  targetProvider: LLMProvider;
  tokenBudget: number;
  includedMessages: number;
  omittedMessages: number;
  createdAt: string;
};

export type HandoffBundle = {
  sourceSessionId: string;
  sourceProvider: LLMProvider;
  targetProvider: LLMProvider;
  tokenBudget: number;
  estimatedTokens: number;
  includedMessages: number;
  omittedMessages: number;
  prompt: string;
};

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS session_handoffs (
  id TEXT PRIMARY KEY,
  source_session_id TEXT NOT NULL,
  target_session_id TEXT NOT NULL,
  source_provider TEXT NOT NULL,
  target_provider TEXT NOT NULL,
  token_budget INTEGER NOT NULL DEFAULT 16000,
  included_messages INTEGER NOT NULL DEFAULT 0,
  omitted_messages INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_handoffs_source ON session_handoffs(source_session_id);
CREATE INDEX IF NOT EXISTS idx_session_handoffs_target ON session_handoffs(target_session_id);
`;

const initializedDbs = new WeakSet<Database.Database>();
const memoryHandoffs: HandoffRecord[] = [];

function shouldUseMemoryOnly(): boolean {
  const isNodeTest =
    process.env.NODE_ENV === 'test'
    || Boolean(process.env.NODE_TEST_CONTEXT)
    || process.execArgv.includes('--test')
    || process.argv.includes('--test');
  return isNodeTest && !process.env.DATABASE_PATH;
}

function openDb(): Database.Database | null {
  if (shouldUseMemoryOnly()) return null;
  try {
    const db = getConnection();
    if (!db.open) return null;
    if (!initializedDbs.has(db)) {
      db.exec(SCHEMA_SQL);
      initializedDbs.add(db);
    }
    return db;
  } catch {
    return null;
  }
}

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function formatMessageForHandoff(message: NormalizedMessage): string | null {
  if (message.kind === 'text' && typeof message.content === 'string') {
    const trimmed = message.content.trim();
    if (!trimmed) return null;
    const roleLabel = message.role === 'user' ? 'User' : 'Assistant';
    const clipped = trimmed.length > 3500 ? `${trimmed.slice(0, 3400)}\n...[truncated]` : trimmed;
    return `### ${roleLabel}\n${clipped}`;
  }

  if (message.kind === 'tool_use') {
    const name = message.toolName || 'Tool';
    const inputSummary = message.toolInput
      ? JSON.stringify(message.toolInput).slice(0, 260)
      : '';
    const status = message.status || 'completed';
    const resultText = message.toolResult?.content
      ? String(message.toolResult.content).trim().slice(0, 320)
      : '';
    const parts = [`- Tool \`${name}\` (${status})${inputSummary ? `: ${inputSummary}` : ''}`];
    if (resultText) {
      parts.push(`  Result: ${resultText.replace(/\s+/g, ' ')}`);
    }
    return parts.join('\n');
  }

  return null;
}

/**
 * Packs a portable context handoff prompt within `tokenBudget`:
 * - Always preserves the original opening user goal.
 * - Always preserves the latest user prompt (`nextPrompt`) untruncated.
 * - Extracts key modified files / command activity.
 * - Packs recent conversation turns backwards within the remaining token budget.
 * - Adds a `@thread:<sourceSessionId>` pointer whenever earlier messages were omitted.
 */
export function buildPortableHandoffPrompt(input: {
  sourceSessionId: string;
  sourceProvider: LLMProvider;
  targetProvider: LLMProvider;
  projectPath?: string | null;
  messages: readonly NormalizedMessage[];
  tokenBudget?: number;
  nextPrompt?: string;
}): HandoffBundle {
  const tokenBudget = Number.isFinite(Number(input.tokenBudget))
    ? Math.min(64_000, Math.max(2_000, Math.round(Number(input.tokenBudget))))
    : 16_000;
  const latestPrompt = typeof input.nextPrompt === 'string' ? input.nextPrompt.trim() : '';

  const formattedEntries: Array<{ idx: number; role?: string; text: string; isTool: boolean }> = [];
  const touchedFiles = new Set<string>();

  input.messages.forEach((msg, idx) => {
    if (msg.kind === 'tool_use' && msg.toolInput && typeof msg.toolInput === 'object') {
      const rec = msg.toolInput as Record<string, unknown>;
      for (const key of ['file_path', 'path', 'target_file', 'filename']) {
        if (typeof rec[key] === 'string' && rec[key].trim()) {
          touchedFiles.add(rec[key].trim());
        }
      }
    }
    const text = formatMessageForHandoff(msg);
    if (text) {
      formattedEntries.push({
        idx,
        role: msg.kind === 'text' ? msg.role : undefined,
        text,
        isTool: msg.kind === 'tool_use',
      });
    }
  });

  const firstUser = formattedEntries.find((entry) => entry.role === 'user') ?? null;

  const headerLines = [
    `[Portable Context Handoff: ${input.sourceProvider} → ${input.targetProvider}]`,
    `Source Session Reference: @thread:${input.sourceSessionId}`,
    ...(input.projectPath ? [`Project Directory: ${input.projectPath}`] : []),
    'You are seamlessly continuing an active engineering conversation handed off from another provider.',
  ];
  if (touchedFiles.size > 0) {
    headerLines.push(
      `Files recently referenced/edited: ${Array.from(touchedFiles).slice(0, 25).join(', ')}`,
    );
  }

  const footerSection = latestPrompt
    ? `\n---\n## Current User Request (Continue From Here)\n${latestPrompt}`
    : '\n---\n## Instruction\nAcknowledge the handoff context briefly and continue from the latest state without repeating already-completed work.';

  const openingGoalSection = firstUser
    ? `\n## Original Goal\n${firstUser.text}`
    : '';

  const fixedTokens =
    estimateTokens(headerLines.join('\n'))
    + estimateTokens(openingGoalSection)
    + estimateTokens(footerSection)
    + 120;
  let remainingTokens = Math.max(400, tokenBudget - fixedTokens);

  const candidates = formattedEntries.filter((entry) => entry !== firstUser);
  const selectedRecent: typeof formattedEntries = [];
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const entry = candidates[i];
    const cost = estimateTokens(entry.text) + 4;
    if (selectedRecent.length > 0 && cost > remainingTokens) {
      break;
    }
    selectedRecent.unshift(entry);
    remainingTokens -= cost;
    if (remainingTokens <= 0) {
      break;
    }
  }

  const omittedCount = Math.max(0, candidates.length - selectedRecent.length);
  const omittedNotice = omittedCount > 0
    ? `\n> Note: ${omittedCount} earlier messages were omitted to stay within the ${tokenBudget}-token budget. Reference \`@thread:${input.sourceSessionId}\` if you need earlier details.\n`
    : '';

  const recentSection = selectedRecent.length > 0
    ? `\n## Recent Conversation & Key Activity\n${omittedNotice}${selectedRecent.map((e) => e.text).join('\n\n')}`
    : '';

  const prompt = `${headerLines.join('\n')}${openingGoalSection}${recentSection}${footerSection}`;
  const includedMessages = (firstUser ? 1 : 0) + selectedRecent.length;

  return {
    sourceSessionId: input.sourceSessionId,
    sourceProvider: input.sourceProvider,
    targetProvider: input.targetProvider,
    tokenBudget,
    estimatedTokens: estimateTokens(prompt),
    includedMessages,
    omittedMessages: omittedCount,
    prompt,
  };
}

function saveHandoffRecord(record: HandoffRecord): void {
  const db = openDb();
  if (!db) {
    memoryHandoffs.unshift(record);
    return;
  }
  db.prepare(`
    INSERT INTO session_handoffs (
      id, source_session_id, target_session_id, source_provider, target_provider,
      token_budget, included_messages, omitted_messages, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    record.id,
    record.sourceSessionId,
    record.targetSessionId,
    record.sourceProvider,
    record.targetProvider,
    record.tokenBudget,
    record.includedMessages,
    record.omittedMessages,
    record.createdAt,
  );
}

export const contextHandoffService = {
  async previewHandoff(input: {
    sourceSessionId: string;
    targetProvider: LLMProvider;
    tokenBudget?: number;
    nextPrompt?: string;
  }): Promise<HandoffBundle> {
    const source = sessionsDb.getSessionById(input.sourceSessionId);
    if (!source) {
      throw new AppError(`Source session "${input.sourceSessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }
    const history = await sessionsService.fetchHistory(input.sourceSessionId, { limit: 200, offset: 0 });
    return buildPortableHandoffPrompt({
      sourceSessionId: input.sourceSessionId,
      sourceProvider: source.provider as LLMProvider,
      targetProvider: input.targetProvider,
      projectPath: source.project_path,
      messages: history.messages,
      tokenBudget: input.tokenBudget,
      nextPrompt: input.nextPrompt,
    });
  },

  async executeHandoff(input: {
    sourceSessionId: string;
    targetProvider: LLMProvider;
    targetConnectionId?: string;
    targetModel?: string;
    targetEffort?: string;
    permissionMode?: string;
    tokenBudget?: number;
    nextPrompt?: string;
    userId: string | number | null;
    dispatchNow?: boolean;
  }): Promise<{
    targetSessionId: string;
    targetProvider: LLMProvider;
    targetConnectionId?: string | null;
    projectPath: string;
    handoff: HandoffRecord;
    bundle: HandoffBundle;
    dispatched: boolean;
  }> {
    const source = sessionsDb.getSessionById(input.sourceSessionId);
    if (!source) {
      throw new AppError(`Source session "${input.sourceSessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }
    let resolvedProvider: LLMProvider = input.targetProvider;
    let resolvedConnectionId: string | undefined = input.targetConnectionId?.trim() || undefined;
    let connectionLabel = '';
    let resolvedModel = input.targetModel?.trim() || undefined;
    if (resolvedConnectionId?.startsWith('api:')) {
      const rawId = resolvedConnectionId.slice(4);
      const apiConn = connectionService.list().connections.find((c) => c.kind === 'api' && c.id === rawId);
      if (!apiConn) {
        throw new AppError(`Third-party API connection "${resolvedConnectionId}" was not found.`, {
          code: 'CONNECTION_NOT_FOUND',
          statusCode: 404,
        });
      }
      resolvedProvider = apiConn.agent === 'claude'
        ? 'claude'
        : apiConn.agent === 'antigravity'
          ? 'antigravity'
          : 'codex';
      connectionLabel = apiConn.name;
      if (!resolvedModel && apiConn.model) {
        resolvedModel = apiConn.model;
      }
    }

    const projectPath = source.project_path || process.cwd();
    const bundle = await this.previewHandoff({
      sourceSessionId: input.sourceSessionId,
      targetProvider: resolvedProvider,
      tokenBudget: input.tokenBudget,
      nextPrompt: input.nextPrompt,
    });

    const baseTitle = (source.custom_name || 'Session').replace(/\s*\[交接\s*→\s*[^\]]+\]\s*$/u, '').trim();
    const targetTitle = `${baseTitle} [交接 → ${connectionLabel || resolvedProvider}]`.slice(0, 120);
    const created = sessionsService.createAppSession(
      resolvedProvider,
      projectPath,
      targetTitle,
    );

    if (resolvedModel) {
      providerModelsService.setSessionModel(resolvedProvider, created.sessionId, resolvedModel);
    }
    if (input.targetEffort?.trim()) {
      providerModelsService.setSessionEffort(resolvedProvider, created.sessionId, input.targetEffort.trim());
    }

    const record: HandoffRecord = {
      id: randomUUID(),
      sourceSessionId: input.sourceSessionId,
      targetSessionId: created.sessionId,
      sourceProvider: source.provider as LLMProvider,
      targetProvider: resolvedProvider,
      tokenBudget: bundle.tokenBudget,
      includedMessages: bundle.includedMessages,
      omittedMessages: bundle.omittedMessages,
      createdAt: new Date().toISOString(),
    };
    saveHandoffRecord(record);
    void broadcastSessionUpserted(created.sessionId).catch(() => undefined);

    let dispatched = false;
    if (input.dispatchNow !== false) {
      void runDetachedChatTurn(
        {
          sessionId: created.sessionId,
          userId: input.userId,
          content: bundle.prompt,
          options: {
            ...(resolvedConnectionId ? { connectionId: resolvedConnectionId } : {}),
            ...(resolvedModel ? { model: resolvedModel } : {}),
            ...(input.targetEffort?.trim() ? { effort: input.targetEffort.trim() } : {}),
            ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
            cwd: projectPath,
            projectPath,
          },
        },
        { runtime: providerRuntimeService },
      ).catch((error) => {
        console.warn('[Handoff] Detached handoff turn failed:', error instanceof Error ? error.message : error);
      });
      dispatched = true;
    }

    return {
      targetSessionId: created.sessionId,
      targetProvider: resolvedProvider,
      targetConnectionId: resolvedConnectionId ?? null,
      projectPath,
      handoff: record,
      bundle,
      dispatched,
    };
  },

  getLineage(sessionId: string): { incoming: HandoffRecord[]; outgoing: HandoffRecord[] } {
    const db = openDb();
    if (!db) {
      return {
        incoming: memoryHandoffs.filter((r) => r.targetSessionId === sessionId),
        outgoing: memoryHandoffs.filter((r) => r.sourceSessionId === sessionId),
      };
    }
    const mapRow = (row: Record<string, unknown>): HandoffRecord => ({
      id: String(row.id),
      sourceSessionId: String(row.source_session_id),
      targetSessionId: String(row.target_session_id),
      sourceProvider: String(row.source_provider) as LLMProvider,
      targetProvider: String(row.target_provider) as LLMProvider,
      tokenBudget: Number(row.token_budget),
      includedMessages: Number(row.included_messages),
      omittedMessages: Number(row.omitted_messages),
      createdAt: String(row.created_at),
    });
    const incoming = (db
      .prepare('SELECT * FROM session_handoffs WHERE target_session_id = ? ORDER BY created_at DESC LIMIT 10')
      .all(sessionId) as Array<Record<string, unknown>>).map(mapRow);
    const outgoing = (db
      .prepare('SELECT * FROM session_handoffs WHERE source_session_id = ? ORDER BY created_at DESC LIMIT 10')
      .all(sessionId) as Array<Record<string, unknown>>).map(mapRow);
    return { incoming, outgoing };
  },
};
