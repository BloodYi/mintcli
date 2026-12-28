import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mkdtemp, readFile, writeFile, rm, mkdir, appendFile } from 'node:fs/promises';
import { zstdCompressSync } from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import { usedParserCode } from '../parser-source.service.js';
import { createTokenMonitorService } from '../token-monitor.service.js';

async function fixture(provider: string, rows: unknown[]) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'token-monitor-'));
  const file = path.join(directory, 'session.jsonl');
  await writeFile(file, rows.map(row => JSON.stringify(row)).join('\n'));
  const session = { provider, model: 'requested-model', jsonl_path: file };
  const service = createTokenMonitorService({ getSession: () => session as any });
  return { service, dispose: () => rm(directory, { recursive: true, force: true }) };
}

test('Codex returned identity is never inferred from turn_context and cached/reasoning tokens are not double-counted', async () => {
  const { service, dispose } = await fixture('codex', [
    { type: 'turn_context', payload: { model: 'requested-model' } },
    { type: 'response_item', payload: { role: 'assistant', content: [{ type: 'output_text', text: 'Actual reply' }] } },
    { type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 100, cached_input_tokens: 60, output_tokens: 20, reasoning_output_tokens: 12 }, total_token_usage: { input_tokens: 100, cached_input_tokens: 60, output_tokens: 20, reasoning_output_tokens: 12 } } } },
  ]);
  try {
    const result = await service.snapshot('a');
    assert.equal(result.returnedModel, null);
    assert.equal(result.configuredModel, 'requested-model');
    assert.deepEqual(result.totals, { input: 40, output: 20, cacheRead: 60, cacheWrite: 0, reasoning: 12, total: 120 });
    assert.equal(result.usage[0].tokens?.total, 120);
    assert.equal(result.replies[0].content, 'Actual reply');
  } finally { await dispose(); }
});

test('Claude replay and split blocks count usage once while preserving returned model and text', async () => {
  const row = { uuid: 'one', type: 'assistant', message: { id: 'reply1', model: 'actual-model', usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 30 }, content: [{ type: 'text', text: 'Hello' }, { type: 'thinking', thinking: 'private' }, { type: 'tool_use', input: { key: 'private' } }] } };
  const { service, dispose } = await fixture('claude', [row, row, { ...row, uuid: 'two', message: { ...row.message, content: [{ type: 'text', text: 'World' }] } }]);
  try {
    const result = await service.snapshot('a');
    assert.equal(result.returnedModel, 'actual-model');
    assert.equal(result.totals?.total, 45);
    assert.equal(result.replies.length, 1);
    assert.equal(result.replies[0].content, 'Hello\nWorld');
    assert.ok(!JSON.stringify(result).includes('private'));
  } finally { await dispose(); }
});

test('Claude replies that report usage in several lines count the largest value of each field once', async () => {
  const line = (uuid: string, usage: object) => ({ uuid, type: 'assistant', timestamp: '2026-12-01T00:00:01Z', message: { id: 'reply1', model: 'claude-real', usage, content: [] } });
  const cache = { cache_read_input_tokens: 100, cache_creation_input_tokens: 40, cache_creation: { ephemeral_1h_input_tokens: 40 } };
  const { service, dispose } = await fixture('claude', [
    line('a', { input_tokens: 150, output_tokens: 1 }), // no cache keys: the whole prompt
    line('b', { input_tokens: 10, output_tokens: 3, ...cache }),
    line('c', { input_tokens: 10, output_tokens: 90, ...cache, speed: 'fast' }),
    line('d', { input_tokens: 10, output_tokens: 7, ...cache }),
  ]);
  try {
    const result = await service.snapshot('a');
    assert.deepEqual(result.totals, { input: 10, output: 90, cacheRead: 100, cacheWrite: 40, reasoning: 0, total: 240 });
    assert.equal(result.usage.length, 1);
    assert.deepEqual(result.usage[0].tokens, { ...result.totals, cacheWrite1h: 40 });
    assert.equal(result.usage[0].serviceTier, 'fast');
    assert.equal(result.modelUsage?.[0].tokens.total, 240);
  } finally { await dispose(); }
});

