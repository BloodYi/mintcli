import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { access, open, readdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';

import { getAppDataDir, sanitizeLeafDirectoryName } from '@/shared/index.js';
import type {
  AnyRecord as Row,
  MonitorTimedUsageEvent,
  MonitorTokens,
  ReplyModelEvidence,
} from '@/shared/index.js';

import {
  addBilledTokens,
  buildSessionModelUsage,
  computeTokensPerSec,
  emptyMonitorTokens,
  parseMonitorTimestampMs,
  promptTokens,
} from './model-usage.service.js';
import type { BillingTierResolver } from './model-usage.service.js';

const MAX_BYTES = 4 * 1024 * 1024;
const MAX_PROTO_BYTES = 16 * 1024 * 1024;

type CursorCaptureRecord = {
  kind: 'model_call' | 'turn_result';
  runId: string;
  modelCallId?: string | null;
  requestId?: string | null;
  timestamp: string;
  model: string | null;
  requestedModel: string | null;
  tokens: MonitorTokens;
  durationMs: number | null;
  tools?: string[];
  modelCallCount?: number;
  isError?: boolean;
};

type CursorStoreTokenDetails = {
  usedTokens: number;
  maxTokens: number;
  lastUsedModel: string | null;
};

type CursorTokenBudget = {
  used: number;
  total: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  cacheTokens: number;
  breakdown: {
    input: number;
    output: number;
  };
};

function safeCount(value: unknown): number {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.round(num) : 0;
}

function safeDurationMs(value: unknown): number | null {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.round(num) : null;
}

function cleanModelLabel(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/[\u200b-\u200d\ufeff]/g, '').trim();
  if (!cleaned || cleaned.length > 256 || cleaned.startsWith('<')) return null;
  return cleaned;
}

function safeId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 160 || trimmed.includes('\0')) return null;
  return trimmed;
}

/** Parses Cursor CLI stream-json usage payloads (`inputTokens`...) or persisted `MonitorTokens` (`input`...). */
function parseCursorUsageTokens(raw: unknown): MonitorTokens {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyMonitorTokens();
  const usage = raw as Row;
  const input = safeCount(usage.input ?? usage.inputTokens ?? usage.input_tokens);
  const output = safeCount(usage.output ?? usage.outputTokens ?? usage.output_tokens);
  const cacheRead = safeCount(usage.cacheRead ?? usage.cacheReadTokens ?? usage.cache_read_tokens ?? usage.cache_read_input_tokens);
  const cacheWrite = safeCount(usage.cacheWrite ?? usage.cacheWriteTokens ?? usage.cache_write_tokens ?? usage.cache_creation_input_tokens);
  const reasoning = safeCount(usage.reasoning ?? usage.reasoningTokens ?? usage.reasoning_tokens);
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    reasoning,
    total: input + output + cacheRead + cacheWrite,
  };
}

/** Extracts only the safe tool type key from a Cursor `tool_call` event without persisting arguments. */
function extractSafeCursorToolName(toolCall: unknown): string | null {
  if (!toolCall || typeof toolCall !== 'object' || Array.isArray(toolCall)) return null;
  const key = Object.keys(toolCall as Row).find(name => name.length > 0 && name.length <= 64);
  if (!key) return null;
  return key.replace(/ToolCall$/, '') || key;
}

/** Infers the context window limit for a Cursor model when store.db has not reported `max_tokens`. */
function inferCursorContextWindow(model: string | null | undefined): number {
  const lower = (model || '').toLowerCase();
  if (lower.includes('1m')) return 1_000_000;
  if (lower.includes('500k')) return 500_000;
  if (lower.includes('256k') || lower.includes('grok-4.')) return 256_000;
  if (lower.includes('gpt-5') || lower.includes('codex')) return 272_000;
  return 200_000;
}

function buildCursorTokenBudget(tokens: MonitorTokens, contextWindow: number): CursorTokenBudget {
  const cacheTokens = tokens.cacheRead + tokens.cacheWrite;
  const inputTokens = tokens.input + cacheTokens;
  return {
    used: inputTokens + tokens.output,
    total: contextWindow,
    inputTokens,
    outputTokens: tokens.output,
    cacheReadTokens: tokens.cacheRead,
    cacheCreationTokens: tokens.cacheWrite,
    cacheTokens,
    breakdown: {
      input: inputTokens,
      output: tokens.output,
    },
  };
}

