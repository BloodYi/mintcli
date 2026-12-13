import type Database from 'better-sqlite3';

import { appConfigDb, getConnection } from '@/modules/database/index.js';
import { providerRuntimeService, sessionsService } from '@/modules/providers/index.js';
import { textGenerationService } from '@/modules/text-generation/index.js';
import {
  connectedClients,
  queueOrRunDetachedChatTurn,
  WS_OPEN_STATE,
} from '@/modules/websocket/index.js';
import type { LLMProvider, NormalizedMessage } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

export type BackgroundCompactionConfig = {
  enabled: boolean;
  thresholdPercent: number;
  minTokens: number;
  cooldownMinutes: number;
};

export type BackgroundCompactionStatus = 'preparing' | 'ready' | 'applied' | 'failed';

export type BackgroundCompactionRecord = {
  sessionId: string;
  provider: LLMProvider;
  tokenUsed: number;
  tokenTotal: number;
  tokenPercent: number;
  messageCount: number;
  summary: string;
  status: BackgroundCompactionStatus;
  error: string | null;
  createdAt: string;
  updatedAt: string;
};

const CONFIG_KEY = 'background_compaction_config';

export const DEFAULT_BACKGROUND_COMPACTION_CONFIG: BackgroundCompactionConfig = {
  enabled: true,
  thresholdPercent: 65,
  minTokens: 60_000,
  cooldownMinutes: 10,
};

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS background_compactions (
  session_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  token_used INTEGER NOT NULL DEFAULT 0,
  token_total INTEGER NOT NULL DEFAULT 200000,
  token_percent REAL NOT NULL DEFAULT 0,
  message_count INTEGER NOT NULL DEFAULT 0,
  summary TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'ready',
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

const initializedDbs = new WeakSet<Database.Database>();
const memoryCompactions = new Map<string, BackgroundCompactionRecord>();
const inFlightSessions = new Set<string>();
let memoryConfig: BackgroundCompactionConfig = { ...DEFAULT_BACKGROUND_COMPACTION_CONFIG };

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

type Row = {
  session_id: string;
  provider: string;
  token_used: number;
  token_total: number;
  token_percent: number;
  message_count: number;
  summary: string;
  status: string;
  error: string | null;
  created_at: string;
  updated_at: string;
};

function rowToRecord(row: Row): BackgroundCompactionRecord {
  return {
    sessionId: row.session_id,
    provider: row.provider as LLMProvider,
    tokenUsed: Number(row.token_used) || 0,
    tokenTotal: Number(row.token_total) || 200_000,
    tokenPercent: Number(row.token_percent) || 0,
    messageCount: Number(row.message_count) || 0,
    summary: row.summary || '',
    status: (row.status as BackgroundCompactionStatus) || 'ready',
    error: row.error ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function upsertRecord(record: BackgroundCompactionRecord): void {
  const db = openDb();
  if (!db) {
    memoryCompactions.set(record.sessionId, { ...record });
    return;
  }
  db.prepare(`
    INSERT INTO background_compactions (
      session_id, provider, token_used, token_total, token_percent,
      message_count, summary, status, error, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET
      provider = excluded.provider,
      token_used = excluded.token_used,
      token_total = excluded.token_total,
      token_percent = excluded.token_percent,
      message_count = excluded.message_count,
      summary = excluded.summary,
      status = excluded.status,
      error = excluded.error,
      updated_at = excluded.updated_at
  `).run(
    record.sessionId,
    record.provider,
    record.tokenUsed,
    record.tokenTotal,
    record.tokenPercent,
    record.messageCount,
    record.summary,
    record.status,
    record.error,
    record.createdAt,
    record.updatedAt,
  );
}

function readRecord(sessionId: string): BackgroundCompactionRecord | null {
  const db = openDb();
  if (!db) return memoryCompactions.get(sessionId) ?? null;
  const row = db
    .prepare('SELECT * FROM background_compactions WHERE session_id = ?')
    .get(sessionId) as Row | undefined;
  return row ? rowToRecord(row) : null;
}

function normalizeConfig(raw: unknown): BackgroundCompactionConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_BACKGROUND_COMPACTION_CONFIG };
  }
  const rec = raw as Record<string, unknown>;
  const clampInt = (v: unknown, fallback: number, min: number, max: number) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
  };
  return {
    enabled: typeof rec.enabled === 'boolean' ? rec.enabled : DEFAULT_BACKGROUND_COMPACTION_CONFIG.enabled,
    thresholdPercent: clampInt(rec.thresholdPercent, DEFAULT_BACKGROUND_COMPACTION_CONFIG.thresholdPercent, 30, 95),
    minTokens: clampInt(rec.minTokens, DEFAULT_BACKGROUND_COMPACTION_CONFIG.minTokens, 10_000, 500_000),
    cooldownMinutes: clampInt(rec.cooldownMinutes, DEFAULT_BACKGROUND_COMPACTION_CONFIG.cooldownMinutes, 1, 120),
  };
}

