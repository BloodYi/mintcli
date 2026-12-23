// Regression tests for the 2026-12-22 fixes: routing, dropped connections, reading, exec, search, transfer, packaging.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createPcAgentRuntime, installCompanion, uninstallCompanion, parseNetstatPid } from '../companion/pc-agent.mjs';
import { createPluginServer } from '../server.mjs';

const { WebSocket } = createRequire(import.meta.url)('ws');
const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmpDir = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'lpc-fix-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

async function startServer(t, options = {}) {
  const dataDir = options.dataDir || tmpDir(t);
  const { server, router, controlSecret } = createPluginServer({ ...options, dataDir });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  fs.writeFileSync(path.join(dataDir, 'control.json'), JSON.stringify({ port, secret: controlSecret }));
  t.after(() => { server.closeWebSockets(); server.close(); server.closeAllConnections(); });
  return { port, router, dataDir };
}
async function connect(port, hello, { agent = null, onMessage = () => {} } = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  ws.on('error', () => {});
  await new Promise((resolve) => {
    ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', mode: 'companion', companionConnected: true, focused: false, permissions: { read: true, write: true, exec: true }, ...hello })));
    ws.on('message', async (raw) => {
      const m = JSON.parse(String(raw));
      onMessage(m);
      if (m.type === 'welcome') resolve();
      if (m.type !== 'rpc') return;
      try {
        ws.send(JSON.stringify({ id: m.id, result: agent ? await agent.handleRpc(m.method, m.params) : { ranOn: hello.label } }));
      } catch (e) { ws.send(JSON.stringify({ id: m.id, error: { code: e.code, message: e.message } })); }
    });
  });
  return ws;
}
const until = async (fn, ms = 3000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await sleep(20); } return false; };

test('a pinned computer that is offline is never replaced by another one, even after a restart', async (t) => {
  const s = await startServer(t);
  const a = await connect(s.port, { deviceId: 'A', label: 'PC-A', machineId: 'ma' });
  await connect(s.port, { deviceId: 'B', label: 'PC-B', machineId: 'mb' });
  s.router.selectDevice('A');
  a.close();
  await until(() => s.router.getStatus().devices.length === 1);
  for (const [tool, args] of [['pc_write', { path: 'x', content: 'y' }], ['pc_exec', { command: 'x' }], ['pc_list', {}]]) {
    await assert.rejects(() => s.router.runTool(tool, args), { code: 'pinned_offline' });
  }
  assert.equal(s.router.getStatus().activeDevice, null);
  const restarted = await startServer(t, { dataDir: s.dataDir });
  await connect(restarted.port, { deviceId: 'B', label: 'PC-B', machineId: 'mb' });
  await assert.rejects(() => restarted.router.runTool('pc_exec', { command: 'x' }), { code: 'pinned_offline' });
  // The same computer through another bridge (page instead of extension) does count.
  await connect(restarted.port, { deviceId: 'A-page', label: 'PC-A', machineId: 'ma' });
  assert.equal((await restarted.router.runTool('pc_exec', { command: 'x' })).ranOn, 'PC-A');
  restarted.router.selectDevice('auto');
  assert.equal(fs.existsSync(path.join(s.dataDir, 'pinned-device.json')), false);
});

test('exec finds the one computer that can run commands and refuses to guess between two', async (t) => {
  const s = await startServer(t);
  await connect(s.port, { deviceId: 'F', label: 'Folder', mode: 'browser-fs', companionConnected: false, focused: true, permissions: { read: true, write: false, exec: false } });
  await assert.rejects(() => s.router.runTool('pc_exec', { command: 'x' }), { code: 'companion_required' });
  await connect(s.port, { deviceId: 'B', label: 'PC-B', machineId: 'mb' });
  assert.equal((await s.router.runTool('pc_exec', { command: 'x' })).ranOn, 'PC-B');
  assert.equal((await s.router.runTool('pc_list', {})).ranOn, 'Folder');
  await connect(s.port, { deviceId: 'C', label: 'PC-C', machineId: 'mc' });
  await assert.rejects(() => s.router.runTool('pc_exec', { command: 'x' }), { code: 'ambiguous_device' });
});

