import { createReadStream, existsSync } from 'node:fs';
import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setImmediate as nextTick } from 'node:timers/promises';

import Database from 'better-sqlite3';

import { getConnection, monitorSupplementDb } from '@/modules/database/index.js';
import type { AnyRecord as Row, MonitorTokens } from '@/shared/index.js';

import { getAgyStoragePaths } from './antigravity-monitor.service.js';
import { getCursorCaptureDirectory, readCursorCaptureFileUsage } from './cursor-monitor.service.js';
import { addBilledTokens, emptyMonitorTokens, promptTokens, UNATTRIBUTED_MODEL } from './model-usage.service.js';
import type { BillingTierResolver } from './model-usage.service.js';
import { mergeClaudeUsage, readSessionHistory } from './session-history.service.js';

/**
 * Finds usage that no indexed session reports: AGY native conversations, Codex and Claude subagents,
 * and transcripts missing from the session list. Unchanged files are skipped by size and mtime, so
 * only the first scan reads everything. Only hashed ids, model names and token counts are stored.
 */

/** Part of every stamp; bump it to re-read all files after changing how usage is extracted. */
const SCAN_VERSION = 'v1';
const MAX_RECORD_BYTES = 16 * 1024 * 1024;
/** A running turn has not reached its session's own records yet, so wait before comparing them. */
const SETTLE_MS = 3 * 60_000;
const SLICE_MS = 15;
const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const AGY_DATABASE = new RegExp(`^(${UUID})\\.db$`, 'i');
const CODEX_ROLLOUT = new RegExp(`^rollout-.*-(${UUID})\\.jsonl(?:\\.zst)?$`, 'i');
const CLAUDE_TRANSCRIPT = new RegExp(`^(${UUID})\\.jsonl$`, 'i');

type ModelTokens = Map<string, MonitorTokens>;

/** Hands the event loop back regularly; SQLite and protobuf reads are synchronous. */
function createYield() {
  let started = performance.now();
  return async () => {
    if (performance.now() - started < SLICE_MS) return;
    await nextTick();
    started = performance.now();
  };
}

function addRequest(models: ModelTokens, model: string, tokens: MonitorTokens, billingTier?: BillingTierResolver, serviceTier?: string | null) {
  const total = models.get(model) ?? emptyMonitorTokens();
  models.set(model, total);
  for (const key of ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning', 'total'] as const) total[key] += tokens[key];
  if (tokens.cacheWrite1h) total.cacheWrite1h = (total.cacheWrite1h ?? 0) + tokens.cacheWrite1h;
  const tier = billingTier?.(model, promptTokens(tokens), serviceTier);
  if (tier) addBilledTokens(total, tier, tokens);
}

const usageRows = (models: ModelTokens) => [...models].filter(([, tokens]) => tokens.total > 0).map(([model, tokens]) => ({ model, tokens }));

async function fileStamp(...files: string[]): Promise<{ stamp: string; changedAt: number } | null> {
  const stats = await Promise.all(files.map(file => stat(file).catch(() => null)));
  if (!stats[0]?.isFile()) return null;
  return {
    stamp: [SCAN_VERSION, ...stats.map(info => (info ? `${info.size}:${info.mtimeMs}` : '-'))].join('|'),
    changedAt: Math.max(...stats.map(info => info?.mtimeMs ?? 0)),
  };
}

//----------------- AGY NATIVE CONVERSATIONS ------------
// Protobuf field numbers follow upstream token-monitor v0.112.0
// `src/shared/providers/antigravity/sessionDetail.js` (MIT, shared with Tokscale's AGY parser).

/** First value of each top-level field; an incomplete or malformed message yields no fields. */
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
      const number = Math.floor(tag / 8);
      const wire = tag % 8;
      if (number < 1) return new Map();
      if (wire === 0) {
        const value = varint();
        if (!fields.has(number)) fields.set(number, value);
      } else if (wire === 2) {
        const length = varint();
        if (length > bytes.length - offset) return new Map();
        if (!fields.has(number)) fields.set(number, bytes.subarray(offset, offset + length));
        offset += length;
      } else if (wire === 1 || wire === 5) offset += wire === 1 ? 8 : 4;
      else return new Map();
    }
    return offset === bytes.length ? fields : new Map();
  } catch {
    return new Map();
  }
}

const protoText = (value: unknown) => (value instanceof Uint8Array ? Buffer.from(value).toString('utf8').trim() : '');
const protoCount = (value: unknown) => (typeof value === 'number' && Number.isSafeInteger(value) ? value : 0);