function cursorCaptureDirectory(appDataDir = getAppDataDir()): string {
  return path.join(appDataDir, 'token-monitor', 'cursor');
}

function cursorCapturePath(sessionId: string, appDataDir = getAppDataDir()): string {
  return path.join(cursorCaptureDirectory(appDataDir), `${encodeURIComponent(sessionId)}.jsonl`);
}

/** First value of each top-level protobuf field; malformed payloads yield an empty map. */
function protoFields(bytes: unknown): Map<number, number | Uint8Array> {
  const fields = new Map<number, number | Uint8Array>();
  if (!(bytes instanceof Uint8Array)) return fields;
  let offset = 0;
  const varint = () => {
    let value = 0;
    let scale = 1;
    for (let read = 0; offset < bytes.length && read < 10; read += 1) {
      const byte = bytes[offset++];
      value += (byte & 127) * scale;
      if (byte < 128) return value;
      scale *= 128;
    }
    throw new RangeError('Invalid protobuf varint');
  };
  try {
    while (offset < bytes.length) {
      const tag = varint();
      const fieldNumber = Math.floor(tag / 8);
      const wireType = tag % 8;
      if (fieldNumber < 1) return new Map();
      if (wireType === 0) {
        const value = varint();
        if (!fields.has(fieldNumber)) fields.set(fieldNumber, value);
      } else if (wireType === 2) {
        const length = varint();
        if (length > bytes.length - offset) return new Map();
        if (!fields.has(fieldNumber)) fields.set(fieldNumber, bytes.subarray(offset, offset + length));
        offset += length;
      } else if (wireType === 1 || wireType === 5) {
        offset += wireType === 1 ? 8 : 4;
      } else {
        return new Map();
      }
    }
    return offset === bytes.length ? fields : new Map();
  } catch {
    return new Map();
  }
}