test('dropped, kicked and silent connections leave the list quickly', async (t) => {
  const s = await startServer(t, { routerOptions: { pingIntervalMs: 100, proto2StaleTimeoutMs: 500, staleTimeoutMs: 1500 } });
  const names = () => s.router.getStatus().devices.map((d) => d.deviceId);
  const dropped = await connect(s.port, { deviceId: 'dropped' });
  dropped._socket.end(); // FIN without a WebSocket close frame
  assert.ok(await until(() => names().length === 0, 400));
  const kicked = await connect(s.port, { deviceId: 'kicked' });
  kicked._socket.pause();
  s.router.kickDevice('kicked');
  assert.deepEqual(names(), []);
  const alive = await connect(s.port, { deviceId: 'alive', proto: 2 }, { onMessage: (m) => { if (m.type === 'ping') alive.send('{"type":"pong"}'); } });
  const silent = await connect(s.port, { deviceId: 'silent', proto: 2 });
  const old = await connect(s.port, { deviceId: 'old' });
  await sleep(900);
  assert.deepEqual(names().sort(), ['alive', 'old']);
  await sleep(900);
  assert.deepEqual(names(), ['alive']);
  silent.terminate(); old.terminate();
});

test('reads any part of a large file, its tail, and Chinese encodings', async (t) => {
  const root = tmpDir(t);
  const agent = createPcAgentRuntime({ roots: [root], secret: 's', allowWrite: true });
  const read = (args) => agent.handleRpc('pc_read', args);
  fs.writeFileSync(`${root}/app.log`, Array.from({ length: 60000 }, (_, i) => `line ${i + 1} xxxxxxxxxxxx`).join('\n'));
  let r = await read({ path: 'app.log', startLine: 59999, endLine: 60010 });
  assert.equal(r.content, 'line 59999 xxxxxxxxxxxx\nline 60000 xxxxxxxxxxxx');
  assert.deepEqual([r.totalLines, r.startLine, r.endLine, r.truncatedByBytes], [60000, 59999, 60000, false]);
  r = await read({ path: 'app.log', tailLines: 2 });
  assert.deepEqual([r.content, r.startLine, r.endLine], ['line 59999 xxxxxxxxxxxx\nline 60000 xxxxxxxxxxxx', 59999, 60000]);
  // Paging through nextStartLine returns every line exactly once.
  const all = [];
  for (let next = 1; next;) { r = await read({ path: 'app.log', startLine: next }); all.push(r.content); next = r.nextStartLine; }
  assert.equal(all.join('\n'), fs.readFileSync(`${root}/app.log`, 'utf8'));
  assert.ok(all.length > 1);
  assert.match((await read({ path: 'app.log', startLine: 70000 })).note, /只有 60000 行/);
  // 20 MB file, tail read from a window
  fs.writeFileSync(`${root}/big.log`, `${'0123456789abcdef\n'.repeat(1_250_000)}最后一行`);
  r = await read({ path: 'big.log', tailLines: 2 });
  assert.deepEqual([r.content, r.totalLines], ['0123456789abcdef\n最后一行', null]);
  // One huge line stays bounded
  fs.writeFileSync(`${root}/one.json`, 'x'.repeat(3_000_000));
  r = await read({ path: 'one.json' });
  assert.ok(r.content.length <= 512 * 1024 && r.truncatedByBytes);

  await agent.handleRpc('pc_write', { path: 'gbk.txt', content: '你好，世界\r\n第二行', encoding: 'gbk' });
  assert.deepEqual([...fs.readFileSync(`${root}/gbk.txt`).subarray(0, 4)], [0xc4, 0xe3, 0xba, 0xc3]);
  r = await read({ path: 'gbk.txt' });
  assert.deepEqual([r.content, r.encoding], ['你好，世界\n第二行', 'gbk']);
  for (const encoding of ['utf-16le', 'utf-16be']) {
    await agent.handleRpc('pc_write', { path: 'u16.txt', content: '你好 abc', encoding });
    r = await read({ path: 'u16.txt' });
    assert.deepEqual([r.content, r.encoding], ['你好 abc', encoding]);
  }
  fs.writeFileSync(`${root}/nobom.txt`, Buffer.from('plain english text', 'utf16le'));
  assert.equal((await read({ path: 'nobom.txt' })).content, 'plain english text');
  fs.writeFileSync(`${root}/late.log`, Buffer.concat([Buffer.from('ascii line\n'.repeat(420_000)), Buffer.from([0xc4, 0xe3, 0xba, 0xc3])]));
  assert.equal((await read({ path: 'late.log', tailLines: 1 })).content, '你好');
  fs.writeFileSync(`${root}/utf8.txt`, '中文'.repeat(200_000)); // characters straddle every chunk boundary
  r = await read({ path: 'utf8.txt' });
  assert.ok(r.encoding === 'utf-8' && !r.content.includes('\ufffd'));
  assert.match((await agent.handleRpc('pc_write', { path: 'gbk.txt', content: 'x' })).note, /gbk/);
  await assert.rejects(() => agent.handleRpc('pc_write', { path: 'e.txt', content: '😀', encoding: 'gbk' }), /GBK/);
  fs.writeFileSync(`${root}/a.bin`, Buffer.from([1, 0, 2, 0, 0, 9]));
  assert.equal((await read({ path: 'a.bin' })).binary, true);
  assert.equal((await read({ path: 'a.bin', path2: 1 })).size, 6);
  fs.writeFileSync(`${root}/empty.txt`, '');
  assert.equal((await read({ path: 'empty.txt' })).content, '');
});

