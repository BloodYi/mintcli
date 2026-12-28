import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import { closeConnection, getConnection, initializeDatabase, monitorSupplementDb } from '@/modules/database/index.js';
import type { MonitorPricing } from '@/shared/index.js';

import { getAgyStoragePaths } from '../antigravity-monitor.service.js';
import { recordUsage, supplementModels, usageSummary } from '../lifetime.service.js';
import { scanSupplementalUsage, supplementalScanTime } from '../supplemental-usage.service.js';

const uuid = (tail: number) => `00000000-0000-4000-8000-${String(tail).padStart(12, '0')}`;
const tokens = (input: number, output = 0) => ({ input, output, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: input + output });

/** One dollar per input token, two per output token; `long` doubles both. */
const pricing: MonitorPricing = {
  currency: 'USD', basis: 'api-list-price', source: 'test', sourceUrl: 'https://example.invalid', origin: 'bundled', updatedAt: 1, error: null,
  models: Object.fromEntries(['agy-model', 'codex-model', 'claude-model'].map(model => [model, {
    model, matchedKey: model, match: 'exact' as const, provider: 'test', input: 1, output: 2, cacheRead: 1, cacheWrite: 1, cacheWrite1h: 1,
    tiers: { long: { input: 2, output: 4, cacheRead: 2, cacheWrite: 2, cacheWrite1h: 2 } },
  }])),
};

function varint(value: number): number[] {
  const out: number[] = [];
  for (; value > 127; value = Math.floor(value / 128)) out.push((value % 128) | 128);
  return [...out, value];
}
const field = (number: number, value: number | string | Buffer): Buffer => {
  if (typeof value === 'number') return Buffer.from([...varint(number * 8), ...varint(value)]);
  const bytes = Buffer.from(value);
  return Buffer.concat([Buffer.from([...varint(number * 8 + 2), ...varint(bytes.length)]), bytes]);
};

/** Writes the parts of an AGY conversation database the scan reads. */
function writeConversation(file: string, responses: { id: string; model: string; input: number; output: number }[], workspace = '/work') {
  const db = new Database(file);
  db.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE trajectory_metadata_blob(id TEXT, data BLOB)');
  db.prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)').run('main', Buffer.from(workspace));
  for (const { id, model, input, output } of responses) {
    const usage = Buffer.concat([field(2, input), field(3, output), field(11, id)]);
    db.prepare('INSERT INTO gen_metadata(data) VALUES (?)').run(field(1, Buffer.concat([field(4, usage), field(19, model)])));
  }
  db.close();
}