async function resolveCursorStoreDbPath(
  providerSessionId: string,
  projectPath?: string | null,
  cursorHome = path.join(os.homedir(), '.cursor'),
): Promise<string | null> {
  let safeSessionId: string;
  try {
    safeSessionId = sanitizeLeafDirectoryName(providerSessionId, 'cursor session id');
  } catch {
    return null;
  }

  const chatsRoot = path.join(cursorHome, 'chats');
  if (projectPath && typeof projectPath === 'string' && projectPath.trim()) {
    const cwdId = createHash('md5').update(projectPath).digest('hex');
    const candidate = path.join(chatsRoot, cwdId, safeSessionId, 'store.db');
    try {
      await access(candidate);
      return candidate;
    } catch {
      // Fall through to scan sibling workspace hashes.
    }
  }

  try {
    const entries = await readdir(chatsRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const candidate = path.join(chatsRoot, entry.name, safeSessionId, 'store.db');
      try {
        await access(candidate);
        return candidate;
      } catch {
        // Keep checking other workspace hash folders.
      }
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Reads `ConversationTokenDetails` (`used_tokens`, `max_tokens`) and `lastUsedModel` from Cursor's
 * local `store.db` root blob. Used by `cursor-monitor.service.ts` and `provider-token-usage.service.ts`.
 */
export async function readCursorStoreTokenDetails(
  providerSessionId: string,
  options?: { projectPath?: string | null; cursorHome?: string },
): Promise<CursorStoreTokenDetails | null> {
  if (!safeId(providerSessionId)) return null;
  const storePath = await resolveCursorStoreDbPath(providerSessionId, options?.projectPath, options?.cursorHome);
  if (!storePath) return null;

  let db: InstanceType<typeof Database> | null = null;
  try {
    db = new Database(storePath, { readonly: true, fileMustExist: true, timeout: 2000 });
    const metaRow = db.prepare("SELECT value FROM meta WHERE key = '0' LIMIT 1").get() as {
      value?: Buffer | string;
    } | undefined;
    const metaText = Buffer.isBuffer(metaRow?.value)
      ? metaRow.value.toString('utf8')
      : typeof metaRow?.value === 'string' && metaRow.value.trim()
        ? Buffer.from(metaRow.value.trim(), 'hex').toString('utf8')
        : '';
    if (!metaText) return null;
    const meta = JSON.parse(metaText) as { latestRootBlobId?: string; lastUsedModel?: string };
    const lastUsedModel = cleanModelLabel(meta.lastUsedModel);
    if (!meta.latestRootBlobId || typeof meta.latestRootBlobId !== 'string') {
      return lastUsedModel ? { usedTokens: 0, maxTokens: 0, lastUsedModel } : null;
    }
    const blob = db.prepare('SELECT data FROM blobs WHERE id = ? AND length(data) <= ? LIMIT 1')
      .get(meta.latestRootBlobId, MAX_PROTO_BYTES) as { data?: unknown } | undefined;
    if (!(blob?.data instanceof Uint8Array)) {
      return lastUsedModel ? { usedTokens: 0, maxTokens: 0, lastUsedModel } : null;
    }
    const rootFields = protoFields(blob.data);
    const tokenDetailsRaw = rootFields.get(5);
    const tokenDetails = tokenDetailsRaw instanceof Uint8Array ? protoFields(tokenDetailsRaw) : new Map();
    const usedTokens = safeCount(tokenDetails.get(1));
    const maxTokens = safeCount(tokenDetails.get(2));
    if (usedTokens === 0 && maxTokens === 0 && !lastUsedModel) return null;
    return { usedTokens, maxTokens, lastUsedModel };
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

/**
 * Used by `cursor-runtime.provider.ts` to capture live per-model-call and turn-result token usage
 * from `cursor-agent --output-format stream-json`, without persisting prompts, tool arguments or reasoning.
 */
export function createCursorUsageRecorder(options: {
  sessionId?: string | null;
  providerSessionId?: string | null;
  requestedModel?: string | null;
  appDataDir?: string;
  now?: () => number;
}) {
  const now = options.now ?? Date.now;
  const runId = randomUUID();
  const runStartedAt = now();
  const requestedModel = cleanModelLabel(options.requestedModel);
  const appSessionId = safeId(options.sessionId);
  let providerSessionId = safeId(options.providerSessionId);
  let reportedModel: string | null = null;
  let modelCallStartMs = runStartedAt;
  let activeToolCalls = 0;
  let pendingTools: string[] = [];
  let modelCallCount = 0;
  const seenCallIds = new Set<string>();

  const persist = (record: CursorCaptureRecord) => {
    const targetId = providerSessionId || appSessionId;
    if (!targetId) return;
    try {
      const file = cursorCapturePath(targetId, options.appDataDir);
      mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      appendFileSync(file, JSON.stringify(record) + '\n', { mode: 0o600 });
    } catch {
      /* Monitoring persistence must never break a running Cursor conversation. */
    }
  };

  return {
    observe(rawEvent: unknown): CursorTokenBudget | null {
      if (!rawEvent || typeof rawEvent !== 'object' || Array.isArray(rawEvent)) return null;
      const event = rawEvent as Row;
      const eventTs = parseMonitorTimestampMs(event.timestamp_ms ?? event.timestamp) ?? now();

      if (event.type === 'system' && event.subtype === 'init') {
        const sid = safeId(event.session_id);
        if (sid) providerSessionId = sid;
        const initModel = cleanModelLabel(event.model);
        if (initModel) reportedModel = initModel;
        // Start timing from CLI init so process startup overhead is excluded from tok/s.
        modelCallStartMs = eventTs;
        return null;
      }

      if (event.type === 'tool_call') {
        if (event.subtype === 'started') {
          activeToolCalls += 1;
          const toolName = extractSafeCursorToolName(event.tool_call);
          if (toolName) pendingTools.push(toolName);
        } else if (event.subtype === 'completed') {
          activeToolCalls = Math.max(0, activeToolCalls - 1);
          if (activeToolCalls === 0) modelCallStartMs = eventTs;
        }
        return null;
      }

      if (event.type === 'usage' && event.usage && typeof event.usage === 'object') {
        const sid = safeId(event.session_id);
        if (sid && !providerSessionId) providerSessionId = sid;
        const modelCallId = safeId(event.model_call_id);
        if (modelCallId && seenCallIds.has(modelCallId)) return null;
        const tokens = parseCursorUsageTokens(event.usage);
        if (tokens.total <= 0) return null;
        if (modelCallId) seenCallIds.add(modelCallId);

        const durationMs = modelCallStartMs > 0 && eventTs > modelCallStartMs ? eventTs - modelCallStartMs : null;
        modelCallStartMs = eventTs;
        modelCallCount += 1;
        const model = cleanModelLabel(event.model) ?? reportedModel;
        if (model) reportedModel = model;
        const tools = [...new Set(pendingTools)];
        pendingTools = [];

        persist({
          kind: 'model_call',
          runId,
          modelCallId,
          timestamp: new Date(eventTs).toISOString(),
          model,
          requestedModel,
          tokens,
          durationMs,
          ...(tools.length ? { tools } : {}),
        });

        return buildCursorTokenBudget(tokens, inferCursorContextWindow(model || requestedModel));
      }

      if (event.type === 'result' && event.usage && typeof event.usage === 'object') {
        const sid = safeId(event.session_id);
        if (sid && !providerSessionId) providerSessionId = sid;
        const tokens = parseCursorUsageTokens(event.usage);
        if (tokens.total <= 0) return null;

        const durationMs = safeDurationMs(event.duration_api_ms ?? event.duration_ms)
          ?? (eventTs > runStartedAt ? eventTs - runStartedAt : null);
        const model = cleanModelLabel(event.model) ?? reportedModel;
        persist({
          kind: 'turn_result',
          runId,
          requestId: safeId(event.request_id),
          timestamp: new Date(eventTs).toISOString(),
          model,
          requestedModel,
          tokens,
          durationMs,
          modelCallCount,
          isError: Boolean(event.is_error || (event.subtype && event.subtype !== 'success')),
        });

        // Only surface result.usage as live context budget when no per-call usage arrived.
        if (modelCallCount === 0) {
          return buildCursorTokenBudget(tokens, inferCursorContextWindow(model || requestedModel));
        }
      }

      return null;
    },
  };
}

async function readCaptureFile(filePath: string): Promise<CursorCaptureRecord[]> {
  const records: CursorCaptureRecord[] = [];
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(filePath, 'r');
    const { size } = await handle.stat();
    const budget = Math.min(size, MAX_PROTO_BYTES);
    const buffer = Buffer.alloc(budget);
    const { bytesRead } = await handle.read(buffer, 0, budget, Math.max(0, size - budget));
    let text = buffer.subarray(0, bytesRead).toString('utf8');
    if (size > budget) text = text.slice(text.indexOf('\n') + 1);
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as CursorCaptureRecord;
        if (!parsed || typeof parsed !== 'object') continue;
        if (parsed.kind !== 'model_call' && parsed.kind !== 'turn_result') continue;
        const tokens = parseCursorUsageTokens(parsed.tokens);
        if (tokens.total <= 0) continue;
        records.push({
          ...parsed,
          runId: typeof parsed.runId === 'string' && parsed.runId ? parsed.runId : parsed.timestamp || String(records.length),
          model: cleanModelLabel(parsed.model),
          requestedModel: cleanModelLabel(parsed.requestedModel),
          tokens,
          durationMs: safeDurationMs(parsed.durationMs),
        });
      } catch {
        /* Ignore truncated trailing lines from an in-flight writer. */
      }
    }
  } catch {
    return [];
  } finally {
    await handle?.close();
  }
  return records;
}

function reconstructTurnsFromRecords(records: CursorCaptureRecord[]): {
  turns: MonitorTimedUsageEvent[];
  recordedModels: string[];
  reportedModels: string[];
  returnedModel: string | null;
} {
  const runs = new Map<string, { calls: CursorCaptureRecord[]; seenCallIds: Set<string>; result: CursorCaptureRecord | null }>();
  const runOrder: string[] = [];
  const recorded = new Set<string>();
  const reported = new Set<string>();
  let returnedModel: string | null = null;

  for (const record of records) {
    if (record.requestedModel) recorded.add(record.requestedModel);
    if (record.model) {
      reported.add(record.model);
      returnedModel = record.model;
    }
    let group = runs.get(record.runId);
    if (!group) {
      group = { calls: [], seenCallIds: new Set(), result: null };
      runs.set(record.runId, group);
      runOrder.push(record.runId);
    }
    if (record.kind === 'model_call') {
      if (record.modelCallId) {
        if (group.seenCallIds.has(record.modelCallId)) continue;
        group.seenCallIds.add(record.modelCallId);
      }
      group.calls.push(record);
    } else if (record.kind === 'turn_result') {
      group.result = record;
    }
  }

  const turns: MonitorTimedUsageEvent[] = [];
  for (const runId of runOrder) {
    const group = runs.get(runId)!;
    if (group.calls.length > 0) {
      const sum = emptyMonitorTokens();
      for (const call of group.calls) {
        sum.input += call.tokens.input;
        sum.output += call.tokens.output;
        sum.cacheRead += call.tokens.cacheRead;
        sum.cacheWrite += call.tokens.cacheWrite;
        sum.reasoning += call.tokens.reasoning;
        sum.total += call.tokens.total;
        turns.push({
          kind: 'turn',
          timestamp: call.timestamp,
          tokens: call.tokens,
          model: call.model,
          requestedModel: call.requestedModel,
          durationMs: call.durationMs,
          tokensPerSec: computeTokensPerSec(call.tokens.output, call.durationMs),
          ...(call.tools?.length ? { tools: call.tools } : {}),
        });
      }
      // Reconcile any extra tokens reported in turn_result beyond observed model_calls without double-counting.
      if (group.result && group.result.tokens.total > sum.total) {
        const deltaInput = Math.max(0, group.result.tokens.input - sum.input);
        const deltaOutput = Math.max(0, group.result.tokens.output - sum.output);
        const deltaCacheRead = Math.max(0, group.result.tokens.cacheRead - sum.cacheRead);
        const deltaCacheWrite = Math.max(0, group.result.tokens.cacheWrite - sum.cacheWrite);
        const deltaReasoning = Math.max(0, group.result.tokens.reasoning - sum.reasoning);
        const deltaTotal = deltaInput + deltaOutput + deltaCacheRead + deltaCacheWrite;
        if (deltaTotal > 0) {
          turns.push({
            kind: 'turn',
            timestamp: group.result.timestamp,
            tokens: {
              input: deltaInput,
              output: deltaOutput,
              cacheRead: deltaCacheRead,
              cacheWrite: deltaCacheWrite,
              reasoning: deltaReasoning,
              total: deltaTotal,
            },
            model: group.result.model,
            requestedModel: group.result.requestedModel,
            durationMs: null,
            tokensPerSec: null,
          });
        }
      }
    } else if (group.result) {
      turns.push({
        kind: 'turn',
        timestamp: group.result.timestamp,
        tokens: group.result.tokens,
        model: group.result.model,
        requestedModel: group.result.requestedModel,
        durationMs: group.result.durationMs,
        tokensPerSec: computeTokensPerSec(group.result.tokens.output, group.result.durationMs),
      });
    }
  }

  return { turns, recordedModels: [...recorded], reportedModels: [...reported], returnedModel };
}

/** Used by `supplemental-usage.service.ts` to read one Cursor capture file without DB session metadata. */
export async function readCursorCaptureFileUsage(filePath: string): Promise<MonitorTimedUsageEvent[]> {
  return reconstructTurnsFromRecords(await readCaptureFile(filePath)).turns;
}

/** Used by `supplemental-usage.service.ts` to locate persisted Cursor usage capture files. */
export function getCursorCaptureDirectory(appDataDir = getAppDataDir()): string {
  return cursorCaptureDirectory(appDataDir);
}

async function loadCursorRecordsForSession(session: Row, appDataDir = getAppDataDir()): Promise<CursorCaptureRecord[]> {
  const ids = [...new Set([safeId(session.provider_session_id), safeId(session.session_id)].filter((id): id is string => Boolean(id)))];
  if (!ids.length) return [];
  const all = await Promise.all(ids.map(id => readCaptureFile(cursorCapturePath(id, appDataDir))));
  return all.flat();
}

function extractAssistantText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part): part is Row => Boolean(part && typeof part === 'object' && (part as Row).type === 'text'))
    .map(part => (typeof part.text === 'string' ? part.text : ''))
    .filter(Boolean)
    .join('\n');
}