test('exec survives long output, stops the whole process tree on timeout, and does not wait for background programs', async (t) => {
  const root = tmpDir(t);
  const agent = createPcAgentRuntime({ roots: [root], secret: 's', allowExec: true });
  const run = (command, timeoutSec) => agent.handleRpc('pc_exec', { command, timeoutSec });
  let r = await run('echo BEGIN; head -c 5000000 /dev/zero | tr "\\0" a; echo END; exit 0');
  assert.equal(r.exitCode, 0);
  assert.ok(r.stdout.startsWith('BEGIN') && r.stdout.trimEnd().endsWith('END') && r.stdout.length < 140_000);
  assert.match(r.note, /输出过长/);
  assert.equal((await run('exit 3')).exitCode, 3);
  let started = Date.now();
  r = await run('(sleep 3; touch late) & wait', 1);
  assert.ok(r.killed && r.exitCode !== 0 && Date.now() - started < 2500);
  await sleep(2500);
  assert.equal(fs.existsSync(path.join(root, 'late')), false, 'child processes must be stopped too');
  started = Date.now();
  r = await run('sleep 5 & echo started');
  assert.ok(Date.now() - started < 3000 && r.stdout.trim() === 'started' && r.exitCode === 0);
  r = await run("printf '\\304\\343\\272\\303'");
  assert.equal(r.stdout, '你好');
});

test('search reaches files behind thousands of others and says when it did not finish', async (t) => {
  const root = tmpDir(t);
  fs.mkdirSync(`${root}/aaa`); fs.mkdirSync(`${root}/zzz`); fs.mkdirSync(`${root}/node_modules`);
  for (let i = 0; i < 4000; i += 1) fs.writeFileSync(`${root}/aaa/f${i}.txt`, '');
  fs.writeFileSync(`${root}/zzz/report.docx`, 'x');
  fs.writeFileSync(`${root}/zzz/gbk.txt`, Buffer.from([0xc4, 0xe3, 0xba, 0xc3]));
  const agent = createPcAgentRuntime({ roots: [root], secret: 's' });
  let r = await agent.handleRpc('pc_search', { glob: '*.docx' });
  assert.deepEqual([r.matches.map((m) => m.path), r.truncated, r.skippedDirs], [['zzz/report.docx'], false, ['node_modules']]);
  assert.equal((await agent.handleRpc('pc_search', { query: '你好' })).matches[0].path, 'zzz/gbk.txt');
  r = await agent.handleRpc('pc_search', { glob: '*.txt', maxResults: 5 });
  assert.deepEqual([r.matches.length, r.stoppedBy], [5, 'maxResults']);
});