function broadcastUpdated(record: BackgroundCompactionRecord | null, sessionId: string): void {
  const payload = JSON.stringify({
    kind: 'background_compaction_updated',
    sessionId,
    compaction: record,
    timestamp: new Date().toISOString(),
  });
  connectedClients.forEach((client) => {
    if (client.readyState === WS_OPEN_STATE) {
      try {
        client.send(payload);
      } catch {
        // ignore broken client
      }
    }
  });
}

export function extractTokenUsageFromBudget(tokenBudget: Record<string, unknown>): {
  used: number;
  total: number;
  percent: number;
} {
  const rawUsed = Number(tokenBudget.used ?? tokenBudget.totalTokens ?? tokenBudget.inputTokens ?? 0);
  const rawTotal = Number(tokenBudget.total ?? tokenBudget.maxTokens ?? tokenBudget.contextWindow ?? 200_000);
  const used = Number.isFinite(rawUsed) && rawUsed > 0 ? Math.round(rawUsed) : 0;
  const total = Number.isFinite(rawTotal) && rawTotal > 0 ? Math.round(rawTotal) : 200_000;
  const percent = total > 0 ? Math.min(100, Math.round((used / total) * 1000) / 10) : 0;
  return { used, total, percent };
}

export function buildDeterministicCompactionDigest(messages: readonly NormalizedMessage[]): string {
  const textMsgs = messages.filter(
    (msg) => (msg.kind === 'text' || msg.kind === 'error') && typeof msg.content === 'string' && msg.content.trim(),
  );
  const firstUser = textMsgs.find((msg) => msg.role === 'user');
  const recentUsers = textMsgs.filter((msg) => msg.role === 'user').slice(-4);
  const recentAssistants = textMsgs.filter((msg) => msg.role !== 'user').slice(-4);
  const toolFiles = new Set<string>();
  for (const msg of messages) {
    if (msg.kind === 'tool_use' && msg.toolInput && typeof msg.toolInput === 'object') {
      const inp = msg.toolInput as Record<string, unknown>;
      const filePath = inp.file_path ?? inp.path ?? inp.filePath;
      if (typeof filePath === 'string' && filePath.trim()) {
        toolFiles.add(filePath.trim());
      }
    }
  }

  const lines: string[] = ['## Pre-Compacted Session Summary'];
  if (firstUser?.content) {
    lines.push(`### Primary Goal\n${firstUser.content.trim().slice(0, 600)}`);
  }
  if (recentUsers.length > 0) {
    lines.push(
      '### Recent User Instructions\n'
      + recentUsers.map((m, idx) => `${idx + 1}. ${String(m.content).trim().replace(/\s+/g, ' ').slice(0, 260)}`).join('\n'),
    );
  }
  if (toolFiles.size > 0) {
    lines.push(`### Key Files Touched\n${Array.from(toolFiles).slice(-15).map((f) => `- \`${f}\``).join('\n')}`);
  }
  if (recentAssistants.length > 0) {
    const latest = recentAssistants[recentAssistants.length - 1];
    lines.push(`### Latest Assistant Progress\n${String(latest.content).trim().slice(0, 900)}`);
  }
  return lines.join('\n\n').trim();
}