/** Reads each model response of one AGY conversation once, with the model that served it. */
async function readAgyConversation(file: string, pause: () => Promise<void>) {
  const models: ModelTokens = new Map();
  const responses = new Set<string>();
  const db = new Database(file, { readonly: true, fileMustExist: true, timeout: 2000 });
  try {
    const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(row => row.name));
    if (!tables.has('gen_metadata')) return { models, responses, translation: false };
    const workspace = tables.has('trajectory_metadata_blob')
      ? (db.prepare('SELECT data FROM trajectory_metadata_blob WHERE length(data) <= ? LIMIT 1').get(MAX_RECORD_BYTES) as { data?: unknown } | undefined)?.data
      : null;
    const translation = workspace instanceof Uint8Array && Buffer.from(workspace).includes('/agy-translate-');
    for (const row of db.prepare('SELECT data FROM gen_metadata WHERE length(data) <= ? ORDER BY idx').iterate(MAX_RECORD_BYTES) as Iterable<{ data: unknown }>) {
      await pause();
      const generation = protoFields(protoFields(row.data).get(1));
      const usage = protoFields(generation.get(4));
      const responseId = protoText(usage.get(11));
      if (responseId && responses.has(responseId)) continue;
      const input = protoCount(usage.get(2));
      const reasoning = protoCount(usage.get(9));
      const output = Math.max(protoCount(usage.get(3)), protoCount(usage.get(10)) + reasoning);
      const cacheWrite = protoCount(usage.get(4));
      const cacheRead = protoCount(usage.get(5));
      const total = input + output + cacheRead + cacheWrite;
      if (!total) continue;
      if (responseId) responses.add(responseId);
      const model = protoText(generation.get(19)) || protoText(generation.get(21));
      addRequest(models, model && model.length <= 256 ? model : UNATTRIBUTED_MODEL, { input, output, cacheRead, cacheWrite, reasoning, total });
    }
    return { models, responses, translation };
  } finally {
    db.close();
  }
}

type AgyLinks = { conversations: Set<string>; responses: Set<string> };
const agyLinkCache = new Map<string, { stamp: string; links: AgyLinks }>();

/**
 * Lists the native conversations and responses a stored AGY session used. A session that runs through
 * Claude or ACP spreads over many native conversations. The files hold full replies, so this reads the
 * identifier fields only; the look-behind skips the same names quoted inside reply text.
 */
async function readAgyLinks(file: string): Promise<AgyLinks> {
  const current = await fileStamp(file);
  const cached = agyLinkCache.get(file);
  if (cached && cached.stamp === current?.stamp) return cached.links;
  const links: AgyLinks = { conversations: new Set(), responses: new Set() };
  const text = await readFile(file, 'utf8');
  for (const match of text.matchAll(/(?<!\\)"native_conversation_id":\s*"([^"\\]{1,120})"/g)) links.conversations.add(match[1]);
  for (const match of text.matchAll(/(?<!\\)"(acp_session_ids|response_ids)":\s*\[([^\]]*)\]/g)) {
    const target = match[1] === 'response_ids' ? links.responses : links.conversations;
    for (const id of match[2].matchAll(/"([^"\\]{1,256})"/g)) target.add(id[1]);
  }
  if (current) agyLinkCache.set(file, { stamp: current.stamp, links });
  return links;
}

async function scanAgy(stamps: Map<string, string>, now: number) {
  const { messagesDir, sessionDbDir } = getAgyStoragePaths();
  const pause = createYield();
  const ownerByConversation = new Map<string, string>();
  const ownerByResponse = new Map<string, string>();
  for (const name of await readdir(messagesDir).catch(() => [] as string[])) {
    if (!name.endsWith('.json')) continue;
    const session = name.slice(0, -5);
    const owner = monitorSupplementDb.hashIdentity('antigravity', session);
    ownerByConversation.set(session, owner);
    const links = await readAgyLinks(path.join(messagesDir, name)).catch(() => null);
    for (const id of links?.conversations ?? []) if (!ownerByConversation.has(id)) ownerByConversation.set(id, owner);
    for (const id of links?.responses ?? []) ownerByResponse.set(id, owner);
    await pause();
  }
  monitorSupplementDb.linkOwners(new Map([...ownerByConversation].map(([id, owner]) => [monitorSupplementDb.hashIdentity('antigravity', id), owner])));

  for (const name of await readdir(sessionDbDir).catch(() => [] as string[])) {
    const id = AGY_DATABASE.exec(name)?.[1];
    if (!id) continue;
    const file = path.join(sessionDbDir, name);
    const identity = monitorSupplementDb.hashIdentity('antigravity', id);
    const current = await fileStamp(file, `${file}-wal`);
    if (!current || current.stamp === stamps.get(identity) || now - current.changedAt < SETTLE_MS) continue;
    try {
      const { models, responses, translation } = await readAgyConversation(file, pause);
      let owner = ownerByConversation.get(id) ?? null;
      if (!owner) for (const response of responses) if ((owner = ownerByResponse.get(response) ?? null)) break;
      monitorSupplementDb.save({ identity_hash: identity, source: translation ? 'agy-translate' : 'agy', owner_hash: owner,
        stamp: current.stamp, items: 1, usage: usageRows(models) });
    } catch { /* A locked or damaged conversation keeps its last saved usage and is retried next time. */ }
    await pause();
  }
}