test('a latest unreported model is not replaced by an older reported model and API failures produce an update reminder', async () => {
  const { service, dispose } = await fixture('codex', [
    { type: 'response_item', payload: { role: 'assistant', model: 'old-model', content: [{ type: 'output_text', text: 'old' }] } },
    { type: 'response_item', payload: { role: 'assistant', content: [{ type: 'output_text', text: 'latest' }] } },
    { type: 'monitor_error', payload: { message: 'HTTP 401' } },
  ]);
  try { const result = await service.snapshot('a'); assert.equal(result.returnedModel, null); assert.ok(result.alerts.length); }
  finally { await dispose(); }
});

test('unknown sessions reject without reading caller supplied paths', async () => {
  const service = createTokenMonitorService({ getSession: () => null });
  await assert.rejects(service.snapshot('../../etc/passwd'), { code: 'SESSION_NOT_FOUND' });
});

const PARSER_SOURCE = `const fs = require('node:fs');
function num(value) {
  return Number(value) || 0;
}
// Shared by both parsers.
function makeTokens(raw) {
  return { total: num(raw.total) };
}
function unrelated() {
  return fs.readdirSync('/');
}
function parseClaudeTranscript(text) {
  return makeTokens(JSON.parse(text));
}
function parseCodexTranscript(text) {
  return makeTokens(JSON.parse(text));
}
module.exports = { parseClaudeTranscript, parseCodexTranscript };
`;

test('used parser code follows calls and ignores comments and unrelated functions', () => {
  const pinned = usedParserCode(PARSER_SOURCE);
  assert.deepEqual(Object.keys(pinned), ['makeTokens', 'num', 'parseClaudeTranscript', 'parseCodexTranscript']);
  const cosmetic = PARSER_SOURCE.replace('// Shared by both parsers.', '// Reworded.\n').replace("readdirSync('/')", "readdirSync('/tmp')");
  assert.deepEqual(usedParserCode(cosmetic), pinned);
  const fixed = usedParserCode(PARSER_SOURCE.replace('Number(value) || 0', 'Math.max(0, Number(value) || 0)'));
  assert.notEqual(fixed.num, pinned.num);
  assert.equal(fixed.makeTokens, pinned.makeTokens);
});

/** Serves the latest release and its parser file from one mocked GitHub API. */
function mockUpstream(t: TestContext, parserFile: () => Response) {
  const urls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input); urls.push(url);
    if (url.endsWith('/releases/latest')) return Response.json({ tag_name: 'v1.0.0', html_url: 'https://untrusted.invalid' });
    return parserFile();
  });
  return urls;
}
const parserFile = (source: string) => () => Response.json({ encoding: 'base64', content: Buffer.from(source).toString('base64') });

test('upstream release checks coalesce and compare semantic versions instead of strings', async t => {
  const urls = mockUpstream(t, parserFile(PARSER_SOURCE));
  const service = createTokenMonitorService();
  const [a, b] = await Promise.all([service.updates(), service.updates()]);
  assert.equal(a.updateAvailable, true);
  assert.equal(b.latestVersion, '1.0.0');
  assert.equal(urls.length, 2);
  assert.match(urls[1], /\/contents\/src\/shared\/sessionDetail\.js\?ref=v1\.0\.0$/);
  assert.equal(a.url, 'https://github.com/Javis603/token-monitor/releases/latest');
});

test('a newer release counts as necessary only when it changes parser code the adapter runs', async t => {
  const provenance = JSON.parse(await readFile(new URL('../../../../plugins/token-monitor/vendor/provenance.json', import.meta.url), 'utf8'));
  assert.ok(provenance.usedCode.parseCodexTranscript && provenance.usedCode.parseClaudeTranscript);
  mockUpstream(t, parserFile(PARSER_SOURCE));
  const changed = await createTokenMonitorService().updates();
  assert.equal(changed.parserChanged, true);
  assert.ok((changed.parserChangedCode as string[]).includes('parseCodexTranscript'));
  t.mock.restoreAll();

  // A parser file that moved away can no longer be compared, which is itself a change to adopt.
  mockUpstream(t, () => new Response('missing', { status: 404 }));
  assert.deepEqual((await createTokenMonitorService().updates()).parserChangedCode, ['src/shared/sessionDetail.js']);
});