test('binary files travel both ways intact, stay on one computer, and never damage the target', async (t) => {
  const s = await startServer(t);
  process.env.LOCAL_PC_DATA = s.dataDir;
  const { callPluginServer } = await import('../mcp-server.mjs');
  const root = tmpDir(t); const work = tmpDir(t);
  const agent = createPcAgentRuntime({ roots: [root], secret: 's', allowWrite: true });
  const ws = await connect(s.port, { deviceId: 'P', label: 'PC', ...agent.info(), focused: true }, { agent });
  const bytes = Buffer.alloc(5_000_001, 0).map((_, i) => (i * 31 + (i >> 8)) & 0xff);
  fs.writeFileSync(`${work}/in.bin`, bytes);
  await callPluginServer('pc_push', { localPath: `${work}/in.bin`, path: 'sub/图片.bin' });
  assert.ok(fs.readFileSync(`${root}/sub/图片.bin`).equals(bytes));
  await assert.rejects(() => callPluginServer('pc_push', { localPath: `${work}/in.bin`, path: 'sub/图片.bin' }), /已存在/);
  const pulled = await callPluginServer('pc_pull', { path: 'sub/图片.bin' });
  t.after(() => fs.rmSync(path.dirname(pulled.savedTo), { recursive: true, force: true }));
  assert.equal(path.basename(pulled.savedTo), '图片.bin');
  assert.ok(fs.readFileSync(pulled.savedTo).equals(bytes));
  fs.writeFileSync(`${work}/exists`, 'keep');
  await assert.rejects(() => callPluginServer('pc_pull', { path: 'sub/图片.bin', savePath: `${work}/exists` }), /overwrite/);
  assert.equal(fs.readFileSync(`${work}/exists`, 'utf8'), 'keep');
  fs.writeFileSync(`${work}/zero`, '');
  await callPluginServer('pc_push', { localPath: `${work}/zero`, path: 'zero' });
  assert.equal(fs.statSync(`${root}/zero`).size, 0);
  await agent.handleRpc('pc_upload', { path: 'zero', uploadId: 'aaaaaaaa', offset: 0, data: 'AAAA' });
  await assert.rejects(async () => agent.handleRpc('pc_upload', { path: 'zero', uploadId: 'aaaaaaaa', offset: 99, data: 'AAAA' }), { code: 'bad_offset' });
  assert.equal(fs.statSync(`${root}/zero`).size, 0, 'an unfinished upload leaves the target alone');
  assert.equal(s.router.getStatus().activity.filter((a) => a.tool === 'pc_download' && a.ok).length, 1, 'one entry per transfer, not per chunk');
  ws.close();
  await until(() => s.router.getStatus().devices.length === 0);
  await connect(s.port, { deviceId: 'old', label: 'Old' });
  await assert.rejects(() => callPluginServer('pc_pull', { path: 'x' }), /版本太旧/);
  await assert.rejects(() => s.router.runTool('pc_write', { path: 'x', content: 'x', encoding: 'gbk' }), { code: 'client_outdated' });
});

