// Run offline with node --test on Node 24. Load the public dispatcher, registry
// and writer, replacing the application gateways before module evaluation.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

const fixtures = 'data:text/javascript,' + encodeURIComponent(`
  let id = 0;
  export const sessionsDb = { getSessionById: session_id => ({ session_id, provider: 'claude' }) };
  export const sessionsService = {
    createAppSession: () => ({ sessionId: String(++id) }),
    resolveProviderSessionId: () => 'fixture',
    fetchHistory: async () => ({ messages: [{ kind:'text', role:'assistant', content:'old' }] }),
  };
  export const providerRuntimeService = { hasRuntime: () => true, getPendingApprovalsForSession: () => [] };
  export const AppError = Error, readObjectRecord = value => value;
  export const createCompleteMessage = fields => ({ kind:'complete', ...fields });
  export const appConfigDb = {}, projectsDb = {}, providerModelsService = {};
  export const getGlobalImageAssetsDir = () => '/fixture', normalizeAttachmentDescriptors = () => [];
  export const broadcastSessionUpserted = async () => {}, WS_OPEN_STATE = 1;
  export let notifyWorkspaceReminder, getConnection, connectedClients, isImageAttachmentDescriptor = () => false, parseIncomingJsonObject;
`);
const hooks = registerHooks({
  resolve(id, context, next) {
    if (id === '@/modules/websocket/index.js') {
      return { shortCircuit: true, url: new URL('./gateway.mjs', import.meta.url).href };
    }
    if (/^@\/modules\/websocket\/services\/chat-(run-registry|session-writer)\.service\.js$/.test(id)) {
      return next(new URL('../../websocket/services/' + id.split('/').pop().replace('.js','.ts'), import.meta.url).href, context);
    }
    if (id.startsWith('@/')) return { shortCircuit: true, url: fixtures };
    return next(id, context);
  },
  load(url, context, next) {
    if (url === new URL('./gateway.mjs', import.meta.url).href) {
      return { shortCircuit: true, format: 'module', source: `
        export { chatRunRegistry } from '../../websocket/services/chat-run-registry.service.ts';
        export { queueOrRunDetachedChatTurn, runDetachedChatTurn } from '../../websocket/services/chat-websocket.service.ts';
        export { broadcastSessionUpserted } from '@/modules/database/index.js';
      ` };
    }
    return next(url, context);
  },
});
const { externalMcpService: service } = await import('../external-mcp.service.ts');
const { providerRuntimeService: runtime } = await import(fixtures);
hooks.deregister();

const start = { projectPath: '/fixture', prompt: 'first', userId: 1, wait: true, timeoutSec: 5 };
const reply = content => ({ kind: 'text', role: 'assistant', content });
const complete = { kind: 'complete', exitCode: 0 };
async function wait(sessionId) {
  const result = await service.handleJsonRpc({ method: 'tools/call',
    params: { name: 'mintcli_wait_thread', arguments: { sessionId, timeoutSec: 5 } } }, 1);
  return JSON.parse(result.content[0].text);
}

test('no registered run is idle, even if an old assistant message exists', async () => {
  const result = await wait('idle');
  assert.equal(result.state, 'idle');
  assert.equal(result.latestReply, null);
});

for (const [label, events, state] of [
  ['success', [reply('current'), complete], 'completed'],
  ['empty response', [complete], 'failed'],
  ['missing terminal event', [reply('partial')], 'failed'],
  ['nonzero exit', [reply('partial'), { ...complete, exitCode: 1 }], 'failed'],
  ['provider error', [{ kind: 'error' }, reply('partial'), complete], 'failed'],
  ['cancellation', [{ ...complete, aborted: true }], 'cancelled'],
]) {
  test(label, async () => {
    runtime.run = async (_provider, _command, _options, writer) => {
      for (const event of events) writer.send(event);
    };
    const result = await service.startThread(start);
    for (const value of [result, await wait(result.sessionId), await service.getThreadStatus(result.sessionId)]) {
      assert.equal(value.state, state);
      assert.equal(value.latestReply, state === 'completed' ? 'current' : null);
    }
  });
}

test('an admission failure is not completion', async t => {
  t.mock.method(runtime, 'hasRuntime', () => false);
  assert.equal((await service.startThread(start)).state, 'failed');
  assert.equal((await service.sendMessage({ ...start, sessionId: 'absent' })).state, 'failed');
});

test('queued wait is bound to the follow-up, including across an approval on the first run', async t => {
  const gate = Promise.withResolvers();
  runtime.run = async (_provider, command, _options, writer) => {
    if (command === 'first') await gate.promise;
    writer.send(reply(command));
    writer.send(complete);
  };
  const { sessionId } = await service.startThread({ ...start, wait: false });
  const pending = t.mock.method(runtime, 'getPendingApprovalsForSession', () => [{}]);
  assert.equal((await wait(sessionId)).state, 'waiting_for_input');
  const second = service.sendMessage({ ...start, sessionId, prompt: 'second' });
  await new Promise(resolve => setImmediate(resolve));
  pending.mock.restore();
  gate.resolve();
  const result = await second;
  assert.equal(result.state, 'completed');
  assert.equal(result.latestReply, 'second');
});

test('successful frame followed by a cleanup failure never reports success', async () => {
  const cleanup = Promise.withResolvers();
  runtime.run = async (_provider, _command, _options, writer) => {
    writer.send(reply('partial'));
    writer.send(complete);
    await cleanup.promise;
    throw new Error('simulated cleanup failure');
  };
  const { sessionId } = await service.startThread({ ...start, wait: false });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await service.getThreadStatus(sessionId)).state, 'running');
  cleanup.resolve();
  assert.equal((await wait(sessionId)).state, 'failed');
});

test('one wait timeout leaves the same run available for another waiter', async t => {
  const gate = Promise.withResolvers();
  runtime.run = async (_provider, _command, _options, writer) => {
    await gate.promise;
    writer.send(reply('later'));
    writer.send(complete);
  };
  const { sessionId } = await service.startThread({ ...start, wait: false });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const result = wait(sessionId);
  t.mock.timers.tick(5000);
  assert.equal((await result).state, 'timeout');
  t.mock.timers.reset();
  gate.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await wait(sessionId)).latestReply, 'later');
});