// ---------------------------

//----------------- CODEX AND CLAUDE TRANSCRIPTS ------------
async function listFiles(root: string, depth = 8): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const nested = await Promise.all(entries.map(entry => {
    const file = path.join(root, entry.name);
    return entry.isDirectory() ? (depth > 0 ? listFiles(file, depth - 1) : []) : entry.isFile() ? [file] : [];
  }));
  return nested.flat();
}

/** Accounts may share one transcript directory through symlinks, so roots are compared by real path. */
async function realRoots(roots: string[]): Promise<string[]> {
  const resolved = await Promise.all(roots.map(root => realpath(root).catch(() => null)));
  return [...new Set(resolved.filter((root): root is string => root !== null))];
}

async function firstJsonLine(file: string): Promise<Row | null> {
  const stream = createReadStream(file, { encoding: 'utf8' });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) return JSON.parse(line) as Row;
  } catch { /* An unfinished or compressed first line has no readable metadata. */ } finally {
    lines.close();
    stream.destroy();
  }
  return null;
}

async function scanCodex(stamps: Map<string, string>, booked: Set<string>, now: number, billingTier?: BillingTierResolver) {
  const accounts = path.join(process.env.CODEX_CONNECTIONS_ROOT || path.join(os.homedir(), 'connections'), 'accounts');
  const homes = [path.join(os.homedir(), '.codex'), ...(await readdir(accounts).catch(() => [] as string[])).map(id => path.join(accounts, id, '.codex'))];
  const roots = await realRoots(homes.flatMap(home => [path.join(home, 'sessions'), path.join(home, 'archived_sessions')]));
  for (const file of (await Promise.all(roots.map(root => listFiles(root)))).flat()) {
    const id = CODEX_ROLLOUT.exec(path.basename(file))?.[1];
    if (!id) continue;
    const identity = monitorSupplementDb.hashIdentity('codex', id);
    const current = await fileStamp(file);
    if (!current || booked.has(identity) || current.stamp === stamps.get(identity) || now - current.changedAt < SETTLE_MS) continue;
    try {
      const { timedTurns, recordedModels } = await readSessionHistory(id, file, 'codex');
      const models: ModelTokens = new Map();
      // Per-request counters start at zero in a forked thread, unlike a total that may include its parent.
      for (const turn of timedTurns) {
        const model = turn.model || turn.requestedModel || (recordedModels.length === 1 ? recordedModels[0] : UNATTRIBUTED_MODEL);
        addRequest(models, model, turn.tokens, billingTier, turn.serviceTier);
      }
      const origin = (await firstJsonLine(file))?.payload?.source;
      monitorSupplementDb.save({ identity_hash: identity, source: origin?.subagent ? 'codex-subagent' : 'codex-unlisted',
        owner_hash: null, stamp: current.stamp, items: 1, usage: usageRows(models) });
    } catch { /* An unreadable transcript is retried next time. */ }
  }
}

/** Reads the usage of each Claude response once, skipping responses that belong to another transcript. */
async function readClaudeUsage(file: string, skip: Set<string>, billingTier?: BillingTierResolver) {
  const byId = new Map<string, { model: string; usage: Row }>();
  const stream = createReadStream(file, { encoding: 'utf8' });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.includes('"assistant"')) continue;
      let row: Row;
      try { row = JSON.parse(line); } catch { continue; }
      const message = row?.type === 'assistant' ? row.message : null;
      const usage = message?.usage;
      if (!usage || typeof message.model !== 'string' || message.model.startsWith('<')) continue;
      const id = String(message.id || row.uuid || byId.size);
      if (skip.has(id)) continue;
      const known = byId.get(id);
      byId.set(id, { model: message.model, usage: known ? mergeClaudeUsage(known.usage, usage) : usage });
    }
  } finally {
    lines.close();
    stream.destroy();
  }
  const models: ModelTokens = new Map();
  const count = (value: unknown) => (typeof value === 'number' && value > 0 ? value : 0);
  for (const { model, usage } of byId.values()) {
    const [input, output, cacheRead, cacheWrite] = [usage.input_tokens, usage.output_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens].map(count);
    addRequest(models, model, {
      input, output, cacheRead, cacheWrite, reasoning: count(usage.output_tokens_details?.reasoning_tokens), total: input + output + cacheRead + cacheWrite,
      cacheWrite1h: Math.min(cacheWrite, count(usage.cache_creation?.ephemeral_1h_input_tokens)),
    }, billingTier, usage.speed === 'fast' ? 'fast' : null);
  }
  return { models, ids: new Set(byId.keys()) };
}