test('a transfer continues after the connection drops, whether or not the last chunk had arrived', async (t) => {
  const s = await startServer(t);
  process.env.LOCAL_PC_DATA = s.dataDir;
  const { callPluginServer } = await import('../mcp-server.mjs');
  const root = tmpDir(t); const work = tmpDir(t);
  const agent = createPcAgentRuntime({ roots: [root], secret: 's', allowWrite: true });
  const bytes = Buffer.alloc(4_000_000).map((_, i) => (i * 13 + (i >> 7)) & 0xff);
  fs.writeFileSync(`${work}/in.bin`, bytes);
  // Drops the connection on chosen transfer calls: 'before' the companion runs it, or 'after' (answer lost).
  let calls = 0;
  let drops = {};
  let ws;
  const flaky = { handleRpc: async (method, params) => {
    const drop = method === 'pc_upload' || method === 'pc_download' ? drops[++calls] : null;
    const result = drop === 'before' ? null : await agent.handleRpc(method, params);
    if (drop) { ws.terminate(); setTimeout(() => void link(), 300); throw new Error('dropped'); }
    return result;
  } };
  const link = async () => { ws = await connect(s.port, { deviceId: 'P', label: 'PC', ...agent.info() }, { agent: flaky }); };
  await link();
  await connect(s.port, { deviceId: 'other', label: 'Other', features: ['transfer'], focused: false });
  s.router.selectDevice('P');
  for (const [name, plan] of [['first', { 1: 'before' }], ['middle', { 2: 'before', 4: 'after' }], ['lost-first', { 1: 'after' }]]) {
    calls = 0; drops = plan;
    const res = await callPluginServer('pc_push', { localPath: `${work}/in.bin`, path: `${name}.bin` });
    assert.equal(res.device.deviceId, 'P');
    assert.ok(fs.readFileSync(`${root}/${name}.bin`).equals(bytes), name);
  }
  // Final chunk done, only its answer lost
  calls = 0; drops = {};
  await callPluginServer('pc_push', { localPath: `${work}/in.bin`, path: 'count.bin' });
  const total = calls;
  calls = 0; drops = { [total]: 'after' };
  await callPluginServer('pc_push', { localPath: `${work}/in.bin`, path: 'final.bin', overwrite: false });
  assert.ok(fs.readFileSync(`${root}/final.bin`).equals(bytes));
  calls = 0; drops = { 1: 'before', 3: 'after' };
  await callPluginServer('pc_pull', { path: 'final.bin', savePath: `${work}/out.bin` });
  assert.ok(fs.readFileSync(`${work}/out.bin`).equals(bytes));
  assert.deepEqual(fs.readdirSync(root).filter((f) => f.endsWith('.part')), []);
});

test('the companion cannot be told to rewrite itself', async (t) => {
  const home = tmpDir(t);
  const dir = path.join(home, 'mintcli-pc', 'companion');
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.join(HERE, 'companion', 'pc-agent.mjs'), path.join(dir, 'pc-agent.mjs'));
  const mod = await import(path.join(dir, 'pc-agent.mjs'));
  const agent = mod.createPcAgentRuntime({ roots: [home], secret: 's', allowWrite: true });
  for (const p of ['mintcli-pc/companion/config.json', 'mintcli-pc/extensions/x.js']) {
    await assert.rejects(async () => agent.handleRpc('pc_write', { path: p, content: '{}' }), { code: 'protected_path' });
  }
  await agent.handleRpc('pc_write', { path: 'fine.txt', content: 'x' });
});

