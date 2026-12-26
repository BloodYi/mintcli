import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { CLAUDE_PREDEFINED_MODELS } from '@/modules/providers/list/claude/claude-models.provider.js';
import { queryClaudeSDK } from '@/modules/providers/list/claude/claude-runtime.provider.js';
import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';
import type { NormalizedMessage, ProviderRuntimeContext } from '@/shared/types.js';

type SdkMessage = Record<string, unknown>;

const MODEL = 'claude-opus-5-6';
const RESULT: SdkMessage = { type: 'result', subtype: 'success', is_error: false, session_id: 'native' };

// The order of events below was recorded from Claude Code 2.1.358.
const event = (value: Record<string, unknown>, parent: string | null = null): SdkMessage => (
  { type: 'stream_event', event: value, parent_tool_use_id: parent, session_id: 'native' }
);
const messageStart = (id: string): SdkMessage => event({ type: 'message_start', message: { id, model: MODEL, content: [] } });
const partStart = (index: number, type: string): SdkMessage => event({ type: 'content_block_start', index, content_block: { type } });
const partStop = (index: number): SdkMessage => event({ type: 'content_block_stop', index });
const messageStop = event({ type: 'message_stop' });
const write = (index: number, text: string): SdkMessage => event({ type: 'content_block_delta', index, delta: { type: 'text_delta', text } });
const think = (index: number, thinking: string): SdkMessage => event({ type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking } });
const complete = (id: string, uuid: string, part: Record<string, unknown>, parent: string | null = null): SdkMessage => (
  { type: 'assistant', uuid, message: { id, role: 'assistant', model: MODEL, content: [part] }, parent_tool_use_id: parent, session_id: 'native' }
);

/** Runs a turn in which the SDK reports `messages`. Returns the rows sent on, and the options the SDK was given. */
async function run(messages: SdkMessage[], acceptsPartialRows = true): Promise<{ rows: NormalizedMessage[]; options: Record<string, unknown> }> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-live-text-'));
  const sent: NormalizedMessage[] = [];
  let options: Record<string, unknown> = {};
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => 'native',
    resolveResumeModel: async () => MODEL,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS,
    normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
    createQuery: (input) => {
      options = input.options as Record<string, unknown>;
      const iterator = (async function* () { yield* messages; })();
      return Object.assign(iterator, { interrupt: async () => undefined, stopTask: async () => undefined }) as never;
    },
  };
  try {
    await queryClaudeSDK('hello', { sessionId: 'app', cwd }, { acceptsPartialRows, userId: null, send: (row) => sent.push(row as NormalizedMessage) }, context);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
  return { rows: sent.filter((row) => row.kind === 'text' || row.kind === 'thinking'), options };
}

const brief = (rows: NormalizedMessage[]) => rows.map((row) => [row.kind, row.id, row.content, row.isStreaming ? 'writing' : (row.replacesRowId ?? 'complete')]);

test('thinking and reply grow under an id of their own, which the complete rows replace', async () => {
  const { rows, options } = await run([
    messageStart('msg_1'),
    partStart(0, 'thinking'), think(0, 'Let me '), think(0, 'see.'),
    event({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'c2ln' } }),
    complete('msg_1', 'uuid-a', { type: 'thinking', thinking: 'Let me see.', signature: 'c2ln' }), partStop(0),
    partStart(1, 'text'), write(1, 'Hello '), write(1, 'there.'),
    complete('msg_1', 'uuid-b', { type: 'text', text: 'Hello there.' }), partStop(1),
    partStart(2, 'tool_use'), event({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"command":' } }),
    complete('msg_1', 'uuid-c', { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } }), partStop(2),
    messageStop,
    RESULT,
  ]);

  assert.deepEqual(brief(rows), [
    ['thinking', 'live_msg_1_0', 'Let me ', 'writing'],
    ['thinking', 'live_msg_1_0', 'Let me see.', 'writing'],
    ['thinking', 'uuid-a_0', 'Let me see.', 'live_msg_1_0'],
    ['text', 'live_msg_1_1', 'Hello ', 'writing'],
    ['text', 'live_msg_1_1', 'Hello there.', 'writing'],
    ['text', 'uuid-b_0', 'Hello there.', 'live_msg_1_1'],
  ]);
  assert.equal(rows[3].model, MODEL);
  assert.equal(options.includePartialMessages, true);
});

test('an answer broken off with the connection is taken back before the next attempt', async () => {
  const { rows } = await run([
    messageStart('msg_1'), partStart(0, 'text'), write(0, 'Hello th'), partStop(0), messageStop,
    { type: 'system', subtype: 'api_retry', session_id: 'native' },
    messageStart('msg_2'), partStart(0, 'text'), write(0, 'Hello'),
    complete('msg_2', 'uuid-b', { type: 'text', text: 'Hello there.' }), partStop(0), messageStop,
    RESULT,
  ]);

  assert.deepEqual(brief(rows), [
    ['text', 'live_msg_1_0', 'Hello th', 'writing'],
    ['text', 'live_msg_1_0', '', 'writing'],
    ['text', 'live_msg_2_0', 'Hello', 'writing'],
    ['text', 'uuid-b_0', 'Hello there.', 'live_msg_2_0'],
  ]);
});

test('two paragraphs of one message are two rows', async () => {
  const { rows } = await run([
    messageStart('msg_1'),
    partStart(0, 'text'), write(0, 'One.'), complete('msg_1', 'uuid-a', { type: 'text', text: 'One.' }), partStop(0),
    partStart(1, 'text'), write(1, 'Two.'), complete('msg_1', 'uuid-b', { type: 'text', text: 'Two.' }), partStop(1),
    messageStop, RESULT,
  ]);
  assert.deepEqual(rows.filter((row) => !row.isStreaming).map((row) => [row.id, row.replacesRowId]), [
    ['uuid-a_0', 'live_msg_1_0'],
    ['uuid-b_0', 'live_msg_1_1'],
  ]);
});

test('a subagent working at the same time does not take over the reply', async () => {
  const { rows } = await run([
    messageStart('msg_1'), partStart(0, 'text'), write(0, 'I am '),
    event({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'elsewhere' } }, 'toolu_9'),
    complete('msg_9', 'uuid-sub', { type: 'text', text: 'Done here.' }, 'toolu_9'),
    write(0, 'here.'), complete('msg_1', 'uuid-a', { type: 'text', text: 'I am here.' }), partStop(0), messageStop,
    RESULT,
  ]);
  assert.deepEqual(brief(rows), [
    ['text', 'live_msg_1_0', 'I am ', 'writing'],
    ['text', 'uuid-sub_0', 'Done here.', 'complete'],
    ['text', 'live_msg_1_0', 'I am here.', 'writing'],
    ['text', 'uuid-a_0', 'I am here.', 'live_msg_1_0'],
  ]);
});

test('a writer that collects text does not ask for pieces', async () => {
  const { options } = await run([RESULT], false);
  assert.equal(options.includePartialMessages, false);
});
