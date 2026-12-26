import { createHash } from 'node:crypto';
import { open, readFile } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';

import { Agent, fetch as directFetch } from 'undici';

import { getThinkTranslateMonitorSummary } from '@/modules/antigravity/index.js';
import { getConnection, sessionsDb } from '@/modules/database/index.js';
import { AppError, buildLookupMap, findApplicationRoot, getModuleDirectory, normalizeSessionName } from '@/shared/index.js';
import type {
  AnyRecord as Row,
  MonitorPricing,
  MonitorThinkTranslateSummary,
  MonitorTimedUsageEvent,
  MonitorTokens as Tokens,
  MonitorUsageLedger,
  ReplyModelEvidence,
} from '@/shared/index.js';

import { isCompressedTranscript, readCompressedTranscript, readSessionHistory } from './session-history.service.js';
import { readAntigravityMonitor } from './antigravity-monitor.service.js';
import { readCursorMonitor } from './cursor-monitor.service.js';
import {
  addBilledTokens,
  aggregateGlobalModelUsage,
  parseMonitorTimestampMs,
  buildSessionModelUsage,
  promptTokens,
} from './model-usage.service.js';
import type { BillingTierResolver } from './model-usage.service.js';
import { readResponseCapture } from './response-capture.service.js';
import { PARSER_FILE, usedParserCode } from './parser-source.service.js';
import { pricingService } from './pricing.service.js';
import { recordUsage, supplementModels, usageSummary } from './lifetime.service.js';
import { scanSupplementalUsage, supplementalScanTime } from './supplemental-usage.service.js';

type UsageEvent = { kind: string; timestamp: string; tokens?: Tokens; tools?: string[] };
const appRoot = findApplicationRoot(getModuleDirectory(import.meta.url));
const vendorRoot = path.join(appRoot, 'plugins/token-monitor/vendor');
const parser = createRequire(import.meta.url)(path.join(vendorRoot, 'session-detail.cjs')) as {
  parseCodexTranscript(text: string): UsageEvent[];
  parseClaudeTranscript(text: string): UsageEvent[];
};
// `usedCode` hashes the upstream declarations this adapter runs; scripts/token-monitor-parser.ts writes it.
const provenance = JSON.parse(await readFile(path.join(vendorRoot, 'provenance.json'), 'utf8')) as { version: string; commit: string; repository: string; usedCode: Record<string, string> };
const MAX_BYTES = 4 * 1024 * 1024;
const UPSTREAM_API = 'https://api.github.com/repos/Javis603/token-monitor';
const UPSTREAM_HEADERS = { Accept: 'application/vnd.github+json', 'User-Agent': 'mintcli-token-monitor' };
const HOUR_MS = 3600000;
const RETRY_MS = 300000;
/** The first supplemental scan can take a while; the dashboard shows what is known and refreshes later. */
const SCAN_WAIT_MS = 5000;
/** How old the ledger may get while only the monitor dialog, which polls every 15 seconds, is open. */
const LEDGER_REFRESH_MS = 60_000;
/** The records of the newest replies still change while they are written, so every poll gets them again. */
const UNSETTLED_REPLY_MODELS = 5;

/**
 * Cuts a reply index down to what a polling page does not have yet. The `tag`
 * of an answer stands for its settled records; a page that sends it back as
 * `known` gets only the records after those, unless they have changed since.
 */
function replyModelsAfter(models: ReplyModelEvidence[], known = ''): { from: number; models: ReplyModelEvidence[]; tag: string } {
  const tagOf = (count: number) => `${count}-${createHash('sha1').update(JSON.stringify(models.slice(0, count))).digest('base64url')}`;
  const knownCount = Number.parseInt(known, 10) || 0;
  const from = knownCount <= models.length && tagOf(knownCount) === known ? knownCount : 0;
  return { from, models: models.slice(from), tag: tagOf(Math.max(0, models.length - UNSETTLED_REPLY_MODELS)) };
}