test('install kit: valid zip, extension limited to one site, installs, replaces an old companion, uninstalls', async (t) => {
  const s0 = tmpDir(t);
  const myChromeDir = path.join(s0, 'my-chrome'); const myChromeData = path.join(s0, 'my-chrome-data');
  fs.mkdirSync(path.join(myChromeDir, 'extension'), { recursive: true }); fs.mkdirSync(myChromeData);
  fs.writeFileSync(path.join(myChromeDir, 'extension', 'manifest.json'), '{"name":"bridge"}');
  fs.writeFileSync(path.join(myChromeData, 'config.json'), JSON.stringify({ token: 'tok', issuedAt: 5, publicUrl: 'wss://c.example/bridge' }));
  const s = await startServer(t, { myChromeDir, myChromeData });
  const get = async (q) => (await fetch(`http://127.0.0.1:${s.port}${q}`)).json();
  assert.equal((await get('/kit-zip')).ok, false);
  assert.equal((await get('/kit-zip?origin=javascript:alert(1)')).ok, false);
  const kit = await get('/kit-zip?origin=https://mint.example.com');
  fs.writeFileSync(`${s0}/kit.zip`, Buffer.from(kit.base64, 'base64'));
  execFileSync('python3', ['-c', 'import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; z.extractall(sys.argv[2])', `${s0}/kit.zip`, s0]);
  const root = `${s0}/mintcli-pc-kit`;
  const manifest = JSON.parse(fs.readFileSync(`${root}/extensions/mintcli-local-pc/manifest.json`, 'utf8'));
  assert.deepEqual(manifest.content_scripts[0].matches, ['https://mint.example.com/*']);
  assert.deepEqual(manifest.host_permissions, ['http://127.0.0.1/*', 'https://mint.example.com/*']);
  const code = JSON.parse(fs.readFileSync(`${root}/extensions/mintcli-chrome-bridge/default-config.json`, 'utf8')).code;
  assert.deepEqual(JSON.parse(Buffer.from(code.slice(5), 'base64url')), { u: 'wss://c.example/bridge', t: 'tok', i: 5 });

  // Use a free port so a real companion on this machine is never touched.
  const free = await new Promise((r) => { const h = http.createServer().listen(0, '127.0.0.1', () => { const { port } = h.address(); h.close(() => r(port)); }); });
  const cfg = JSON.parse(fs.readFileSync(`${root}/companion/config.json`, 'utf8'));
  fs.writeFileSync(`${root}/companion/config.json`, JSON.stringify({ ...cfg, port: free }));
  // A 1.0.0 companion: knows /health but not /shutdown.
  const old = http.createServer((req, res) => { res.statusCode = req.url === '/health' ? 200 : 404; res.end('{"ok":true}'); });
  await new Promise((r) => old.listen(free, '127.0.0.1', r));
  const calls = [];
  const run = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === 'netstat') return { stdout: `\r\n  TCP    127.0.0.1:${free}    0.0.0.0:0    LISTENING    4242\r\n` };
    if (cmd === 'taskkill') { old.close(); old.closeAllConnections(); }
    return { stdout: '' };
  };
  const home = path.join(s0, 'home dir'); fs.mkdirSync(home);
  const opts = { platform: 'win32', home, sourceDir: `${root}/companion`, run, log: () => {} };
  const health = () => fetch(`http://127.0.0.1:${free}/health`, { headers: { 'x-pc-agent-token': cfg.secret } }).then((r) => r.json()).catch(() => null);
  try {
    const done = await installCompanion({ allowWrite: true, allowExec: true, roots: [] }, opts);
    assert.deepEqual(calls.find((c) => c[0] === 'taskkill'), ['taskkill', '/PID', '4242', '/F']);
    const reg = calls.find((c) => c[0] === 'reg');
    assert.equal(reg[reg.indexOf('/d') + 1], `"${process.execPath}" "${done.script}" --background`);
    assert.deepEqual((await health()).permissions, { read: true, write: true, exec: true });
    assert.ok(fs.existsSync(path.join(home, 'mintcli-pc', 'extensions', 'mintcli-local-pc', 'background.js')));
    // Re-running with other permissions replaces the running one without taskkill, and keeps custom roots.
    const file = path.join(home, 'mintcli-pc', 'companion', 'config.json');
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file)), roots: [s0] }));
    calls.length = 0;
    await installCompanion({ allowWrite: null, allowExec: null, roots: [] }, opts);
    assert.ok(!calls.some((c) => c[0] === 'taskkill'));
    const now = await health();
    assert.deepEqual([now.permissions, now.roots], [{ read: true, write: false, exec: false }, [fs.realpathSync(s0)]]);
    assert.ok(!fs.readFileSync(path.join(home, 'mintcli-pc', 'companion', 'companion.log'), 'utf8').includes(cfg.secret));
  } finally {
    await uninstallCompanion(opts);
  }
  assert.equal(await health(), null);
  assert.deepEqual(calls.at(-1).slice(0, 2), ['reg', 'delete']);
  assert.equal(parseNetstatPid('  TCP    127.0.0.1:184710   0.0.0.0:0   LISTENING   7', 18471), null);
});

test('page and companion share the same text code', () => {
  const block = (f) => { const s = fs.readFileSync(path.join(HERE, f), 'utf8'); return s.slice(s.indexOf('// <shared-text>'), s.indexOf('// </shared-text>')); };
  assert.ok(block('index.js').length > 1000);
  assert.equal(block('index.js'), block('companion/pc-agent.mjs'));
});