test('a release that could not be compared yet is reported as unknown', async t => {
  for (const response of [() => new Response('rate limited', { status: 403 }), () => Response.json({ encoding: 'none', content: '' })]) {
    mockUpstream(t, response);
    const result = await createTokenMonitorService().updates();
    assert.equal(result.status, 'ok');
    assert.equal(result.updateAvailable, true);
    assert.equal(result.parserChanged, null);
    t.mock.restoreAll();
  }
});

test('history includes archived conversations and distinguishes requested from response models', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'monitor-history-'));
  const file = path.join(directory, 'old.jsonl');
  await writeFile(file, [
    { type: 'turn_context', payload: { model: 'historically-requested' } },
    { type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 10, output_tokens: 2 }, total_token_usage: { input_tokens: 10, output_tokens: 2 } } } },
    { type: 'response_item', payload: { role: 'assistant', model: 'reported-v1' } },
  ].map(row => JSON.stringify(row)).join('\n'));
  const sessions = [{ session_id: 'old', provider: 'codex', model: 'now-selected', isArchived: 1, jsonl_path: file },
    { session_id: 'missing', provider: 'codex', jsonl_path: file + '.missing' }];
  const service = createTokenMonitorService({ getSession: id => sessions.find(s => s.session_id === id) || null, listSessions: () => sessions });
  try {
    const result = await service.sessions();
    assert.equal(result.sessions.length, 2);
    assert.equal(result.sessions[0].archived, true);
    assert.deepEqual(result.sessions[0].recordedModels, ['historically-requested']);
    assert.deepEqual(result.sessions[0].reportedModels, ['reported-v1']);
    assert.equal(result.sessions[0].totals.total, 12);
    assert.equal(result.sessions[1].status, 'unavailable');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('indexed Codex history resolves titles from the owning home and provider thread ID', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'monitor-codex-homes-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const home = path.join(directory, 'task-home');
  const active = path.join(home, 'sessions', '2026', '11', '20');
  const archive = path.join(home, 'archived_sessions');
  const otherHome = path.join(directory, 'other-home');
  await Promise.all([active, archive, path.join(otherHome, 'sessions')].map(dir => mkdir(dir, { recursive: true })));
  await writeFile(path.join(home, 'session_index.jsonl'), [
    { id: 'native-active', thread_name: '  Task   title  ' },
    { id: 'native-archived', thread_name: 'Archived task' },
    { id: 'app-missing', thread_name: 'Unrelated thread' },
  ].map(row => JSON.stringify(row)).join('\n'));
  const sessions = [
    { session_id: 'app-active', provider_session_id: 'native-active', jsonl_path: path.join(active, 'active.jsonl') },
    { session_id: 'app-archived', provider_session_id: 'native-archived', jsonl_path: path.join(archive, 'old.jsonl'), project_path: '/projects/archive', isArchived: 1, custom_name: 'Untitled Codex Session' },
    { session_id: 'app-named', provider_session_id: 'native-active', jsonl_path: path.join(active, 'named.jsonl'), project_path: '/projects/named', custom_name: 'User title' },
    { session_id: 'app-missing', provider_session_id: 'native-missing', jsonl_path: path.join(active, 'missing.jsonl'), project_path: '/projects/Project fallback/' },
    { session_id: 'app-other', provider_session_id: 'native-active', jsonl_path: path.join(otherHome, 'sessions', 'other.jsonl') },
  ].map(row => ({ ...row, provider: 'codex' }));
  await Promise.all(sessions.map(row => writeFile(row.jsonl_path, '{}\n')));
  const service = createTokenMonitorService({ getSession: () => null, listSessions: () => sessions });

  const result = await service.sessions();
  assert.deepEqual(result.sessions.map(row => row.title), ['Task title', 'Archived task', 'User title', 'Project fallback', 'app-other']);
  assert.equal(result.sessions[1].archived, true);
  assert.equal(result.sessions[1].sessionId, 'app-archived');
});

test('history identifies untitled rows by their project and preserves the fallback for a root path', async () => {
  const sessions = [
    { session_id: 'claude', provider: 'claude', custom_name: 'Untitled Claude Session', project_path: String.raw`C:\work\Project` },
    { session_id: 'untitled', provider: 'codex', custom_name: 'Untitled Codex Session', project_path: '/' },
  ];
  const service = createTokenMonitorService({ getSession: () => null, listSessions: () => sessions });
  const result = await service.sessions();
  assert.deepEqual(result.sessions.map(row => row.title), ['Project', 'Untitled Codex Session']);
});

