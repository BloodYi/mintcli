import assert from 'node:assert/strict';
import test, { afterEach, beforeEach, mock } from 'node:test';

import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { LiveTextStream } from '@/modules/websocket/services/live-text.service.js';
import type { ChatRunEvent, NormalizedMessage } from '@/shared/types.js';
import { createCompleteMessage, createNormalizedMessage } from '@/shared/utils.js';

beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.UTC(2026, 0, 1) }));
afterEach(() => {
  chatRunRegistry.clearAll();
  mock.timers.reset();
});

/** A reply as a provider reports it while the model writes: all of it so far. */
function writing(content: string, fields: Partial<NormalizedMessage> = {}): NormalizedMessage {
  return createNormalizedMessage({
    id: 'row-1', kind: 'text', role: 'assistant', content, isStreaming: true, provider: 'claude', sessionId: 'native', ...fields,
  });
}

function written(content: string, fields: Partial<NormalizedMessage> = {}): NormalizedMessage {
  return writing(content, { ...fields, isStreaming: undefined });
}

/** What a client shows after these events, by row. Deliberately as simple as the protocol allows. */
function shown(events: ReadonlyArray<ChatRunEvent | Record<string, unknown>>): Record<string, string> {
  const rows: Record<string, string> = {};
  for (const event of events as Array<Record<string, any>>) {
    if (event.kind === 'text_delta') {
      const before = rows[event.rowId] ?? '';
      assert.ok(event.offset <= before.length, 'a delta must follow text the client has');
      rows[event.rowId] = before.slice(0, event.offset) + event.content;
    } else if (event.kind === 'text' || event.kind === 'thinking') {
      if (event.replacesRowId) delete rows[event.replacesRowId];
      rows[event.id] = event.content;
    }
  }
  return rows;
}

function collect(): { events: ChatRunEvent[]; stream: LiveTextStream } {
  const events: ChatRunEvent[] = [];
  return { events, stream: new LiveTextStream((event) => events.push(event)) };
}

test('the first words go out at once, the rest in steps that carry only what was added', () => {
  const { events, stream } = collect();
  let text = '';
  for (let word = 0; word < 100; word += 1) {
    text += `word${word} `;
    stream.accept(writing(text));
    mock.timers.tick(10);
  }

  assert.equal((events[0] as { content: string }).content, 'word0 ');
  assert.ok(events.length === 7, `one second of writing took ${events.length} events`);
  const sent = events.reduce((sum, event) => sum + String(event.content).length, 0);
  assert.ok(sent <= text.length, 'nothing is sent twice');

  mock.timers.tick(1000);
  assert.equal(shown(events)['row-1'], text);
});

test('the complete row ends the writing and is sent in full, once', () => {
  const { events, stream } = collect();
  stream.accept(writing('Hello'));
  stream.accept(writing('Hello wor'));
  stream.accept(written('Hello world.'));
  mock.timers.tick(1000);

  assert.deepEqual(events.map((event) => event.kind), ['text_delta', 'text']);
  assert.equal(events[1]?.content, 'Hello world.');
});

test('a row that is named only when it is complete takes the place of the partial one', () => {
  const { events, stream } = collect();
  stream.accept(writing('Hello', { id: 'live-1' }));
  stream.accept(written('Hello world.', { id: 'uuid_0', replacesRowId: 'live-1' }));
  stream.accept(createCompleteMessage({ provider: 'claude', exitCode: 0 }));

  assert.deepEqual(shown(events), { uuid_0: 'Hello world.' });
});

test('waiting text goes out before whatever comes after it', () => {
  const { events, stream } = collect();
  stream.accept(writing('Let me'));
  stream.accept(writing('Let me look.'));
  stream.accept(createNormalizedMessage({ kind: 'tool_use', toolName: 'Read', provider: 'claude', sessionId: 'native' }));

  assert.deepEqual(events.map((event) => event.kind), ['text_delta', 'text_delta', 'tool_use']);
  assert.equal(shown(events)['row-1'], 'Let me look.');
});

test('a rewritten end is sent from where it changed', () => {
  const { events, stream } = collect();
  stream.accept(writing('The answer is 41'));
  mock.timers.tick(200);
  stream.accept(writing('The answer is 42, surely'));

  assert.deepEqual([events[1]?.offset, events[1]?.content], [15, '2, surely']);
});

