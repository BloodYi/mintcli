import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { opencodeRuntime } from '@/modules/providers/list/opencode/opencode-runtime.provider.js';
import { OpenCodeSessionsProvider } from '@/modules/providers/list/opencode/opencode-sessions.provider.js';
import type { NormalizedMessage } from '@/shared/types.js';

type OpenCodeEvent = { type: string; properties: Record<string, unknown> };

const SESSION = 'ses_1';
const MESSAGE = 'msg_1';

// The events below, and their order, were recorded from opencode 1.19.6.
const part = (id: string, type: string, text: string, ended: boolean): OpenCodeEvent => ({
  type: 'message.part.updated',
  properties: { sessionID: SESSION, part: { id, messageID: MESSAGE, sessionID: SESSION, type, text, time: { start: 1000, ...(ended ? { end: 2000 } : {}) } } },
});
const delta = (partID: string, text: string): OpenCodeEvent => ({
  type: 'message.part.delta',
  properties: { sessionID: SESSION, messageID: MESSAGE, partID, field: 'text', delta: text },
});
const status = (value: Record<string, unknown>): OpenCodeEvent => ({ type: 'session.status', properties: { sessionID: SESSION, status: value } });
const role = (id: string, value: string): OpenCodeEvent => ({ type: 'message.updated', properties: { sessionID: SESSION, info: { id, role: value } } });

/** An `opencode serve` that answers a prompt with the events in FAKE_OPENCODE_EVENTS. */
const FAKE_OPENCODE = `#!/usr/bin/env node
const http = require('node:http');
let stream;
http.createServer((request, response) => {
  if (request.url.startsWith('/event')) {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.flushHeaders();
    stream = response;
  } else if (request.url.includes('/prompt_async')) {
    response.writeHead(204).end();
    for (const event of JSON.parse(process.env.FAKE_OPENCODE_EVENTS)) stream.write('data: ' + JSON.stringify(event) + '\\n\\n');
  } else {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ id: '${SESSION}' }));
  }
}).listen(0, '127.0.0.1', function () { console.log('listening on http://127.0.0.1:' + this.address().port); });
`;

async function run(events: OpenCodeEvent[], acceptsPartialRows = true): Promise<NormalizedMessage[]> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'opencode-runtime-'));
  const previousPath = process.env.PATH;
  const executable = path.join(directory, 'opencode');
  await writeFile(executable, FAKE_OPENCODE);
  await chmod(executable, 0o755);
  process.env.PATH = `${directory}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}${previousPath}`;
  process.env.FAKE_OPENCODE_EVENTS = JSON.stringify([...events, status({ type: 'idle' })]);
  const sent: NormalizedMessage[] = [];
  const sessions = new OpenCodeSessionsProvider();
  try {
    await opencodeRuntime.run('hello', { cwd: directory, sessionId: 'app' }, {
      acceptsPartialRows, userId: null, send: (row) => sent.push(row as NormalizedMessage),
    }, {
      resolveProviderSessionId: () => null,
      resolveResumeModel: async () => 'mock/mock-model',
      getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'mock/mock-model' }),
      normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
      isProviderInstalled: async () => true,
    });
  } finally {
    process.env.PATH = previousPath;
    delete process.env.FAKE_OPENCODE_EVENTS;
    await rm(directory, { recursive: true, force: true });
  }
  return sent.filter((row) => row.kind === 'text' || row.kind === 'thinking');
}

const ANSWER = [
  role('msg_0', 'user'),
  { type: 'message.part.updated', properties: { sessionID: SESSION, part: { id: 'prt_0', messageID: 'msg_0', type: 'text', text: 'hello' } } },
  status({ type: 'busy' }),
  role(MESSAGE, 'assistant'),
  part('prt_1', 'reasoning', '', false), delta('prt_1', 'Let me '), delta('prt_1', 'see.'), part('prt_1', 'reasoning', 'Let me see.', true),
  part('prt_2', 'text', '', false), delta('prt_2', 'Hello '), delta('prt_2', 'there.'), part('prt_2', 'text', 'Hello there.', true),
];

test('OpenCode reasoning and reply grow under the ids their history has', async () => {
  const rows = await run(ANSWER);
  assert.deepEqual(rows.filter((row) => row.content).map((row) => [row.kind, row.id, row.content, row.isStreaming ?? false]), [
    ['thinking', 'msg_1_prt_1', 'Let me ', true],
    ['thinking', 'msg_1_prt_1', 'Let me see.', true],
    ['thinking', 'msg_1_prt_1', 'Let me see.', false],
    ['text', 'msg_1_prt_2', 'Hello ', true],
    ['text', 'msg_1_prt_2', 'Hello there.', true],
    ['text', 'msg_1_prt_2', 'Hello there.', false],
  ]);
});

test('a writer that collects text gets each OpenCode row once', async () => {
  const rows = await run(ANSWER, false);
  assert.deepEqual(rows.map((row) => [row.kind, row.content]), [['thinking', 'Let me see.'], ['text', 'Hello there.']]);
});

test('what OpenCode was writing when its connection broke is taken back', async () => {
  const rows = await run([
    role(MESSAGE, 'assistant'),
    part('prt_1', 'text', '', false), delta('prt_1', 'Hello th'),
    status({ type: 'retry', attempt: 1, message: 'Connection reset by server' }), status({ type: 'busy' }),
    part('prt_2', 'text', '', false), delta('prt_2', 'Hello there.'), part('prt_2', 'text', 'Hello there.', true),
  ]);
  const last = Object.fromEntries(rows.map((row) => [row.id, row.content]));
  assert.deepEqual(last, { msg_1_prt_1: '', msg_1_prt_2: 'Hello there.' });
});
