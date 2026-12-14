import assert from 'node:assert/strict';
import test from 'node:test';
import { validateConnectionSelection as select } from '../connection-selection.ts';

const request = { connectionId: 'api:one' };
const grant = { ...request, authorized: true, agent: 'claude', models: ['a', 'b'], defaultModel: 'a' };

test('only the specifically granted connection and model can be selected', () => {
  assert.throws(() => select(request));
  assert.throws(() => select(request, { ...grant, authorized: false }));
  assert.throws(() => select(request, { ...grant, connectionId: 'api:two' }));
  assert.throws(() => select({ connectionId: 'one' }, { ...grant, connectionId: 'one' }));
  assert.throws(() => select({ ...request, provider: 'codex' }, grant));
  assert.throws(() => select(request, { ...grant, agent: 'unknown' }));
  for (const model of ['other', '', ' b', null])
    assert.throws(() => select({ ...request, model }, grant));
  assert.throws(() => select(request, { ...grant, models: [] }));
  assert.throws(() => select(request, { ...grant, defaultModel: undefined }));
});

test('selection projects only route fields and preserves the exact engine', () => {
  for (const agent of ['claude', 'antigravity', 'codex', 'chat']) {
    const provider = agent === 'chat' ? 'codex' : agent;
    const scoped = { ...grant, agent, unrelated: 'ignored' };
    assert.deepEqual(select(request, scoped), { ...request, provider, agent, model: 'a' });
    assert.deepEqual(select({ ...request, provider, model: 'b' }, scoped), { ...request, provider, agent, model: 'b' });
  }
});