async function readCursorTranscriptReplies(jsonlPath: string | null | undefined) {
  if (!jsonlPath || typeof jsonlPath !== 'string') return { replies: [], limited: false };
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(jsonlPath, 'r');
    const { size } = await handle.stat();
    const limited = size > MAX_BYTES;
    const buffer = Buffer.alloc(Math.min(size, MAX_BYTES));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, Math.max(0, size - buffer.length));
    let content = buffer.subarray(0, bytesRead).toString('utf8');
    if (limited) content = content.slice(content.indexOf('\n') + 1);
    const replies: Array<{ id: string; timestamp: string; model: string | null; content: string; raw: Row; truncated: boolean }> = [];
    for (const [index, line] of content.split('\n').entries()) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line) as Row;
        const role = row.role ?? row.message?.role;
        if (role !== 'assistant') continue;
        const text = extractAssistantText(row.message?.content ?? row.content);
        if (!text) continue;
        const id = typeof row.id === 'string' ? row.id : `cursor-reply-${index}`;
        const truncated = text.length > 100_000;
        const clipped = text.slice(0, 100_000);
        replies.push({
          id,
          timestamp: typeof row.timestamp === 'string' ? row.timestamp : '',
          model: null,
          content: clipped,
          raw: { id, role: 'assistant', content: clipped },
          truncated,
        });
      } catch {
        /* Ignore partial trailing line. */
      }
    }
    return { replies: replies.slice(-30).reverse(), limited };
  } catch {
    return { replies: [], limited: false };
  } finally {
    await handle?.close();
  }
}