export const backgroundCompactionService = {
  getConfig(): BackgroundCompactionConfig {
    if (shouldUseMemoryOnly()) return { ...memoryConfig };
    try {
      const raw = appConfigDb.get(CONFIG_KEY);
      if (!raw) return { ...DEFAULT_BACKGROUND_COMPACTION_CONFIG };
      return normalizeConfig(JSON.parse(raw));
    } catch {
      return { ...DEFAULT_BACKGROUND_COMPACTION_CONFIG };
    }
  },

  updateConfig(patch: Record<string, unknown>): BackgroundCompactionConfig {
    const merged = normalizeConfig({ ...this.getConfig(), ...patch });
    if (shouldUseMemoryOnly()) {
      memoryConfig = merged;
      return { ...merged };
    }
    appConfigDb.set(CONFIG_KEY, JSON.stringify(merged));
    return merged;
  },

  getSessionState(sessionId: string): BackgroundCompactionRecord | null {
    return readRecord(sessionId);
  },

  observeTokenBudget(
    sessionId: string,
    provider: LLMProvider,
    tokenBudget: Record<string, unknown>,
  ): void {
    const config = this.getConfig();
    if (!config.enabled || !sessionId) return;
    const { used, total, percent } = extractTokenUsageFromBudget(tokenBudget);
    if (percent < config.thresholdPercent || used < config.minTokens) {
      return;
    }
    if (inFlightSessions.has(sessionId)) return;

    const existing = readRecord(sessionId);
    if (existing && (existing.status === 'preparing' || existing.status === 'ready')) {
      const updatedMs = Date.parse(existing.updatedAt);
      if (Number.isFinite(updatedMs) && (Date.now() - updatedMs) < config.cooldownMinutes * 60_000) {
        return;
      }
    }

    void this.prepareForSession(sessionId, { provider, tokenUsed: used, tokenTotal: total, tokenPercent: percent })
      .catch(() => undefined);
  },

  async prepareForSession(
    sessionId: string,
    telemetry?: { provider?: LLMProvider; tokenUsed?: number; tokenTotal?: number; tokenPercent?: number },
  ): Promise<BackgroundCompactionRecord> {
    if (!sessionId) {
      throw new AppError('sessionId is required.', { code: 'SESSION_ID_REQUIRED', statusCode: 400 });
    }
    inFlightSessions.add(sessionId);
    const now = new Date().toISOString();
    const existing = readRecord(sessionId);
    const provider = telemetry?.provider ?? existing?.provider ?? 'claude';
    const tokenUsed = telemetry?.tokenUsed ?? existing?.tokenUsed ?? 0;
    const tokenTotal = telemetry?.tokenTotal ?? existing?.tokenTotal ?? 200_000;
    const tokenPercent = telemetry?.tokenPercent ?? existing?.tokenPercent ?? (tokenTotal > 0 ? Math.round((tokenUsed / tokenTotal) * 1000) / 10 : 0);

    const preparing: BackgroundCompactionRecord = {
      sessionId,
      provider,
      tokenUsed,
      tokenTotal,
      tokenPercent,
      messageCount: existing?.messageCount ?? 0,
      summary: existing?.summary ?? '',
      status: 'preparing',
      error: null,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    upsertRecord(preparing);
    broadcastUpdated(preparing, sessionId);

    try {
      const loaded = await sessionsService.fetchHistory(sessionId, { limit: 60 }).catch(() => ({ messages: [] as NormalizedMessage[] }));
      const messages = loaded.messages ?? [];
      let summary = buildDeterministicCompactionDigest(messages);

      if (messages.length > 0 && textGenerationService.getConfig().enabled) {
        const transcript = messages
          .filter((m) => (m.kind === 'text' || m.kind === 'error') && typeof m.content === 'string' && m.content.trim())
          .slice(-24)
          .map((m) => `[${m.role === 'user' ? 'User' : 'Assistant'}]: ${String(m.content).trim().slice(0, 1200)}`)
          .join('\n\n')
          .slice(0, 20_000);

        const generated = await textGenerationService.generate({
          task: 'sideChat',
          systemPrompt: 'Create a compact, high-signal engineering compaction summary for a coding session. Preserve: 1) User goals & constraints, 2) Key files modified & decisions made, 3) Verification/test state, 4) Pending next steps. Output clean Markdown under 600 words in the user language.',
          messages: [{ role: 'user', content: transcript }],
          maxTokens: 1100,
          temperature: 0.2,
          timeoutMs: 25_000,
        }).catch(() => null);
        if (generated?.text?.trim()) {
          summary = generated.text.trim();
        }
      }

      const ready: BackgroundCompactionRecord = {
        ...preparing,
        messageCount: messages.length,
        summary,
        status: 'ready',
        error: null,
        updatedAt: new Date().toISOString(),
      };
      upsertRecord(ready);
      broadcastUpdated(ready, sessionId);
      return ready;
    } catch (error) {
      const failed: BackgroundCompactionRecord = {
        ...preparing,
        status: 'failed',
        error: error instanceof Error ? error.message : String(error),
        updatedAt: new Date().toISOString(),
      };
      upsertRecord(failed);
      broadcastUpdated(failed, sessionId);
      return failed;
    } finally {
      inFlightSessions.delete(sessionId);
    }
  },

  async applyForSession(sessionId: string, userId: number): Promise<BackgroundCompactionRecord> {
    let record = readRecord(sessionId);
    if (!record || !record.summary) {
      record = await this.prepareForSession(sessionId);
    }
    const command = record.provider === 'claude'
      ? `/compact Preserve the following pre-computed engineering summary:\n\n${record.summary.slice(0, 3000)}`
      : `Compact context checkpoint (use this summary as the authoritative state and acknowledge briefly):\n\n${record.summary.slice(0, 3500)}`;

    await queueOrRunDetachedChatTurn(
      {
        sessionId,
        userId,
        content: command,
        options: {},
      },
      { runtime: providerRuntimeService },
    );

    const applied: BackgroundCompactionRecord = {
      ...record,
      status: 'applied',
      updatedAt: new Date().toISOString(),
    };
    upsertRecord(applied);
    broadcastUpdated(applied, sessionId);
    return applied;
  },

  resetForTests(): void {
    inFlightSessions.clear();
    memoryCompactions.clear();
    memoryConfig = { ...DEFAULT_BACKGROUND_COMPACTION_CONFIG };
  },
};
