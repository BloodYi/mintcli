import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createThreadArtifactStore } from '../thread-artifacts.js';

const owner = { userId: 'u', projectId: 'p', sessionId: 's', turnId: 't' };
const html = Buffer.from('<!doctype html>' + 'a'.repeat(49153 - 15));
const authorize = async () => true;
const denied = { message: 'Artifact unavailable' };

test('49153 bytes survive producer mutation before and after authorization', async () => {
  const store = createThreadArtifactStore({ authorize });
  const input = Buffer.from(html);
  const scope = { ...owner };
  const pending = store.publishTaskHtml(scope, input);
  input.fill(0);
  scope.turnId = 'other';
  const meta = await pending;
  input.fill(1);
  assert.ok(Object.isFrozen(meta));
  assert.deepEqual(await store.list(owner), [meta]);
  assert.match(meta.artifactId, /^[0-9a-f-]{36}$/);
  assert.equal('path' in meta, false);
  assert.equal('bytes' in meta, false);
  const first = await store.read(owner, meta.artifactId);
  assert.equal(first.nextOffset, 49152);
  const last = await store.read(owner, meta.artifactId, first.nextOffset);
  assert.equal(last.nextOffset, null);
  const data = Buffer.concat([first, last].map(part => Buffer.from(part.base64, 'base64')));
  assert.equal(data.length, 49153);
  assert.deepEqual(data, html);
  assert.equal(first.sha256, createHash('sha256').update(html).digest('hex'));
});

test('same id cannot cross user, project, session or turn', async () => {
  const store = createThreadArtifactStore({ authorize });
  const { artifactId } = await store.publishTaskHtml(owner, html);
  for (const key of Object.keys(owner)) {
    const other = { ...owner, [key]: 'other' };
    assert.deepEqual(await store.list(other), []);
    await assert.rejects(store.read(other, artifactId), denied);
    assert.equal(store.release(other, artifactId), false);
    await assert.rejects(store.publishTaskHtml({ ...owner, [key]: '' }, html), denied);
  }
  await store.read(owner, artifactId);
});

test('rejects invalid ranges and arbitrary paths, clamps final chunk', async () => {
  const store = createThreadArtifactStore({ authorize });
  const { artifactId } = await store.publishTaskHtml(owner, html);
  for (const [offset, length] of [[-1, 1], [49153, 1], [0.5, 1], [0, 0], [0, 49153], [0, NaN]]) {
    await assert.rejects(store.read(owner, artifactId, offset, length), denied);
  }
  await assert.rejects(store.read(owner, '../.env'), denied);
  assert.equal((await store.read(owner, artifactId, 49152, 2)).base64, 'YQ==');
});

test('rechecks permission for each chunk and list, masks authorization errors', async () => {
  let access = true;
  const store = createThreadArtifactStore({ authorize: async () => access });
  const { artifactId } = await store.publishTaskHtml(owner, html);
  await store.read(owner, artifactId);
  access = false;
  await assert.rejects(store.read(owner, artifactId, 49152), denied);
  await assert.rejects(store.list(owner), denied);
  await assert.rejects(store.publishTaskHtml(owner, html), denied);
  assert.ok(store.release(owner, artifactId));
  const failed = createThreadArtifactStore({ authorize: async () => { throw new Error('/private'); } });
  await assert.rejects(failed.list(owner), denied);
});

test('rejects empty, non-HTML, malformed UTF-8 and oversized payloads', async () => {
  const store = createThreadArtifactStore({ authorize });
  for (const data of [Buffer.alloc(0), Buffer.from('text'), Buffer.from('<html>\xff', 'latin1'),
    Buffer.concat([html, Buffer.alloc(4194304)])]) {
    await assert.rejects(store.publishTaskHtml(owner, data), denied);
  }
  assert.deepEqual(await store.list(owner), []);
});

test('simultaneous publications respect byte reservations and release restores capacity', async () => {
  const store = createThreadArtifactStore({ authorize, maxBytes: html.length });
  const pending = store.publishTaskHtml(owner, html);
  await assert.rejects(store.publishTaskHtml(owner, html), denied);
  const { artifactId } = await pending;
  const read = store.read(owner, artifactId);
  assert.ok(store.release(owner, artifactId));
  assert.equal(store.release(owner, artifactId), false);
  await assert.rejects(read, denied);
  await store.publishTaskHtml(owner, html);
});

test('failed authorization returns reserved capacity', async () => {
  let access = false;
  const store = createThreadArtifactStore({ authorize: async () => access, maxBytes: html.length });
  await assert.rejects(store.publishTaskHtml(owner, html), denied);
  access = true;
  await store.publishTaskHtml(owner, html);
});

test('expiry removes metadata and data even during an in-flight read', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const store = createThreadArtifactStore({ authorize, ttlMs: 100, maxBytes: html.length });
  const meta = await store.publishTaskHtml(owner, html);
  assert.equal(meta.expiresAt, 1100);
  t.mock.timers.tick(99);
  await store.read(owner, meta.artifactId);
  const pending = store.read(owner, meta.artifactId);
  t.mock.timers.tick(1);
  await assert.rejects(pending, denied);
  assert.deepEqual(await store.list(owner), []);
  await store.publishTaskHtml(owner, html);
});