function withTurnBillingTier(turn: MonitorTimedUsageEvent, billingTier?: BillingTierResolver): MonitorTimedUsageEvent {
  const tier = billingTier?.(turn.model || turn.requestedModel || '', promptTokens(turn.tokens), turn.serviceTier);
  if (!tier) return turn;
  const tokens = { ...turn.tokens };
  addBilledTokens(tokens, tier, turn.tokens);
  return { ...turn, tokens };
}

/**
 * Used by `provider-token-usage.service.ts` to report Cursor context-window usage from live
 * captured model calls or local `store.db` `ConversationTokenDetails`.
 */
export async function readCursorLatestTokenUsage(
  session: { session_id: string; provider_session_id?: string | null; project_path?: string | null; model?: string | null },
  options?: { appDataDir?: string; cursorHome?: string },
): Promise<CursorTokenBudget> {
  const providerSessionId = safeId(session.provider_session_id) || safeId(session.session_id) || '';
  const [records, storeDetails] = await Promise.all([
    loadCursorRecordsForSession(session, options?.appDataDir),
    readCursorStoreTokenDetails(providerSessionId, { projectPath: session.project_path, cursorHome: options?.cursorHome }),
  ]);

  const latestCall = [...records].reverse().find(record => record.kind === 'model_call')
    ?? [...records].reverse().find(record => record.kind === 'turn_result');
  const inferredWindow = inferCursorContextWindow(latestCall?.model || latestCall?.requestedModel || storeDetails?.lastUsedModel || session.model);
  const contextWindow = storeDetails?.maxTokens && storeDetails.maxTokens > 0 ? storeDetails.maxTokens : inferredWindow;

  if (latestCall) {
    return buildCursorTokenBudget(latestCall.tokens, contextWindow);
  }
  if (storeDetails && storeDetails.usedTokens > 0) {
    return {
      used: storeDetails.usedTokens,
      total: contextWindow,
      inputTokens: storeDetails.usedTokens,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      cacheTokens: 0,
      breakdown: {
        input: storeDetails.usedTokens,
        output: 0,
      },
    };
  }
  return {
    used: 0,
    total: contextWindow,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    cacheTokens: 0,
    breakdown: {
      input: 0,
      output: 0,
    },
  };
}