async function scanClaude(stamps: Map<string, string>, booked: Set<string>, now: number, billingTier?: BillingTierResolver) {
  const accounts = path.join(process.env.CLAUDE_ACCOUNTS_ROOT || path.join(os.homedir(), 'unified', 'claude'), 'accounts');
  const homes = [path.join(os.homedir(), '.claude'), ...(await readdir(accounts).catch(() => [] as string[])).map(id => path.join(accounts, id))];
  const roots = await realRoots(homes.map(home => path.join(home, 'projects')));
  let parentFile = '';
  let parentIds = new Set<string>();
  for (const file of (await Promise.all(roots.map(root => listFiles(root)))).flat().sort()) {
    // Subagents are stored as <project>/<session id>/subagents/**/agent-*.jsonl beside <session id>.jsonl.
    const marker = `${path.sep}subagents${path.sep}`;
    const at = file.lastIndexOf(marker);
    const sessionId = at < 0 ? CLAUDE_TRANSCRIPT.exec(path.basename(file))?.[1] : path.basename(file.slice(0, at));
    if (!sessionId || !file.endsWith('.jsonl')) continue;
    const identity = monitorSupplementDb.hashIdentity('claude', at < 0 ? sessionId : `${sessionId}/${file.slice(at + marker.length)}`);
    const current = await fileStamp(file);
    if (!current || booked.has(identity) || current.stamp === stamps.get(identity) || now - current.changedAt < SETTLE_MS) continue;
    try {
      let skip = new Set<string>();
      if (at >= 0) {
        // A forked agent starts from a copy of its parent's messages, which the parent already reports.
        const candidate = `${file.slice(0, at)}.jsonl`;
        if (parentFile !== candidate) {
          parentFile = candidate;
          parentIds = existsSync(candidate) ? (await readClaudeUsage(candidate, new Set())).ids : new Set();
        }
        skip = parentIds;
      }
      const { models } = await readClaudeUsage(file, skip, billingTier);
      monitorSupplementDb.save({ identity_hash: identity, source: at < 0 ? 'claude-unlisted' : 'claude-subagent',
        owner_hash: null, stamp: current.stamp, items: 1, usage: usageRows(models) });
    } catch { /* An unreadable transcript is retried next time. */ }
  }
}

async function scanCursor(stamps: Map<string, string>, booked: Set<string>, now: number, billingTier?: BillingTierResolver) {
  const captureDir = getCursorCaptureDirectory();
  for (const name of await readdir(captureDir).catch(() => [] as string[])) {
    if (!name.endsWith('.jsonl')) continue;
    let id: string;
    try { id = decodeURIComponent(name.slice(0, -'.jsonl'.length)); } catch { continue; }
    if (!id) continue;
    const file = path.join(captureDir, name);
    const identity = monitorSupplementDb.hashIdentity('cursor', id);
    const current = await fileStamp(file);
    if (!current || booked.has(identity) || current.stamp === stamps.get(identity) || now - current.changedAt < SETTLE_MS) continue;
    try {
      const turns = await readCursorCaptureFileUsage(file);
      const models: ModelTokens = new Map();
      for (const turn of turns) {
        const model = turn.model || turn.requestedModel || UNATTRIBUTED_MODEL;
        addRequest(models, model, turn.tokens, billingTier, turn.serviceTier);
      }
      monitorSupplementDb.save({ identity_hash: identity, source: 'cursor-unlisted',
        owner_hash: null, stamp: current.stamp, items: 1, usage: usageRows(models) });
    } catch { /* An unreadable capture file is retried next time. */ }
  }
}
// ---------------------------

let scanning: Promise<void> | null = null;
let scannedAt = 0;

/**
 * Refreshes the supplemental usage table. Concurrent callers share one scan. Used by the monitor
 * service after sessions are checkpointed, so transcripts already booked can be skipped.
 */
export function scanSupplementalUsage(billingTier?: BillingTierResolver): Promise<void> {
  scanning ??= (async () => {
    const now = Date.now();
    const stamps = monitorSupplementDb.stamps();
    const booked = new Set((getConnection().prepare('SELECT identity_hash FROM monitor_lifetime_usage').all() as { identity_hash: string }[]).map(row => row.identity_hash));
    // One unreadable source must not hide the others.
    for (const scan of [() => scanCodex(stamps, booked, now, billingTier), () => scanClaude(stamps, booked, now, billingTier), () => scanCursor(stamps, booked, now, billingTier), () => scanAgy(stamps, now)]) {
      await scan().catch(error => console.warn('[Usage] Supplemental scan failed', error instanceof Error ? error.message : error));
    }
    scannedAt = Date.now();
  })().finally(() => { scanning = null; });
  return scanning;
}

/** Time of the last finished scan in this process; 0 before the first one. */
export const supplementalScanTime = () => scannedAt;