test('thinking and reply are told apart, and keep the time they were begun', () => {
  const { events, stream } = collect();
  stream.accept(writing('Hm', { id: 'thought', kind: 'thinking', role: undefined, timestamp: '2026-01-01T00:00:00.000Z' }));
  mock.timers.tick(200);
  stream.accept(writing('Hm, yes', { id: 'thought', kind: 'thinking', role: undefined, timestamp: '2026-01-01T00:00:05.000Z' }));

  assert.deepEqual(events.map((event) => [event.rowKind, event.timestamp]), [
    ['thinking', '2026-01-01T00:00:00.000Z'],
    ['thinking', '2026-01-01T00:00:00.000Z'],
  ]);
});

test('a run that ends in the middle of its reply leaves the reply as it is', () => {
  const { events, stream } = collect();
  stream.accept(writing('Half a sen'));
  stream.accept(writing('Half a sentence'));
  stream.accept(createCompleteMessage({ provider: 'claude', exitCode: 1, aborted: true }));

  assert.deepEqual(events.map((event) => event.kind), ['text_delta', 'text_delta', 'text', 'complete']);
  assert.equal(events[2]?.content, 'Half a sentence');
  assert.equal((events[2] as NormalizedMessage).isCutOff, true);
  assert.ok(!('isStreaming' in JSON.parse(JSON.stringify(events[2]))));

  // The runtime's last words after a stop must not look like writing that never ends.
  stream.accept(writing('Half a sentence more'));
  mock.timers.tick(1000);
  assert.equal(events.length, 4);
});

test('a reply that was given up is emptied and does not come back at the end', () => {
  const { events, stream } = collect();
  stream.accept(writing('First try', { id: 'live-1' }));
  stream.accept(writing('', { id: 'live-1' }));
  stream.accept(written('Second try', { id: 'uuid_0' }));
  stream.accept(createCompleteMessage({ provider: 'claude', exitCode: 0 }));

  assert.deepEqual(shown(events), { 'live-1': '', uuid_0: 'Second try' });
});

test('a tab that joins in the middle of a reply gets all of it, and then follows', () => {
  const first: Array<Record<string, unknown>> = [];
  const run = chatRunRegistry.startRun({
    appSessionId: 'app-1', provider: 'claude', providerSessionId: null, userId: 1,
    connection: { readyState: 1, send: (data: string) => first.push(JSON.parse(data)) } as never,
  });
  assert.ok(run);
  run.writer.send(written('Earlier.', { id: 'row-0' }));
  for (const text of ['One', 'One two', 'One two three']) {
    run.writer.send(writing(text));
    mock.timers.tick(200);
  }

  const second = chatRunRegistry.replayEvents('app-1', 0) as unknown as Array<Record<string, unknown>>;
  assert.deepEqual(second.map((event) => event.kind), ['text', 'text_delta']);
  assert.deepEqual(shown(second), { 'row-0': 'Earlier.', 'row-1': 'One two three' });

  // A tab that has everything gets nothing, one that missed something gets it.
  assert.deepEqual(chatRunRegistry.replayEvents('app-1', run.lastSeq), []);
  assert.equal(chatRunRegistry.replayEvents('app-1', run.lastSeq - 1).length, 1);

  chatRunRegistry.attachConnection('app-1', { readyState: 1, send: (data: string) => second.push(JSON.parse(data)) } as never);
  run.writer.send(writing('One two three four'));
  run.writer.send(written('One two three four.'));
  assert.deepEqual(shown(first), shown(second));
  assert.deepEqual(second.map((event) => event.seq), [...second.map((event) => Number(event.seq))].sort((a, b) => a - b));

  // The pieces are of no use to anyone once the complete row is there.
  assert.deepEqual(chatRunRegistry.replayEvents('app-1', 0).map((event) => event.kind), ['text', 'text']);
  assert.ok(first.every((event) => event.sessionId === 'app-1' && event.runId === run.id));
});

test('of a command that keeps printing only the last report is kept for replay', () => {
  const run = chatRunRegistry.startRun({
    appSessionId: 'app-2', provider: 'codex', providerSessionId: null, connection: null, userId: 1,
  });
  assert.ok(run);
  for (const output of ['1', '1\n2', '1\n2\n3']) {
    run.writer.send(createNormalizedMessage({ id: 'cmd', kind: 'tool_use', toolName: 'Bash', provider: 'codex', sessionId: 'native' }));
    run.writer.send(createNormalizedMessage({ id: 'cmd_result', kind: 'tool_result', content: output, provider: 'codex', sessionId: 'native' }));
  }

  assert.deepEqual(run.events.map((event) => [event.id, event.seq]), [['cmd', 5], ['cmd_result', 6]]);
  assert.equal(run.events[1]?.content, '1\n2\n3');
});