test('usage outside the indexed sessions is found once and never added to what a session already booked', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'monitor-supplement-'));
  const saved = { ...process.env };
  closeConnection();
  Object.assign(process.env, {
    HOME: home, DATABASE_PATH: path.join(home, 'test.db'), AGY_MESSAGES_DIR: path.join(home, 'agy/data/messages'),
    CODEX_CONNECTIONS_ROOT: path.join(home, 'connections'), CLAUDE_ACCOUNTS_ROOT: path.join(home, 'claude'),
  });
  t.after(async () => {
    closeConnection();
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    await rm(home, { recursive: true, force: true });
  });
  await initializeDatabase();
  const old = new Date(Date.now() - 3600_000);
  const write = async (file: string, rows: unknown[]) => {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    await utimes(file, old, old);
  };

  // Codex: a replaced thread, a subagent, and a thread whose own session is already booked.
  const usage = (input: number, output: number) => ({ input_tokens: input, cached_input_tokens: 0, output_tokens: output, reasoning_output_tokens: 0, total_tokens: input + output });
  const rollout = (id: string, source: unknown, input: number) => [
    { timestamp: '2026-12-01T00:00:00.000Z', type: 'session_meta', payload: { id, source } },
    { timestamp: '2026-12-01T00:00:00.000Z', type: 'turn_context', payload: { model: 'codex-model' } },
    { timestamp: '2026-12-01T00:00:04.000Z', type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: usage(input, 10), total_token_usage: usage(input, 10) } } },
  ];
  const codex = path.join(home, '.codex/sessions/2026/12/01');
  await write(path.join(codex, `rollout-2026-12-01T00-00-00-${uuid(1)}.jsonl`), rollout(uuid(1), 'cli', 100));
  await write(path.join(codex, `rollout-2026-12-01T00-00-01-${uuid(2)}.jsonl`), rollout(uuid(2), { subagent: 'review' }, 1000));
  await write(path.join(codex, `rollout-2026-12-01T00-00-02-${uuid(3)}.jsonl`), rollout(uuid(3), 'cli', 7777));

  // Claude: a forked subagent repeats one message of its parent, which only the parent reports.
  const reply = (id: string, input: number, uuid = id) => ({ uuid, type: 'assistant', message: { id, model: 'claude-model', content: [], usage: { input_tokens: input, output_tokens: 0 } } });
  const project = path.join(home, '.claude/projects/-work');
  await write(path.join(project, `${uuid(4)}.jsonl`), [reply('parent', 500)]);
  await write(path.join(project, uuid(4), 'subagents/agent-a.jsonl'), [reply('parent', 500), reply('child', 30), reply('child', 12, 'child-2')]);

  // AGY: one linked conversation, one without a link, one translation run.
  const { messagesDir, sessionDbDir } = getAgyStoragePaths();
  assert.ok(sessionDbDir.startsWith(home));
  await mkdir(sessionDbDir, { recursive: true });
  await write(path.join(messagesDir, `${uuid(10)}.json`), [{ native_conversation_id: uuid(11), content: 'private words' }]);
  writeConversation(path.join(sessionDbDir, `${uuid(11)}.db`), [
    { id: 'r1', model: 'agy-model', input: 100, output: 0 }, { id: 'r1', model: 'agy-model', input: 100, output: 0 }, { id: 'r2', model: 'agy-model', input: 60, output: 0 },
  ]);
  writeConversation(path.join(sessionDbDir, `${uuid(12)}.db`), [{ id: 'r3', model: 'agy-model', input: 90, output: 0 }]);
  writeConversation(path.join(sessionDbDir, `${uuid(13)}.db`), [{ id: 'r4', model: 'agy-model', input: 5000, output: 0 }], '/tmp/agy-translate-x');
  for (const id of [11, 12, 13]) await utimes(path.join(sessionDbDir, `${uuid(id)}.db`), old, old);

  recordUsage([
    { sessionId: uuid(3), provider: 'codex', totals: { total: 7787 }, modelUsage: [{ model: 'codex-model', tokens: tokens(7777, 10) }] },
    { sessionId: uuid(4), provider: 'claude', totals: { total: 500 }, modelUsage: [{ model: 'claude-model', tokens: tokens(500) }] },
    // The linked session booked 120 of its 160 native tokens; another one has no native records left.
    { sessionId: uuid(10), provider: 'antigravity', totals: { total: 120 }, modelUsage: [{ model: 'agy-model', tokens: tokens(120) }] },
    { sessionId: uuid(14), provider: 'antigravity', totals: { total: 50 }, modelUsage: [{ model: 'agy-model', tokens: tokens(50) }] },
  ], pricing);

  const longPrompts = (_model: string, prompt: number) => (prompt > 900 ? 'long' : null);
  await Promise.all([scanSupplementalUsage(longPrompts), scanSupplementalUsage(longPrompts)]);
  assert.ok(supplementalScanTime() > 0);
  assert.deepEqual(supplementModels().sort(), ['agy-model', 'claude-model', 'codex-model']);
  const expected = [
    { source: 'codex-subagent', provider: 'codex', items: 1, tokens: 1010, usd: 2040, unpriced: 0 }, // long prompt, double price
    { source: 'codex-unlisted', provider: 'codex', items: 1, tokens: 110, usd: 120, unpriced: 0 },
    { source: 'agy-session', provider: 'antigravity', items: 1, tokens: 40, usd: 40, unpriced: 0 },
    { source: 'agy-unlisted', provider: 'antigravity', items: 1, tokens: 40, usd: 40, unpriced: 0 }, // 90 minus the unmatched 50
    { source: 'claude-subagent', provider: 'claude', items: 1, tokens: 30, usd: 30, unpriced: 0 },
  ];
  assert.deepEqual(usageSummary(pricing).supplement, expected);
  await scanSupplementalUsage(longPrompts);
  assert.deepEqual(usageSummary(pricing).supplement, expected, 'a repeated scan adds nothing');
  assert.equal(usageSummary().supplement.reduce((sum, row) => sum + row.unpriced, 0), 1230, 'unknown prices are reported, not guessed');

  // A transcript booked later leaves the supplement; a grown one is read again.
  recordUsage([{ sessionId: uuid(1), provider: 'codex', totals: { total: 110 }, modelUsage: [{ model: 'codex-model', tokens: tokens(100, 10) }] }], pricing);
  await write(path.join(project, uuid(4), 'subagents/agent-a.jsonl'), [reply('child', 30), reply('second', 5)]);
  await scanSupplementalUsage(longPrompts);
  const later = usageSummary(pricing).supplement;
  assert.equal(later.some(row => row.source === 'codex-unlisted'), false);
  assert.equal(later.find(row => row.source === 'claude-subagent')?.tokens, 35);

  // Deleting the files keeps the usage. Neither ids nor content reach the database.
  await rm(path.join(home, '.codex'), { recursive: true });
  await rm(sessionDbDir, { recursive: true });
  await scanSupplementalUsage(longPrompts);
  assert.deepEqual(usageSummary(pricing).supplement, later);
  getConnection().pragma('wal_checkpoint(TRUNCATE)');
  const stored = await readFile(process.env.DATABASE_PATH!, 'latin1');
  for (const secret of [uuid(1), uuid(11), 'private words', 'agent-a']) assert.equal(stored.includes(secret), false, secret);

  // Translation is metered by its own log, so the conversation above stays out and cached calls are free.
  const translated = usageSummary(pricing, { totalCalls: 5, cachedCalls: 2, failedCalls: 1, models: [{ model: 'agy-model', tokens: tokens(5000) }] } as never);
  assert.deepEqual(translated.supplement[0], { source: 'think-translate', provider: 'api', items: 2, tokens: 5000, usd: 5000, unpriced: 0 });
});