/** Reads public upstream metadata; a direct connection is tried only after a configured proxy fails. */
async function readUpstreamJson(url: string, timeoutMs = 5000): Promise<Row> {
  try {
    const response = await fetch(url, { headers: UPSTREAM_HEADERS, signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
    if (!response.ok) throw Object.assign(new Error('upstream request failed'), { status: response.status });
    return await response.json() as Row;
  } catch (error) {
    if (!process.env.HTTPS_PROXY && !process.env.https_proxy && !process.env.ALL_PROXY && !process.env.all_proxy) throw error;
    const dispatcher = new Agent();
    try {
      const response = await directFetch(url, { dispatcher, headers: UPSTREAM_HEADERS, signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
      if (!response.ok) throw Object.assign(new Error('upstream request failed'), { status: response.status });
      return await response.json() as Row;
    } finally { await dispatcher.destroy(); }
  }
}

/**
 * Lists the declarations of the two parsers this adapter calls that differ in a newer release.
 * The result is null when that could not be checked yet. A file that is gone counts as changed.
 */
async function changedParserCode(tag: string): Promise<string[] | null> {
  try {
    const file = await readUpstreamJson(`${UPSTREAM_API}/contents/${PARSER_FILE}?ref=${encodeURIComponent(tag)}`, 15000);
    if (file.encoding !== 'base64' || typeof file.content !== 'string' || !file.content) return null;
    const pinned = provenance.usedCode, latest = usedParserCode(Buffer.from(file.content, 'base64').toString('utf8'));
    return [...new Set([...Object.keys(pinned), ...Object.keys(latest)])].filter(name => pinned[name] !== latest[name]).sort();
  } catch (error) {
    return (error as { status?: number }).status === 404 ? [PARSER_FILE] : null;
  }
}

function codexTitleIndexPath(transcript: string): string | null {
  if (!path.isAbsolute(transcript) || !/\.(?:jsonl|jsonl\.zst)$/.test(transcript)) return null;
  let directory = path.dirname(transcript);
  while (path.dirname(directory) !== directory) {
    const storage = path.basename(directory);
    if (storage === 'sessions' || storage === 'archived_sessions') {
      return path.join(path.dirname(directory), 'session_index.jsonl');
    }
    directory = path.dirname(directory);
  }
  return null;
}

async function historyTitle(session: Row, titleIndexes: Map<string, Promise<Map<string, string>>>): Promise<string> {
  const existingTitle = session.custom_name || session.session_id;
  const isPlaceholder = (session.provider === 'codex' && session.custom_name === 'Untitled Codex Session')
    || (session.provider === 'claude' && session.custom_name === 'Untitled Claude Session')
    || (session.provider === 'cursor' && session.custom_name === 'Untitled Cursor Session')
    || (session.provider === 'antigravity' && (session.custom_name === 'Conversation' || session.custom_name === 'Untitled Antigravity Session'));
  if (session.custom_name && !isPlaceholder) return existingTitle;

  // Use the indexed project directory for otherwise untitled rows. Accept persisted Windows paths too.
  const projectPath = typeof session.project_path === 'string' ? session.project_path : '';
  const projectName = /^[A-Za-z]:[\\/]|^\\\\/.test(projectPath) ? path.win32.basename(projectPath) : path.basename(projectPath);
  const fallback = normalizeSessionName(projectName, existingTitle);
  if (session.provider !== 'codex' || !session.provider_session_id || !session.jsonl_path) return fallback;

  // The indexed rollout identifies the owning home. Keep titles scoped to that
  // home and join on the provider thread ID, which can differ from the app ID.
  const indexPath = codexTitleIndexPath(session.jsonl_path);
  if (!indexPath) return fallback;
  let index = titleIndexes.get(indexPath);
  if (!index) {
    index = buildLookupMap(indexPath, 'id', 'thread_name');
    titleIndexes.set(indexPath, index);
  }
  return normalizeSessionName((await index).get(session.provider_session_id), fallback);
}

function number(value: unknown) { return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0; }
function codexTokens(value: Row): Tokens {
  const cacheRead = number(value.cached_input_tokens ?? value.input_tokens_details?.cached_tokens);
  const output = number(value.output_tokens ?? value.completion_tokens);
  const input = number(value.input_tokens ?? value.prompt_tokens);
  return { input: Math.max(0, input - cacheRead), output, cacheRead, cacheWrite: 0,
    reasoning: number(value.reasoning_output_tokens ?? value.output_tokens_details?.reasoning_tokens), total: input + output };
}
function textContent(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  // Only text actually returned to the user; tool payloads and private reasoning are not replies.
  return value.filter(part => part?.type === 'text' || part?.type === 'output_text').map(part => part.text || '').join('\n');
}
function usageFields(value: Row): Row {
  const result: Row = {};
  for (const [key, field] of Object.entries(value)) {
    if (typeof field === 'number' && /(?:tokens|input|output)/.test(key) && Number.isFinite(field)) result[key] = field;
    else if (field && typeof field === 'object' && !Array.isArray(field) && /(?:tokens_details)/.test(key)) {
      result[key] = Object.fromEntries(Object.entries(field).filter(([, item]) => typeof item === 'number' && Number.isFinite(item)));
    }
  }
  return result;
}
function sumTokens(events: UsageEvent[]): Tokens {
  const total: Tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0 };
  for (const event of events) if (event.tokens) for (const key of Object.keys(total) as Exclude<keyof Tokens, 'cacheWrite1h' | 'billing'>[]) total[key] += event.tokens[key];
  return total;
}

// Account hints refer to the connection requested for a timed run. Never infer historical accounts.
function dailyUsage(sessionId: string, turns: MonitorTimedUsageEvent[], billingTier?: BillingTierResolver) {
  const windows = sessionsDb.accountWindows(sessionId);
  const buckets = new Map<string, { day: string; account: string; model: string; tokens: Tokens }>();
  let cursor = 0;
  for (const turn of [...turns].sort((a,b) => (parseMonitorTimestampMs(a.timestamp) ?? 0) - (parseMonitorTimestampMs(b.timestamp) ?? 0))) {
    const time = parseMonitorTimestampMs(turn.timestamp);
    if (!time || time > 8640000000000000) continue;
    while (cursor < windows.length && windows[cursor].ended < time) cursor++;
    const active = windows[cursor];
    const account = active && active.started <= time && (!windows[cursor + 1] || windows[cursor + 1].started > time)
      ? active.account : '未归属';
    const day = new Date(time).toISOString().slice(0,10);
    const model = turn.model || turn.requestedModel || '未知';
    const key = JSON.stringify([day,account,model]);
    const entry = buckets.get(key) ?? {day,account,model,tokens: sumTokens([])};
    for (const name of Object.keys(entry.tokens) as (keyof Tokens)[]) {
      if (name !== 'cacheWrite1h' && name !== 'billing') entry.tokens[name] = (entry.tokens[name] ?? 0) + (turn.tokens[name] ?? 0);
    }
    entry.tokens.cacheWrite1h = (entry.tokens.cacheWrite1h ?? 0) + (turn.tokens.cacheWrite1h ?? 0);
    const tier = billingTier?.(model, promptTokens(turn.tokens), turn.serviceTier);
    if (tier) addBilledTokens(entry.tokens, tier, turn.tokens);
    buckets.set(key,entry);
  }
  return [...buckets.values()];
}

/** Copies a request with its surcharge tier, so the inspector prices single turns like the totals. */
function withBillingTier(turn: MonitorTimedUsageEvent, billingTier?: BillingTierResolver): MonitorTimedUsageEvent {
  const tier = billingTier?.(turn.model || turn.requestedModel || '', promptTokens(turn.tokens), turn.serviceTier);
  if (!tier) return turn;
  const tokens = { ...turn.tokens };
  addBilledTokens(tokens, tier, turn.tokens);
  return { ...turn, tokens };
}

function untimedFallbackTurns(events: UsageEvent[]): MonitorTimedUsageEvent[] {
  return events
    .filter((event): event is UsageEvent & { tokens: Tokens } => event.kind === 'turn' && Boolean(event.tokens))
    .map(event => ({
      kind: 'turn',
      timestamp: event.timestamp,
      tokens: event.tokens,
      model: null,
      requestedModel: null,
      durationMs: null,
      tokensPerSec: null,
      ...(event.tools ? { tools: event.tools } : {}),
    }));
}

const parsedHistoryMemo = new WeakMap<object, { usage: UsageEvent[]; cumulative: Tokens | null }>();

function parseProjectedHistory(history: { projected: string }, provider: string): { usage: UsageEvent[]; cumulative: Tokens | null } {
  const hit = parsedHistoryMemo.get(history);
  if (hit) return hit;
  const events = provider === 'codex'
    ? parser.parseCodexTranscript(history.projected)
    : parser.parseClaudeTranscript(history.projected);
  let cumulative: Tokens | null = null;
  if (provider === 'codex') {
    for (const line of history.projected.split('\n')) {
      if (!line) continue;
      const row = JSON.parse(line) as Row;
      if (row.payload?.info?.total_token_usage) {
        cumulative = codexTokens(row.payload.info.total_token_usage);
      }
    }
  }
  const computed = {
    usage: events.filter(event => event.kind === 'turn' && event.tokens),
    cumulative,
  };
  parsedHistoryMemo.set(history, computed);
  return computed;
}

async function readCodexCaptureFallback(sessionId: string, configuredModel: string | null) {
  const captured = await readResponseCapture(sessionId);
  const validName = (v: unknown): string | null =>
    typeof v === 'string' && v.trim() && v.length <= 256 && !v.trim().startsWith('<') ? v.trim() : null;
  const reportedSet = new Set<string>();
  const seenIds = new Set<string>();
  const replyModels: ReplyModelEvidence[] = [];
  for (const record of captured) {
    const model = validName(record.model);
    if (model) reportedSet.add(model);
    if (record.kind === 'response' && Array.isArray(record.itemIds)) {
      const ids = record.itemIds.filter((id): id is string => typeof id === 'string' && !!id && !seenIds.has(id));
      if (ids.length > 0) {
        ids.forEach(id => seenIds.add(id));
        replyModels.push({
          messageIds: ids,
          timestamp: record.timestamp,
          requestedModel: validName(configuredModel),
          reportedModel: model,
        });
      }
    }
  }
  const latestCapture = [...captured].reverse().find(record => record.kind !== 'end');
  return {
    reportedModels: [...reportedSet],
    returnedModel: validName(latestCapture?.model),
    replyModels,
  };
}

/** Model labels whose list prices a monitor payload needs (per-model rows plus the session's own labels). */
function pricedModelNames(rows: Row[]): string[] {
  const names = new Set<string>();
  for (const row of rows) {
    for (const item of Array.isArray(row?.modelUsage) ? row.modelUsage : []) if (typeof item?.model === 'string') names.add(item.model);
    for (const name of [row?.returnedModel, row?.configuredModel]) if (typeof name === 'string' && name) names.add(name);
  }
  return [...names];
}

const defaultMonitorDependencies = {
  getSession: (id: string) => sessionsDb.getSessionById(id) ?? sessionsDb.getSessionByProviderSessionId(id),
  listSessions: () => sessionsDb.getMonitorSessions(),
  readThinkTranslate: (): Promise<MonitorThinkTranslateSummary | undefined> => getThinkTranslateMonitorSummary(),
  readPricing: (models: string[]) => pricingService.pricing(models),
  billingTiers: () => pricingService.billingTiers(),
  scanSupplement: scanSupplementalUsage,
  readLedger: usageSummary,
};

/** Used by monitoring routes and focused tests; reads only DB-indexed transcripts, never caller-supplied paths. */
export function createTokenMonitorService(
  dependencies: {
    getSession: (id: string) => Row | null;
    listSessions?: () => Row[];
    readThinkTranslate?: () => Promise<MonitorThinkTranslateSummary | undefined>;
    readPricing?: (models: string[]) => Promise<MonitorPricing>;
    billingTiers?: () => Promise<BillingTierResolver>;
    scanSupplement?: (billingTier?: BillingTierResolver) => Promise<void>;
    readLedger?: typeof usageSummary;
  } = defaultMonitorDependencies,
) {
  // Prices are optional decoration: a pricing failure must never hide token usage.
  const withPricing = async <T extends Row>(payload: T, rows: Row[]): Promise<T & { pricing?: MonitorPricing }> => {
    const pricing = await dependencies.readPricing?.(pricedModelNames(rows)).catch(() => undefined);
    return pricing ? { ...payload, pricing } : payload;
  };
  const readBillingTier = async () => dependencies.billingTiers?.().catch(() => undefined);
  // The ledger is priced from stored token counts, so later price-table updates also cover old usage.
  async function ledger(translation?: MonitorThinkTranslateSummary): Promise<MonitorUsageLedger> {
    if (!dependencies.readLedger) return { providers: [], supplement: [], scanning: false };
    const pricing = await dependencies.readPricing?.(supplementModels(translation)).catch(() => undefined);
    return { ...dependencies.readLedger(pricing, translation), scanning: supplementalScanTime() === 0 };
  }
  // Coalesce release checks across tabs and users; network failure is cached briefly, not reported as up-to-date.
  let releaseCache: { expires: number; value: Row } | null = null;
  let releasePending: Promise<Row> | null = null;
  async function collect(sessions: Row[], projectPath?: string, accounting = false) {
    const results: Row[] = [];
    const titleIndexes = new Map<string, Promise<Map<string, string>>>();
    const billingTier = await readBillingTier();
    // Bound disk/network concurrency; a broken or unreadable conversation must not hide the rest.
    for (let offset = 0; offset < sessions.length; offset += 3) {
      results.push(...await Promise.all(sessions.slice(offset, offset + 3).map(async session => {
        const base = { sessionId: session.session_id, provider: session.provider, title: accounting ? '' : await historyTitle(session, titleIndexes),
          projectPath: session.project_path, archived: Boolean(session.isArchived), updatedAt: session.updated_at,
          configuredModel: session.model || null };
        try {
          if (accounting && session.provider === 'opencode') {
            const { providerTokenUsageService } = await import('@/modules/providers/index.js');
            const usage = await providerTokenUsageService.getSessionTokenUsage(session.session_id);
            // The provider exposes a total but insufficient cache/model attribution for billing.
            return { ...base, status: 'ok', totals: { total: usage.used }, modelUsage: [] };
          }
          if (session.provider === 'antigravity') {
            const snapshot = await readAntigravityMonitor(session);
            return {
              ...base,
              status: snapshot.status,
              recordedModels: snapshot.recordedModels,
              reportedModels: snapshot.reportedModels,
              returnedModel: snapshot.returnedModel,
              totals: snapshot.totals,
              totalsScope: snapshot.totalsScope,
              speed: snapshot.speed,
              timedOutputTokens: snapshot.timedOutputTokens,
              timedDurationMs: snapshot.timedDurationMs,
              modelUsage: snapshot.modelUsage,
            };
          }
          if (session.provider === 'cursor') {
            const snapshot = await readCursorMonitor(session, { billingTier, includeReplies: false });
            return {
              ...base,
              status: snapshot.status,
              recordedModels: snapshot.recordedModels,
              reportedModels: snapshot.reportedModels,
              returnedModel: snapshot.returnedModel,
              totals: snapshot.totals,
              totalsScope: snapshot.totalsScope,
              ...(projectPath && snapshot.turns.length ? { daily: dailyUsage(session.session_id, snapshot.turns, billingTier) } : {}),
              speed: snapshot.speed,
              timedOutputTokens: snapshot.timedOutputTokens,
              timedDurationMs: snapshot.timedDurationMs,
              modelUsage: snapshot.modelUsage,
            };
          }
          if (!['codex', 'claude'].includes(session.provider)) throw new Error('unavailable');
          if (!session.jsonl_path) {
            if (!accounting && session.provider === 'codex') {
              const fallback = await readCodexCaptureFallback(session.session_id, base.configuredModel);
              if (fallback.reportedModels.length > 0) {
                return {
                  ...base,
                  status: 'ok',
                  recordedModels: [],
                  reportedModels: fallback.reportedModels,
                  returnedModel: fallback.returnedModel,
                  totals: null,
                  totalsScope: 'session',
                  speed: null,
                  timedOutputTokens: 0,
                  timedDurationMs: 0,
                  modelUsage: [],
                };
              }
            }
            throw new Error('unavailable');
          }
          const history = await readSessionHistory(session.session_id, session.jsonl_path, session.provider);
          const { usage, cumulative } = parseProjectedHistory(history, session.provider);
          const totals = cumulative || (usage.length ? sumTokens(usage) : null);
          const turns = history.timedTurns.length ? history.timedTurns : untimedFallbackTurns(usage);
          if (session.provider === 'claude' && totals) {
            totals.reasoning = turns.reduce((sum, turn) => sum + (turn.reasoningTokens ?? 0), 0);
          }
          const attribution = buildSessionModelUsage({
            totals,
            turns,
            recordedModels: history.recordedModels,
            reportedModels: history.reportedModels,
            configuredModel: base.configuredModel,
            billingTier,
          });
          return {
            ...base,
            status: 'ok',
            recordedModels: history.recordedModels,
            reportedModels: history.reportedModels,
            totals,
            totalsScope: 'session',
            ...(projectPath ? { daily: dailyUsage(session.session_id, turns, billingTier) } : {}),
            speed: attribution.speed,
            timedOutputTokens: attribution.timedOutputTokens,
            timedDurationMs: attribution.timedDurationMs,
            modelUsage: attribution.modelUsage,
          };
        } catch {
          return { ...base, status: 'unavailable', recordedModels: [], reportedModels: [], totals: null, totalsScope: 'unavailable', speed: null, timedOutputTokens: 0, timedDurationMs: 0, modelUsage: [] };
        }
      })));
    }
    return results;
  }

  async function checkpoint(sessions: Row[]) {
    if (!sessions.length) return 0;
    const db = getConnection();
    const rows = await collect(sessions, undefined, true);
    if (!rows.some(row => row.totals?.total > 0)) return rows.filter(row => !row.totals).length;
    const pricing = await dependencies.readPricing?.(pricedModelNames(rows)).catch(() => undefined);
    // Never reopen the database or cross into a different installation after shutdown.
    if (!db.open) return sessions.length;
    // A transcript re-indexed after removal may have a different app id.
    recordUsage(rows.map((row, i) => ({ ...row, sessionId: sessions[i].provider_session_id || row.sessionId })), pricing);
    return rows.filter(row => !row.totals).length;
  }

  // Background backfill and simultaneous dashboard requests share one bounded scan.
  let pending: Promise<number> | undefined;
  async function readReplyModels(sessionId: string): Promise<{ status: string; models: ReplyModelEvidence[] }> {
    const session = dependencies.getSession(sessionId);
    if (!session) throw new AppError('Session not found', { code: 'SESSION_NOT_FOUND', statusCode: 404 });
    if (session.provider === 'antigravity') return { status: 'ok', models: (await readAntigravityMonitor(session)).replyModels };
    if (session.provider === 'cursor') return { status: 'ok', models: (await readCursorMonitor(session, { includeReplies: false })).replyModels };
    const unavailable = { status: 'unavailable', models: [] };
    if (!['codex', 'claude'].includes(session.provider)) return unavailable;
    if (!session.jsonl_path) {
      if (session.provider !== 'codex') return unavailable;
      const { replyModels } = await readCodexCaptureFallback(sessionId, session.model || null);
      return replyModels.length > 0 ? { status: 'ok', models: replyModels } : unavailable;
    }
    try { return { status: 'ok', models: (await readSessionHistory(sessionId, session.jsonl_path, session.provider)).replyModels }; }
    catch { return unavailable; }
  }
  const service = {
    checkpoint,
    async lifetime() {
      const db = getConnection();
      pending ??= checkpoint(dependencies.listSessions?.() ?? []).finally(() => { pending = undefined; });
      const missing = await pending;
      if (!db.open) throw new Error('Usage database closed');
      const scan = dependencies.scanSupplement?.(await readBillingTier())
        .catch(error => console.warn('[Usage] Supplemental scan failed', error instanceof Error ? error.message : error));
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([scan, new Promise(resolve => { timer = setTimeout(resolve, SCAN_WAIT_MS); })]);
      clearTimeout(timer);
      const thinkTranslate = await dependencies.readThinkTranslate?.().catch(() => undefined);
      if (!db.open) throw new Error('Usage database closed');
      return { ...await ledger(thinkTranslate), missing, checkedAt: Date.now() };
    },
    async sessions(projectPath?: string) {
      const sessions = (dependencies.listSessions?.() || []).filter(row => !projectPath || row.project_path === projectPath);
      const results = await collect(sessions, projectPath);
      const { models, summary } = aggregateGlobalModelUsage(results);
      // The dialog may be opened without the usage dashboard, so it keeps the ledger current by itself.
      // This runs after `collect`, whose cached transcripts it reuses, and never delays the list.
      if (!projectPath && dependencies.readLedger && Date.now() - supplementalScanTime() > LEDGER_REFRESH_MS) {
        void service.lifetime().catch(error => console.warn('[Usage] Ledger refresh failed', error instanceof Error ? error.message : error));
      }
      const thinkTranslate = await dependencies.readThinkTranslate?.().catch(() => undefined);
      const totals = projectPath || !dependencies.readLedger ? undefined : await ledger(thinkTranslate).catch(() => undefined);
      return withPricing({
        sessions: results,
        models,
        summary,
        ...(thinkTranslate ? { thinkTranslate } : {}),
        ...(totals ? { ledger: totals } : {}),
        checkedAt: Date.now(),
      }, [...results, ...(thinkTranslate ? [{ modelUsage: thinkTranslate.models }] : [])]);
    },
    async updates() {
      if (releaseCache && releaseCache.expires > Date.now()) return releaseCache.value;
      if (releasePending) return releasePending;
      releasePending = (async () => {
        const checkedAt = Date.now();
        let value: Row;
        let cacheMs = 6 * HOUR_MS;
        try {
          const body = await readUpstreamJson(`${UPSTREAM_API}/releases/latest`);
          const latestVersion = typeof body.tag_name === 'string' ? body.tag_name.replace(/^v/, '') : '';
          if (!/^\d+\.\d+\.\d+(?:[-+].*)?$/.test(latestVersion)) throw new Error('invalid release');
          const a = latestVersion.split('.').map(Number), b = provenance.version.split('.').map(Number);
          const newer = a[0] > b[0] || a[0] === b[0] && (a[1] > b[1] || a[1] === b[1] && a[2] > b[2]);
          // The user wants reminders for necessary updates only: those that change code this adapter runs.
          const changed = newer ? await changedParserCode(String(body.tag_name)) : [];
          if (!changed) cacheMs = RETRY_MS;
          value = {
            checkedAt, installedVersion: provenance.version, latestVersion, updateAvailable: newer,
            parserChanged: changed ? changed.length > 0 : null, parserChangedCode: changed ?? [],
            status: 'ok', url: provenance.repository + '/releases/latest',
          };
        } catch {
          cacheMs = RETRY_MS;
          value = { checkedAt, installedVersion: provenance.version, latestVersion: null, updateAvailable: false, parserChanged: null, parserChangedCode: [], status: 'unavailable', url: provenance.repository + '/releases' };
        }
        releaseCache = { value, expires: Date.now() + cacheMs };
        return value;
      })().finally(() => { releasePending = null; });
      return releasePending;
    },
    /** Used by the chat page's poll; `known` is the `tag` of the answer the page already has. */
    async replyModels(sessionId: string, known?: string) {
      const { status, models } = await readReplyModels(sessionId);
      return { sessionId, status, ...replyModelsAfter(models, known) };
    },
    async snapshot(sessionId: string) {
      const result = await service.sessionSnapshot(sessionId) as Row;
      return withPricing(result, [result]);
    },
    async sessionSnapshot(sessionId: string) {
      const session = dependencies.getSession(sessionId);
      if (!session) throw new AppError('Session not found', { code: 'SESSION_NOT_FOUND', statusCode: 404 });
      const base = { sessionId, provider: session.provider, configuredModel: session.model || null, checkedAt: Date.now(), returnedModel: null as string | null };
      if (session.provider === 'antigravity') {
        try { return await readAntigravityMonitor({ ...session, session_id: sessionId }); }
        catch { return { ...base, status: 'unavailable', reason: 'AGY 原始记录暂不可读，稍后重试', replies: [], usage: [], totals: null, speed: null, latestSpeed: null, timedOutputTokens: 0, timedDurationMs: 0, modelUsage: [], limited: false, alerts: [] }; }
      }
      if (session.provider === 'cursor') {
        try {
          const { turns: _turns, ...snapshot } = await readCursorMonitor(
            { ...session, session_id: sessionId },
            { billingTier: await readBillingTier(), includeReplies: true },
          );
          return snapshot;
        } catch {
          return { ...base, status: 'unavailable', reason: 'Cursor 原始记录暂不可读，稍后重试', replies: [], usage: [], totals: null, speed: null, latestSpeed: null, timedOutputTokens: 0, timedDurationMs: 0, modelUsage: [], limited: false, alerts: [] };
        }
      }
      if (!['codex', 'claude'].includes(session.provider)) {
        return { ...base, status: 'unavailable', reason: '此提供商尚未提供可读取的原始回复与用量记录', replies: [], usage: [], totals: null, speed: null, latestSpeed: null, timedOutputTokens: 0, timedDurationMs: 0, modelUsage: [], limited: false, alerts: [] };
      }
      if (!session.jsonl_path) {
        if (session.provider === 'codex') {
          const fallback = await readCodexCaptureFallback(sessionId, base.configuredModel);
          if (fallback.reportedModels.length > 0) {
            return {
              ...base,
              returnedModel: fallback.returnedModel,
              reportedModels: fallback.reportedModels,
              recordedModels: [],
              status: 'unavailable',
              reason: '本地会话转录路径缺失，已从响应捕获记录恢复真实返回模型（无正文与 token 计数）',
              replies: [],
              usage: [],
              totals: null,
              speed: null,
              latestSpeed: null,
              timedOutputTokens: 0,
              timedDurationMs: 0,
              modelUsage: [],
              limited: false,
              alerts: [],
            };
          }
        }
        return { ...base, status: 'unavailable', reason: '原始记录尚未生成或暂不可读，稍后自动重试', replies: [], usage: [], totals: null, speed: null, latestSpeed: null, timedOutputTokens: 0, timedDurationMs: 0, modelUsage: [], limited: false, alerts: [] };
      }
      let content: string, limited: boolean;
      try {
        if (isCompressedTranscript(session.jsonl_path)) {
          const decoded = await readCompressedTranscript(session.jsonl_path);
          limited = decoded.length > MAX_BYTES;
          content = (limited ? decoded.subarray(decoded.length - MAX_BYTES) : decoded).toString('utf8');
          if (limited) content = content.slice(content.indexOf('\n') + 1);
        } else {
          const file = await open(session.jsonl_path, 'r');
          try {
            const { size } = await file.stat();
            limited = size > MAX_BYTES;
            const buffer = Buffer.alloc(Math.min(size, MAX_BYTES));
            const { bytesRead } = await file.read(buffer, 0, buffer.length, Math.max(0, size - MAX_BYTES));
            content = buffer.subarray(0, bytesRead).toString('utf8');
            if (limited) content = content.slice(content.indexOf('\n') + 1);
          } finally { await file.close(); }
        }
      } catch {
        return { ...base, status: 'unavailable', reason: '原始记录尚未生成或暂不可读，稍后自动重试', replies: [], usage: [], totals: null, speed: null, latestSpeed: null, timedOutputTokens: 0, timedDurationMs: 0, modelUsage: [], limited: false, alerts: [] };
      }
      const rows: Row[] = [];
      for (const line of content.split('\n')) { try { if (line.trim()) { const value = JSON.parse(line); if (value && typeof value === 'object' && !Array.isArray(value)) rows.push(value); } } catch { /* A writer may not have finished the trailing row. */ } }
      const captured = session.provider === 'codex' ? await readResponseCapture(sessionId) : [];
      const newestCaptured = [...captured].reverse();
      const replies = new Map<string, { id: string; timestamp: string; model: string | null; content: string; raw: Row; truncated: boolean }>();
      const seenRows = new Set<string>();
      const seenBlocks = new Set<string>();
      let cumulative: Tokens | null = null;
      let lastError: string | null = null;
      for (const [index, row] of rows.entries()) {
        if (typeof row.uuid === 'string') { if (seenRows.has(row.uuid)) continue; seenRows.add(row.uuid); }
        const payload = row.payload || {};
        if (row.type === 'event_msg' && payload.type === 'token_count' && payload.info?.total_token_usage) cumulative = codexTokens(payload.info.total_token_usage);
        if (row.type === 'monitor_error') lastError = '接口请求失败，请检查接口地址、授权或协议是否需要更新';
        if (row.type === 'monitor_response') lastError = null;
        const message = row.type === 'assistant' ? row.message
          : row.type === 'response_item' && payload.role === 'assistant' ? payload
          : row.type === 'monitor_response' ? payload : null;
        if (!message) continue;
        // A turn_context.model is the requested model. Only response records may establish returnedModel.
        const observed = newestCaptured.find(record => record.kind === 'response' && record.itemIds?.includes(message.id));
        const model = typeof message.model === 'string' && message.model.trim() && message.model.length <= 256
          ? message.model : observed?.model || null;
        base.returnedModel = model;
        lastError = null;
        const text = textContent(message.content);
        if (!text && !model && !message.usage) continue;
        const id = typeof message.id === 'string' ? message.id : String(index);
        const blockKey = id + '\0' + text;
        if (seenBlocks.has(blockKey)) continue;
        seenBlocks.add(blockKey);
        const previous = replies.get(id);
        const fullContent = previous ? previous.content + (text && previous.content ? '\n' : '') + text : text;
        replies.set(id, { id, timestamp: row.timestamp || '', model, content: fullContent.slice(0, 100000),
          // A field allowlist keeps auth, request headers, tool arguments and reasoning out of the inspector.
          raw: { ...(message.id ? { id: message.id } : {}), ...(model ? { model } : {}),
            ...(message.usage ? { usage: usageFields(message.usage) } : {}), role: 'assistant', content: fullContent.slice(0, 100000) }, truncated: fullContent.length > 100000 });
      }
      // A new HTTP response may arrive before the CLI flushes its transcript.
      // A turn marker clears older labels when the current response has no model.
      const latestCapture = newestCaptured.find(record => record.kind !== 'end');
      const latestReply = [...replies.values()].at(-1);
      if (latestCapture && (!latestReply || Date.parse(latestCapture.timestamp) >= Date.parse(latestReply.timestamp))) base.returnedModel = latestCapture.model;
      const history = await readSessionHistory(sessionId, session.jsonl_path, session.provider).catch(() => null);
      let usage: UsageEvent[];
      if (history) {
        const memoized = parseProjectedHistory(history, session.provider);
        usage = memoized.usage;
        if (memoized.cumulative) cumulative = memoized.cumulative;
      } else {
        const events = session.provider === 'codex' ? parser.parseCodexTranscript(content) : parser.parseClaudeTranscript(content);
        usage = events.filter(event => event.kind === 'turn' && event.tokens);
      }
      const totals = cumulative || (usage.length ? sumTokens(usage) : null);
      const recordedModels = history?.recordedModels || [];
      const reportedModels = history?.reportedModels || [];
      const timedTurns = history?.timedTurns.length ? history.timedTurns : untimedFallbackTurns(usage);
      if (session.provider === 'claude' && totals) {
        totals.reasoning = timedTurns.reduce((sum, turn) => sum + (turn.reasoningTokens ?? 0), 0);
      }
      const billingTier = await readBillingTier();
      const attribution = buildSessionModelUsage({
        totals,
        turns: timedTurns,
        recordedModels,
        reportedModels,
        configuredModel: base.configuredModel,
        billingTier,
      });
      const reasoningTokens = session.provider === 'claude' && timedTurns.length && timedTurns.every(turn => turn.reasoningTokens != null)
        ? timedTurns.reduce((sum, turn) => sum + (turn.reasoningTokens ?? 0), 0) : null;
      const cachePromptBasis = totals ? totals.input + totals.cacheRead + totals.cacheWrite : 0;
      const cacheReadShare = totals && (totals.cacheRead > 0 || totals.cacheWrite > 0) && cachePromptBasis > 0
        ? totals.cacheRead / cachePromptBasis : null;
      const alerts = lastError ? [lastError] : [];
      if (replies.size && !usage.length && !cumulative) alerts.push('回复记录未包含 token 用量；接口或 CLI 可能需要更新，请检查协议与版本');
      return {
        ...base,
        status: 'ok',
        replies: [...replies.values()].slice(-30).reverse(),
        cacheReadShare,
        reasoningTokens,
        usage: timedTurns.slice(-60).reverse().map(turn => withBillingTier(turn, billingTier)),
        totals,
        speed: attribution.speed,
        latestSpeed: attribution.latestSpeed,
        timedOutputTokens: attribution.timedOutputTokens,
        timedDurationMs: attribution.timedDurationMs,
        modelUsage: attribution.modelUsage,
        limited,
        totalsScope: history || cumulative || !limited ? 'session' : 'recent',
        recordedModels,
        reportedModels,
        alerts,
      };
    },
  };
  return service;
}
/** Used by the token-monitor routes for the current server instance. */
export const tokenMonitorService = createTokenMonitorService();