/**
 * Used by `token-monitor.service.ts` to inspect persisted Cursor usage captures, local `store.db`
 * metadata and transcript replies for session summaries and detailed snapshots.
 */
export async function readCursorMonitor(
  session: Row,
  options?: {
    billingTier?: BillingTierResolver;
    includeReplies?: boolean;
    appDataDir?: string;
    cursorHome?: string;
  },
) {
  const configuredModel = cleanModelLabel(session.model);
  const providerSessionId = safeId(session.provider_session_id) || safeId(session.session_id) || '';
  const [records, storeDetails, transcript] = await Promise.all([
    loadCursorRecordsForSession(session, options?.appDataDir),
    readCursorStoreTokenDetails(providerSessionId, { projectPath: session.project_path, cursorHome: options?.cursorHome }),
    options?.includeReplies === false
      ? Promise.resolve({ replies: [], limited: false })
      : readCursorTranscriptReplies(session.jsonl_path),
  ]);

  const { turns, recordedModels, reportedModels, returnedModel } = reconstructTurnsFromRecords(records);
  if (storeDetails?.lastUsedModel && !recordedModels.includes(storeDetails.lastUsedModel)) {
    recordedModels.push(storeDetails.lastUsedModel);
  }

  let totals: MonitorTokens | null = null;
  if (turns.length > 0) {
    const sum = emptyMonitorTokens();
    for (const turn of turns) {
      sum.input += turn.tokens.input;
      sum.output += turn.tokens.output;
      sum.cacheRead += turn.tokens.cacheRead;
      sum.cacheWrite += turn.tokens.cacheWrite;
      sum.reasoning += turn.tokens.reasoning;
      sum.total += turn.tokens.total;
    }
    totals = sum;
  }

  const attribution = buildSessionModelUsage({
    totals,
    turns,
    recordedModels,
    reportedModels,
    configuredModel,
    billingTier: options?.billingTier,
  });

  const cachePromptBasis = totals ? totals.input + totals.cacheRead + totals.cacheWrite : 0;
  const cacheReadShare = totals && (totals.cacheRead > 0 || totals.cacheWrite > 0) && cachePromptBasis > 0
    ? totals.cacheRead / cachePromptBasis
    : null;

  let usageNote: string | undefined;
  if (totals) {
    usageNote = 'Cursor 用量来自 CLI 实时流式事件逐次模型调用累计，缓存单独报告；长上下文超 200K 按官方档位计价。';
  } else if (storeDetails && storeDetails.usedTokens > 0) {
    const windowLabel = storeDetails.maxTokens > 0 ? ` / ${storeDetails.maxTokens.toLocaleString()}` : '';
    usageNote = `此 Cursor 会话在启用实时用量采集前运行；本地 store.db 仅保存当前上下文占用（${storeDetails.usedTokens.toLocaleString()}${windowLabel}），不含历史逐轮输入/输出/缓存明细。继续对话或新建会话后将自动统计完整 Token 与费用。`;
  } else {
    usageNote = '此 Cursor 会话尚未记录到模型调用用量；发送新消息后将自动采集 Token 与费用。';
  }

  // Verify whether any local Cursor record exists at all so nonexistent/empty rows stay honest.
  const hasAnyRecord = turns.length > 0
    || Boolean(storeDetails)
    || transcript.replies.length > 0
    || Boolean(session.jsonl_path && await stat(session.jsonl_path).catch(() => null));

  const replyModels: ReplyModelEvidence[] = [];

  return {
    sessionId: session.session_id,
    provider: session.provider,
    configuredModel,
    returnedModel,
    checkedAt: Date.now(),
    status: hasAnyRecord ? 'ok' : 'unavailable',
    ...(hasAnyRecord ? {} : { reason: 'Cursor 会话记录暂不可读，发送新消息后将自动采集用量' }),
    replies: transcript.replies,
    cacheReadShare,
    usage: turns.slice(-60).reverse().map(turn => withTurnBillingTier(turn, options?.billingTier)),
    turns,
    replyModels,
    totals,
    totalsScope: totals ? 'session' : 'unavailable',
    speed: attribution.speed,
    latestSpeed: attribution.latestSpeed,
    timedOutputTokens: attribution.timedOutputTokens,
    timedDurationMs: attribution.timedDurationMs,
    modelUsage: attribution.modelUsage,
    limited: transcript.limited,
    recordedModels,
    reportedModels,
    usageNote,
    alerts: [],
  };
}