test('booked usage is repriced once with surcharge tiers and never drops', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'monitor-reprice-'));
  const previous = process.env.DATABASE_PATH;
  closeConnection();
  process.env.DATABASE_PATH = path.join(dir, 'test.db');
  t.after(async () => {
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
    await rm(dir, { recursive: true, force: true });
  });
  // An installation from before surcharge tiers existed.
  const old = new Database(process.env.DATABASE_PATH);
  old.exec('CREATE TABLE monitor_lifetime_usage(identity_hash TEXT PRIMARY KEY, provider TEXT NOT NULL, tokens INTEGER NOT NULL, usd REAL NOT NULL, unpriced INTEGER NOT NULL)');
  old.prepare('INSERT INTO monitor_lifetime_usage VALUES (?, ?, ?, ?, ?)').run(monitorSupplementDb.hashIdentity('codex', 's'), 'codex', 100, 100, 0);
  old.close();
  await initializeDatabase();
  const row = (billing: boolean, count = 100) => [{ sessionId: 's', provider: 'codex', totals: { total: count }, modelUsage: [{ model: 'codex-model',
    tokens: { ...tokens(count), ...(billing ? { billing: { long: { input: count, output: 0, cacheRead: 0, cacheWrite: 0 } } } : {}) } }] }];
  const usd = () => usageSummary(pricing).providers[0].usd;
  recordUsage(row(true), undefined);
  assert.equal(usd(), 100, 'no price table, nothing repriced');
  recordUsage(row(true), pricing);
  assert.equal(usd(), 200);
  recordUsage(row(false), pricing);
  assert.equal(usd(), 200);
  recordUsage(row(false, 50), pricing);
  assert.equal(usageSummary(pricing).providers[0].tokens, 100, 'an older snapshot changes nothing');
});