test('full history totals survive a transcript tail containing no usage, with Claude response deduplication', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'monitor-full-'));
  const file = path.join(directory, 'full.jsonl');
  const row = { type: 'assistant', uuid: 'u1', message: { id: 'm1', model: 'claude-real', usage: { input_tokens: 10, output_tokens: 5 }, content: [] } };
  await writeFile(file, [row, row, { type: 'assistant', uuid: 'u2', message: { ...row.message, content: [{ type: 'text', text: 'split' }] } },
    { type: 'tool_payload', content: 'x'.repeat(4 * 1024 * 1024) },
    { type: 'assistant', uuid: 'u3', message: { id: 'm2', content: [{ type: 'text', text: 'latest' }] } },
  ].map(row => JSON.stringify(row)).join('\n'));
  const service = createTokenMonitorService({ getSession: () => ({ provider: 'claude', jsonl_path: file }) });
  try {
    const result = await service.snapshot('full');
    assert.equal(result.limited, true);
    assert.equal(result.totals?.total, 15);
    assert.equal('totalsScope' in result && result.totalsScope, 'session');
    assert.equal(result.returnedModel, null);
    assert.deepEqual('reportedModels' in result && result.reportedModels, ['claude-real']);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('per-reply models cover full history, retain turn requests and never borrow a later model', async () => {
  const rows: unknown[] = [{ type: 'turn_context', payload: { model: 'first-request' } }];
  for (let index = 0; index < 45; index++) {
    if (index === 30) rows.push({ type: 'turn_context', payload: { model: 'second-request' } });
    rows.push({ type: 'response_item', timestamp: new Date(1700000000000 + index * 1000).toISOString(), payload: {
      id: 'reply-' + index, role: 'assistant', ...(index < 44 ? { model: 'actual-' + index } : {}),
      content: [{ type: 'output_text', text: 'private-reply-body' }],
    } });
  }
  const { service, dispose } = await fixture('codex', rows);
  try {
    const result = await service.replyModels('full-model-index');
    assert.equal(result.models.length, 45);
    assert.equal(result.models[0].requestedModel, 'first-request');
    assert.equal(result.models[0].reportedModel, 'actual-0');
    assert.ok(result.models[0].messageIds.includes('reply-0'));
    assert.equal(result.models[44].requestedModel, 'second-request');
    assert.equal(result.models[44].reportedModel, null);
    assert.ok(!JSON.stringify(result).includes('private-reply-body'));
    assert.equal((await service.snapshot('full-model-index')).replies.length, 30);
  } finally { await dispose(); }
});

test('a poll that names the records it has gets only later ones, and everything once those records change', async () => {
  const reply = (index: number, model = 'model') => ({ type: 'assistant', uuid: `row-${index}`, timestamp: `2026-01-01T00:00:${String(index).padStart(2, '0')}Z`, message: { id: `message-${index}`, model, content: [{ type: 'text', text: 'body' }] } });
  const replies = (count: number) => Array.from({ length: count }, (_, index) => reply(index));
  const first = await fixture('claude', replies(12));
  const longer = await fixture('claude', replies(14));
  const rewritten = await fixture('claude', [reply(0, 'other-model'), ...replies(14).slice(1)]);
  try {
    const known = await first.service.replyModels('growing');
    assert.equal(known.from, 0);
    assert.equal(known.models.length, 12);

    const next = await longer.service.replyModels('growing-longer', known.tag);
    assert.equal(next.from, 7, 'the newest records can still change, so they are sent again');
    assert.deepEqual([...known.models.slice(0, next.from), ...next.models], (await longer.service.replyModels('growing-longer')).models);

    assert.equal((await rewritten.service.replyModels('growing-rewritten', known.tag)).from, 0);
    assert.equal((await first.service.replyModels('growing', 'not a tag')).from, 0);
  } finally { await Promise.all([first, longer, rewritten].map(({ dispose }) => dispose())); }
});

test('Claude model index retains block aliases while excluding private content and synthetic names', async () => {
  const { service, dispose } = await fixture('claude', [
    { type: 'assistant', uuid: 'row', timestamp: '2026-01-01T00:00:00Z', message: { id: 'native-message', model: 'claude-reported', content: [{ type: 'thinking', thinking: 'secret-thought' }, { type: 'text', text: 'secret-body' }] } },
    { type: 'assistant', uuid: 'synthetic-row', message: { model: '<synthetic>', content: [{ type: 'text', text: 'notice' }] } },
  ]);
  try {
    const result = await service.replyModels('claude-model-index');
    assert.ok(result.models[0].messageIds.includes('row_1'));
    assert.equal(result.models[0].reportedModel, 'claude-reported');
    assert.equal(result.models[1].reportedModel, null);
    assert.ok(!JSON.stringify(result).includes('secret-'));
  } finally { await dispose(); }
});

test('live captured ids gain model labels before transcript replies flush, including same-ms captures', async () => {
  const id = randomUUID();
  const { service, dispose } = await fixture('codex', [{type:'turn_context',timestamp:'2026-01-01T00:00:00Z',payload:{model:'live-request'}}]);
  const file = path.join(os.homedir(), '.mintcli/token-monitor', id + '.jsonl');
  await mkdir(path.dirname(file), {recursive:true});
  const capture = (item: string) => JSON.stringify({kind:'response',turnId:'turn',timestamp:'2026-01-01T00:00:01Z',model:'live-returned',itemIds:[item]}) + '\n';
  try {
    await writeFile(file, capture('live-one'));
    const first = await service.replyModels(id);
    assert.equal(first.models[0].reportedModel, 'live-returned');
    assert.equal(first.models[0].requestedModel, 'live-request');
    await appendFile(file, capture('live-two'));
    const next = await service.replyModels(id);
    assert.ok(next.models.some(record => record.messageIds.includes('live-two')));
    const claude = await fixture('claude', [{type:'assistant',uuid:'claude-row',timestamp:'2026-01-01T00:00:02Z',message:{content:[{type:'text',text:'new engine reply'}]}}]);
    try {
      assert.equal((await claude.service.replyModels(id)).models[0].reportedModel, null);
      const summary = await claude.service.snapshot(id);
      assert.ok('reportedModels' in summary);
      assert.ok(summary.reportedModels?.includes('live-returned'));
    } finally { await claude.dispose(); }

  } finally { await dispose(); await rm(file, {force:true}); }
});

test('Claude preserves missing, zero and measured reasoning without changing output totals', async () => {
  for (const reasoning of [undefined, 0, 5]) {
    const { service, dispose } = await fixture('claude', [{ type: 'assistant', uuid: 'one', message: {
      id: 'one', model: 'opus', content: [], usage: { input_tokens: 10, output_tokens: 8, reasoning_output_tokens: reasoning },
    } }]);
    try {
      const snapshot = await service.snapshot('claude-reasoning');
      assert.ok('reasoningTokens' in snapshot);
      assert.equal(snapshot.reasoningTokens, reasoning ?? null);
      assert.equal(snapshot.usage[0].reasoningTokens, reasoning ?? null);
      assert.equal(snapshot.totals?.total, 18);
    } finally { await dispose(); }
  }
});

test('Codex v0.109.0 parser skips repeated cumulative usage checkpoints while keeping distinct equal turns', async () => {
  const usage = (input: number, cache: number, output: number, reasoning: number) => ({
    input_tokens: input,
    cached_input_tokens: cache,
    output_tokens: output,
    reasoning_output_tokens: reasoning,
    total_tokens: input + output,
  });
  const first = usage(120, 20, 40, 8);
  const second = usage(60, 10, 20, 5);
  const repeatedRow = {
    type: 'event_msg',
    timestamp: '2026-05-30T03:00:02.000Z',
    payload: { type: 'token_count', info: { last_token_usage: second, total_token_usage: usage(180, 30, 60, 13) } },
  };
  const { service, dispose } = await fixture('codex', [
    { type: 'event_msg', timestamp: '2026-05-30T03:00:01.000Z', payload: { type: 'token_count', info: { last_token_usage: first, total_token_usage: first } } },
    repeatedRow,
    repeatedRow,
    { type: 'event_msg', timestamp: '2026-05-30T03:00:03.000Z', payload: { type: 'token_count', info: { last_token_usage: second, total_token_usage: usage(240, 40, 80, 18) } } },
  ]);
  try {
    const snapshot = await service.snapshot('codex-repeat');
    assert.equal(snapshot.usage.length, 3);
    assert.equal(snapshot.totals?.total, 320);
  } finally { await dispose(); }
});

test('v0.110.0 compressed multi-frame .jsonl.zst Codex and Claude transcripts recover history, titles and cache share', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'monitor-zst-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const codexHome = path.join(directory, 'codex-home');
  const archiveDir = path.join(codexHome, 'archived_sessions');
  await mkdir(archiveDir, { recursive: true });
  await writeFile(
    path.join(codexHome, 'session_index.jsonl'),
    JSON.stringify({ id: 'thread-zst', thread_name: 'Compressed Codex Archive' }) + '\n',
  );
  const codexFile = path.join(archiveDir, 'rollout-2026-12-19T10-00-00-thread-zst.jsonl.zst');
  const frame1 = zstdCompressSync(Buffer.from(
    [
      { type: 'turn_context', timestamp: '2026-12-19T10:00:00.000Z', payload: { model: 'gpt-6.3-astra' } },
      { type: 'response_item', timestamp: '2026-12-19T10:00:01.000Z', payload: { id: 'msg-z1', role: 'assistant', model: 'gpt-6.3-astra', content: [{ type: 'output_text', text: 'Compressed reply' }] } },
    ].map(row => JSON.stringify(row)).join('\n') + '\n',
  ));
  const frame2 = zstdCompressSync(Buffer.from(
    JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-12-19T10:00:02.000Z',
      payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 100, cached_input_tokens: 75, output_tokens: 20 }, total_token_usage: { input_tokens: 100, cached_input_tokens: 75, output_tokens: 20 } } },
    }) + '\n',
  ));
  await writeFile(codexFile, Buffer.concat([frame1, frame2]));

  const claudeFile = path.join(directory, 'claude.jsonl.zst');
  const claudeRow = {
    uuid: 'cz-1',
    type: 'assistant',
    timestamp: '2026-12-19T10:01:00.000Z',
    message: { id: 'cm-1', model: 'claude-opus-5-5', usage: { input_tokens: 20, output_tokens: 10, cache_read_input_tokens: 80 }, content: [{ type: 'text', text: 'Claude compressed' }] },
  };
  await writeFile(claudeFile, zstdCompressSync(Buffer.from([claudeRow, claudeRow].map(row => JSON.stringify(row)).join('\n') + '\n')));

  const noCacheFile = path.join(directory, 'plain.jsonl');
  await writeFile(noCacheFile, JSON.stringify({
    type: 'event_msg',
    timestamp: '2026-12-19T10:02:00.000Z',
    payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 50, output_tokens: 10 }, total_token_usage: { input_tokens: 50, output_tokens: 10 } } },
  }) + '\n');

  const sessions = [
    { session_id: 'z-codex', provider_session_id: 'thread-zst', provider: 'codex', model: 'gpt-6.3-astra', isArchived: 1, jsonl_path: codexFile },
    { session_id: 'z-claude', provider: 'claude', model: 'claude-opus-5-5', jsonl_path: claudeFile },
    { session_id: 'no-cache', provider: 'codex', model: 'gpt-6.3-astra', jsonl_path: noCacheFile },
  ];
  const service = createTokenMonitorService({
    getSession: id => sessions.find(row => row.session_id === id) || null,
    listSessions: () => sessions,
  });

  const history = await service.sessions();
  assert.equal(history.sessions[0].title, 'Compressed Codex Archive');
  assert.equal(history.sessions[0].totals?.total, 120);
  assert.deepEqual(history.sessions[0].reportedModels, ['gpt-6.3-astra']);
  assert.equal(history.sessions[1].totals?.total, 110);

  const codexSnap = await service.snapshot('z-codex');
  assert.equal(codexSnap.status, 'ok');
  assert.equal(codexSnap.replies[0].content, 'Compressed reply');
  assert.equal(codexSnap.totals?.total, 120);
  assert.equal(codexSnap.cacheReadShare, 0.75);

  const claudeSnap = await service.snapshot('z-claude');
  assert.equal(claudeSnap.status, 'ok');
  assert.equal(claudeSnap.replies[0].content, 'Claude compressed');
  assert.equal(claudeSnap.totals?.total, 110);
  assert.equal(claudeSnap.cacheReadShare, 0.8);

  const noCacheSnap = await service.snapshot('no-cache');
  assert.equal(noCacheSnap.cacheReadShare, null);
});
