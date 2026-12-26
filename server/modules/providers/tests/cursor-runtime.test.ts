import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { cursorRuntime } from '@/modules/providers/list/cursor/cursor-runtime.provider.js';
import { CursorSessionsProvider } from '@/modules/providers/list/cursor/cursor-sessions.provider.js';
import type { NormalizedMessage } from '@/shared/types.js';

type CliEvent = Record<string, unknown>;

const say = (text: string, fields: CliEvent = { timestamp_ms: 1 }): CliEvent => (
  { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] }, session_id: 'native', ...fields }
);
const INIT: CliEvent = { type: 'system', subtype: 'init', session_id: 'native', model: 'Auto' };
const TOOL: CliEvent = { type: 'tool_call', subtype: 'started', call_id: 'call_1', tool_call: {}, model_call_id: 'model_1', timestamp_ms: 1 };
const RESULT: CliEvent = { type: 'result', subtype: 'success', is_error: false, session_id: 'native' };

/** Runs a turn in which the CLI prints `events`, in the order that cursor-agent 2026.12.23 writes them. */
async function run(events: CliEvent[], acceptsPartialRows = true): Promise<{ rows: NormalizedMessage[]; args: string[] }> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cursor-runtime-'));
  const previousPath = process.env.PATH;
  const executable = path.join(directory, 'cursor-agent');
  await writeFile(path.join(directory, 'events.ndjson'), events.map((event) => `${JSON.stringify(event)}\n`).join(''));
  await writeFile(executable, `#!/bin/sh\nprintf '%s\\n' "$@" > '${directory}/args'\ncat '${directory}/events.ndjson'\n`);
  await chmod(executable, 0o755);
  process.env.PATH = `${directory}${path.delimiter}${previousPath}`;
  const sent: NormalizedMessage[] = [];
  const sessions = new CursorSessionsProvider();
  try {
    await cursorRuntime.run('hello', { cwd: directory, sessionId: 'app' }, {
      acceptsPartialRows, userId: null, send: (row: unknown) => sent.push(row as NormalizedMessage),
    }, {
      resolveProviderSessionId: () => null,
      resolveResumeModel: async () => 'auto',
      getProviderModels: async () => ({ OPTIONS: [{ value: 'auto', label: 'Auto' }], DEFAULT: 'auto' }),
      normalizeMessage: (raw: unknown, sessionId: string | null) => sessions.normalizeMessage(raw, sessionId),
      isProviderInstalled: async () => true,
    });
    return { rows: sent.filter((row) => row.kind === 'text'), args: (await readFile(path.join(directory, 'args'), 'utf8')).split('\n') };
  } finally {
    process.env.PATH = previousPath;
    await rm(directory, { recursive: true, force: true });
  }
}

const brief = (rows: NormalizedMessage[]) => rows.map((row) => [row.content, row.isStreaming ? 'writing' : 'complete']);

test('Cursor text grows in one row per paragraph, and its repeats complete the row', async () => {
  const { rows, args } = await run([
    INIT, say('Let me '), say('look.'), say('Let me look.', { timestamp_ms: 1, model_call_id: 'model_1' }), TOOL,
    say('All '), say('good.'), say('All good.', {}), RESULT,
  ]);

  assert.ok(args.includes('--stream-partial-output'));
  assert.deepEqual(brief(rows), [
    ['Let me ', 'writing'], ['Let me look.', 'writing'], ['Let me look.', 'complete'],
    ['All ', 'writing'], ['All good.', 'writing'], ['All good.', 'complete'],
  ]);
  assert.equal(new Set(rows.slice(0, 3).map((row) => row.id)).size, 1);
  assert.equal(new Set(rows.slice(3).map((row) => row.id)).size, 1);
  assert.notEqual(rows[0].id, rows[3].id);
});

test('an unmarked repeat before a retry is told from a model that says a thing twice', async () => {
  const { rows } = await run([
    INIT, say('Working'), say('Working'), { type: 'retry', subtype: 'starting', timestamp_ms: 1 },
    say('ha'), say('ha'), say('!'), say('haha!', {}), RESULT,
  ]);

  assert.deepEqual(brief(rows), [
    ['Working', 'writing'], ['Working', 'complete'],
    ['ha', 'writing'], ['haha', 'writing'], ['haha!', 'writing'], ['haha!', 'complete'],
  ]);
});

test('a writer that collects text gets each Cursor paragraph once', async () => {
  const { rows, args } = await run([
    INIT, say('Let me look.', { timestamp_ms: 1, model_call_id: 'model_1' }), TOOL,
    say('One moment.'), { type: 'retry', subtype: 'starting', timestamp_ms: 1 }, say('All good.', {}), RESULT,
  ], false);

  assert.ok(!args.includes('--stream-partial-output'));
  assert.deepEqual(brief(rows), [['Let me look.', 'complete'], ['One moment.', 'complete'], ['All good.', 'complete']]);
});
