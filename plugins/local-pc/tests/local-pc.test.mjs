import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

import { createPcAgentRuntime } from '../companion/pc-agent.mjs';
import { createPluginServer } from '../server.mjs';
import { registerAllProviders } from '../register-mcp.mjs';

const require = createRequire(import.meta.url);
const { WebSocket, WebSocketServer } = require('ws');
const TOML = require('@iarna/toml');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function listenServer(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve(server.address().port);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.closeWebSockets?.();
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

test('companion pc-agent enforces allowed roots, blocks traversal and sensitive paths, and supports read/search/write/exec', async () => {
  const tmp = makeTempDir('lpc-agent-');
  const rootDir = path.join(tmp, 'workspace');
  const outsideDir = path.join(tmp, 'outside');
  fs.mkdirSync(path.join(rootDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(rootDir, '.ssh'), { recursive: true });
  fs.mkdirSync(path.join(rootDir, 'node_modules', 'pkg'), { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  fs.writeFileSync(path.join(rootDir, 'src', 'hello.txt'), 'line1\nneedle target\nline3\n', 'utf8');
  fs.writeFileSync(path.join(rootDir, '.ssh', 'id_rsa'), 'SECRET_KEY', 'utf8');
  fs.writeFileSync(path.join(rootDir, 'node_modules', 'pkg', 'index.js'), 'needle ignored', 'utf8');
  fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'OUTSIDE_DATA', 'utf8');

  // Read-only instance first
  const roAgent = createPcAgentRuntime({
    roots: [rootDir],
    secret: 'test-secret',
    label: 'Test-RO',
    allowWrite: false,
    allowExec: false,
  });

  const listed = await roAgent.handleRpc('pc_list', { path: '.', recursive: true });
  assert.ok(listed.entries.some((e) => e.path === 'src/hello.txt'));
  assert.ok(!listed.entries.some((e) => e.path.includes('.ssh')), '.ssh should be hidden by default');

  const read = await roAgent.handleRpc('pc_read', { path: 'src/hello.txt', startLine: 2, endLine: 2 });
  assert.equal(read.content, 'needle target');
  assert.equal(read.totalLines, 4);

  const searched = await roAgent.handleRpc('pc_search', { query: 'needle' });
  assert.equal(searched.matches.length, 1);
  assert.equal(searched.matches[0].path, 'src/hello.txt');
  assert.equal(searched.matches[0].line, 2);

  await assert.rejects(
    () => roAgent.handleRpc('pc_read', { path: '../outside/secret.txt' }),
    /超出授权目录范围/,
  );
  await assert.rejects(
    () => roAgent.handleRpc('pc_read', { path: '.ssh/id_rsa' }),
    /敏感目录/,
  );
  await assert.rejects(
    () => roAgent.handleRpc('pc_write', { path: 'src/new.txt', content: 'hi' }),
    /只读模式/,
  );
  await assert.rejects(
    () => roAgent.handleRpc('pc_exec', { command: 'echo hi' }),
    /未开启命令执行权限/,
  );

  // Read-write + exec instance
  const rwAgent = createPcAgentRuntime({
    roots: [rootDir],
    secret: 'test-secret',
    label: 'Test-RW',
    allowWrite: true,
    allowExec: true,
  });
  const written = await rwAgent.handleRpc('pc_write', { path: 'src/created.txt', content: 'hello world' });
  assert.equal(written.ok, true);
  assert.equal(fs.readFileSync(path.join(rootDir, 'src', 'created.txt'), 'utf8'), 'hello world');

  const execRes = await rwAgent.handleRpc('pc_exec', { command: 'node -e "console.log(40+2)"' });
  assert.equal(execRes.exitCode, 0);
  assert.equal(execRes.stdout.trim(), '42');

  // Verify HTTP loopback CORS + auth guard
  const httpServer = rwAgent.createHttpServer();
  const port = await listenServer(httpServer);
  try {
    const unauth = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(unauth.status, 401);

    const okRes = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: { 'x-pc-agent-token': 'test-secret' },
    });
    assert.equal(okRes.status, 200);
    const body = await okRes.json();
    assert.equal(body.label, 'Test-RW');
  } finally {
    await closeServer(httpServer);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('plugin server routes calls to active browser PC, supports auto-focus switching, large >64KB frames, MCP stdio, and CLI', async () => {
  const tmp = makeTempDir('lpc-e2e-');
  const pcADir = path.join(tmp, 'pc-a');
  const pcBDir = path.join(tmp, 'pc-b');
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(pcADir, { recursive: true });
  fs.mkdirSync(pcBDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const largeText = 'A'.repeat(80 * 1024); // >64KB to test 126/127 WS frame encoding
  fs.writeFileSync(path.join(pcADir, 'from_pc_a.txt'), largeText, 'utf8');
  fs.writeFileSync(path.join(pcBDir, 'from_pc_b.txt'), 'Hello from PC B!', 'utf8');

  const agentA = createPcAgentRuntime({ roots: [pcADir], secret: 's-a', label: 'Office-PC', allowWrite: true, allowExec: true });
  const agentB = createPcAgentRuntime({ roots: [pcBDir], secret: 's-b', label: 'Home-PC', allowWrite: false, allowExec: false });

  const { server: pluginServer, controlSecret } = createPluginServer({ dataDir });
  const pluginPort = await listenServer(pluginServer);
  const controlFile = path.join(dataDir, 'control.json');
  fs.writeFileSync(controlFile, JSON.stringify({ port: pluginPort, secret: controlSecret }), 'utf8');

  // Connect two simulated browser tabs (Office-PC and Home-PC) using real ws client
  function connectSimulatedBrowser(deviceId, agent, focused) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${pluginPort}/ws`);
      ws.on('open', () => {
        ws.send(JSON.stringify({
          type: 'hello',
          deviceId,
          ...agent.info(),
          mode: 'companion',
          companionConnected: true,
          focused,
        }));
      });
      ws.on('message', async (raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.type === 'welcome') {
          resolve(ws);
          return;
        }
        if (msg.type === 'rpc') {
          try {
            const result = await agent.handleRpc(msg.method, msg.params || {});
            ws.send(JSON.stringify({ id: msg.id, result }));
          } catch (err) {
            ws.send(JSON.stringify({ id: msg.id, error: { code: err.code || 'error', message: err.message } }));
          }
        }
      });
      ws.on('error', reject);
    });
  }

  const wsA = await connectSimulatedBrowser('dev-a', agentA, true);
  const wsB = await connectSimulatedBrowser('dev-b', agentB, false);

  try {
    // 1. Auto mode routes to focused PC A and handles >64KB WebSocket frame cleanly
    const readARes = await fetch(`http://127.0.0.1:${pluginPort}/call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-localpc-secret': controlSecret },
      body: JSON.stringify({ tool: 'pc_read', args: { path: 'from_pc_a.txt' } }),
    }).then((r) => r.json());
    assert.equal(readARes.ok, true);
    assert.equal(readARes.result.device.label, 'Office-PC');
    assert.equal(readARes.result.content.length, 80 * 1024);

    // 2. When user focuses PC B browser tab, active target switches automatically to Home-PC
    wsA.send(JSON.stringify({ type: 'focus', focused: false }));
    wsB.send(JSON.stringify({ type: 'focus', focused: true }));
    await new Promise((r) => setTimeout(r, 50));

    const listBRes = await fetch(`http://127.0.0.1:${pluginPort}/call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-localpc-secret': controlSecret },
      body: JSON.stringify({ tool: 'pc_list', args: { path: '.' } }),
    }).then((r) => r.json());
    assert.equal(listBRes.ok, true);
    assert.equal(listBRes.result.device.label, 'Home-PC');
    assert.ok(listBRes.result.entries.some((e) => e.name === 'from_pc_b.txt'));

    // 3. Verify companion-zip and extension-zip RPC downloads produce valid ZIP signatures (PK\x03\x04)
    const compZip = await fetch(`http://127.0.0.1:${pluginPort}/companion-zip`).then((r) => r.json());
    assert.equal(compZip.ok, true);
    const compBuf = Buffer.from(compZip.base64, 'base64');
    assert.equal(compBuf.subarray(0, 4).toString('binary'), 'PK\x03\x04');

    const extZip = await fetch(`http://127.0.0.1:${pluginPort}/extension-zip?origin=https://example.com`).then((r) => r.json());
    assert.equal(extZip.ok, true);
    const extBuf = Buffer.from(extZip.base64, 'base64');
    assert.equal(extBuf.subarray(0, 4).toString('binary'), 'PK\x03\x04');

    // 4. Verify stdio MCP server (mcp-server.mjs) end-to-end
    const mcpProc = spawn(process.execPath, [path.join(PLUGIN_DIR, 'mcp-server.mjs')], {
      env: { ...process.env, LOCAL_PC_DATA: dataDir },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const rl = readline.createInterface({ input: mcpProc.stdout });
    const responses = [];
    rl.on('line', (line) => {
      if (line.trim()) responses.push(JSON.parse(line));
    });
    const waitForId = async (targetId) => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const found = responses.find((r) => r.id === targetId);
        if (found) return found;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`Timeout waiting for MCP id ${targetId}`);
    };

    mcpProc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } })}\n`);
    const initResp = await waitForId(1);
    assert.equal(initResp.result.serverInfo.name, 'mintcli-local-pc');

    mcpProc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
    const listToolsResp = await waitForId(2);
    assert.ok(listToolsResp.result.tools.some((t) => t.name === 'pc_read'));
    assert.ok(listToolsResp.result.tools.some((t) => t.name === 'pc_exec'));

    mcpProc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'pc_read', arguments: { path: 'from_pc_b.txt' } } })}\n`);
    const readToolResp = await waitForId(3);
    assert.ok(readToolResp.result.content[0].text.includes('Hello from PC B!'));
    mcpProc.stdin.end();
    mcpProc.kill();
    rl.close();
    await new Promise((r) => mcpProc.once('exit', r));

    // 5. Verify CLI (cli.mjs) end-to-end (must be async so pluginServer in this process keeps serving!)
    const { stdout: cliOut } = await execFileAsync(process.execPath, [path.join(PLUGIN_DIR, 'cli.mjs'), 'read', 'from_pc_b.txt'], {
      env: { ...process.env, LOCAL_PC_DATA: dataDir },
      encoding: 'utf8',
    });
    assert.equal(cliOut.trim(), 'Hello from PC B!');
  } finally {
    wsA.terminate();
    wsB.terminate();
    await closeServer(pluginServer);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('register-mcp writes valid configs for Claude, Codex, Cursor, OpenCode, and Antigravity without clobbering existing entries', () => {
  const tmp = makeTempDir('lpc-reg-');
  const homeDir = path.join(tmp, 'home');
  const agyHome = path.join(tmp, 'agy-home');
  fs.mkdirSync(path.join(homeDir, '.codex'), { recursive: true });
  fs.mkdirSync(path.join(homeDir, '.config', 'opencode'), { recursive: true });
  fs.mkdirSync(path.join(agyHome, '.gemini', 'config'), { recursive: true });

  fs.writeFileSync(path.join(homeDir, '.claude.json'), JSON.stringify({ mcpServers: { existing: { command: 'foo' } } }));
  fs.writeFileSync(path.join(homeDir, '.codex', 'config.toml'), 'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "bar"\n');
  fs.writeFileSync(path.join(homeDir, '.config', 'opencode', 'opencode.jsonc'), JSON.stringify({ mcp: { old: { type: 'local', command: ['x'] } } }));
  fs.writeFileSync(path.join(agyHome, '.gemini', 'config', 'mcp_config.json'), '');

  try {
    const res = registerAllProviders({ homeDir, agyHomeDir: agyHome });
    assert.equal(res.length, 5);

    const claude = JSON.parse(fs.readFileSync(path.join(homeDir, '.claude.json'), 'utf8'));
    assert.ok(claude.mcpServers.existing);
    assert.ok(claude.mcpServers['mintcli-local-pc']);

    const codex = fs.readFileSync(path.join(homeDir, '.codex', 'config.toml'), 'utf8');
    assert.ok(codex.includes('[mcp_servers.other]'));
    assert.ok(codex.includes('[mcp_servers.mintcli-local-pc]'));
    const parsedCodex = TOML.parse(codex);
    assert.equal(parsedCodex.mcp_servers['mintcli-local-pc'].command, process.execPath);

    const cursor = JSON.parse(fs.readFileSync(path.join(homeDir, '.cursor', 'mcp.json'), 'utf8'));
    assert.ok(cursor.mcpServers['mintcli-local-pc']);

    const opencode = JSON.parse(fs.readFileSync(path.join(homeDir, '.config', 'opencode', 'opencode.jsonc'), 'utf8'));
    assert.ok(opencode.mcp.old);
    assert.equal(opencode.mcp['mintcli-local-pc'].type, 'local');

    const agy = JSON.parse(fs.readFileSync(path.join(agyHome, '.gemini', 'config', 'mcp_config.json'), 'utf8'));
    assert.ok(agy.mcpServers['mintcli-local-pc']);

    // Verify idempotent removal leaves existing entries intact
    registerAllProviders({ homeDir, agyHomeDir: agyHome, remove: true });
    const claudeAfter = JSON.parse(fs.readFileSync(path.join(homeDir, '.claude.json'), 'utf8'));
    assert.ok(claudeAfter.mcpServers.existing);
    assert.equal(claudeAfter.mcpServers['mintcli-local-pc'], undefined);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('server.mjs satisfies mintcli plugin subprocess contract and works behind /plugin-ws proxy', async () => {
  const tmpData = makeTempDir('lpc-spawn-');
  const rootDir = path.join(tmpData, 'pc-root');
  fs.mkdirSync(rootDir, { recursive: true });
  fs.writeFileSync(path.join(rootDir, 'demo.txt'), 'via-mintcli-proxy', 'utf8');

  const proc = spawn(process.execPath, [path.join(PLUGIN_DIR, 'server.mjs')], {
    env: { ...process.env, LOCAL_PC_DATA: tmpData },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const readyMsg = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server.mjs did not print ready within 5s')), 5000);
    let buf = '';
    proc.stdout.on('data', (chunk) => {
      buf += chunk.toString();
      for (const line of buf.split('\n')) {
        try {
          const parsed = JSON.parse(line.trim());
          if (parsed.ready && typeof parsed.port === 'number') {
            clearTimeout(timer);
            resolve(parsed);
            return;
          }
        } catch {}
      }
    });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`server.mjs exited early with code ${code}`));
    });
  });

  // Simulate mintcli's plugin-websocket-proxy.service.ts forwarding /plugin-ws/local-pc -> ws://127.0.0.1:port/ws
  const proxyHttp = http.createServer();
  const proxyWss = new WebSocketServer({ server: proxyHttp, path: '/plugin-ws/local-pc' });
  const proxySockets = new Set();
  proxyWss.on('connection', (clientWs) => {
    const upstream = new WebSocket(`ws://127.0.0.1:${readyMsg.port}/ws`);
    proxySockets.add(clientWs);
    proxySockets.add(upstream);
    const queued = [];
    upstream.on('open', () => {
      while (queued.length) {
        const f = queued.shift();
        upstream.send(f.data, { binary: f.isBinary });
      }
    });
    upstream.on('message', (d, isBin) => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.send(d, { binary: isBin });
    });
    clientWs.on('message', (d, isBin) => {
      if (upstream.readyState === WebSocket.OPEN) upstream.send(d, { binary: isBin });
      else if (upstream.readyState === WebSocket.CONNECTING) queued.push({ data: d, isBinary: isBin });
    });
    const closeBoth = () => { try { clientWs.terminate(); } catch {} try { upstream.terminate(); } catch {} };
    clientWs.on('close', closeBoth);
    upstream.on('close', closeBoth);
  });

  const proxyPort = await listenServer(proxyHttp);
  const agent = createPcAgentRuntime({ roots: [rootDir], secret: 'p', label: 'Proxy-PC' });

  const browserWs = await new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${proxyPort}/plugin-ws/local-pc`);
    ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', deviceId: 'proxy-pc', ...agent.info(), mode: 'companion', companionConnected: true, focused: true })));
    ws.on('message', async (raw) => {
      const m = JSON.parse(String(raw));
      if (m.type === 'welcome') return resolve(ws);
      if (m.type === 'rpc') ws.send(JSON.stringify({ id: m.id, result: await agent.handleRpc(m.method, m.params) }));
    });
    ws.on('error', reject);
  });

  try {
    const ctrl = JSON.parse(fs.readFileSync(path.join(tmpData, 'control.json'), 'utf8'));
    const res = await fetch(`http://127.0.0.1:${ctrl.port}/call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-localpc-secret': ctrl.secret },
      body: JSON.stringify({ tool: 'pc_read', args: { path: 'demo.txt' } }),
    }).then((r) => r.json());
    assert.equal(res.ok, true);
    assert.equal(res.result.content, 'via-mintcli-proxy');
    assert.equal(res.result.device.label, 'Proxy-PC');
  } finally {
    browserWs.terminate();
    for (const s of proxySockets) { try { s.terminate(); } catch {} }
    await closeServer(proxyHttp);
    proc.kill('SIGTERM');
    await new Promise((r) => proc.once('exit', r));
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('pc-agent blocks broken symlink write escape, case-insensitive sensitive dirs, file search, and sets CORS PNA header', async () => {
  const tmp = makeTempDir('lpc-sec-');
  const rootDir = path.join(tmp, 'root');
  const outsideDir = path.join(tmp, 'outside');
  fs.mkdirSync(rootDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(rootDir, 'note.txt'), 'hello', 'utf8');

  // Create a broken symlink inside rootDir pointing to a non-existent file outside rootDir
  const brokenLink = path.join(rootDir, 'escape-link.txt');
  fs.symlinkSync(path.join(outsideDir, 'pwned.txt'), brokenLink);

  const agent = createPcAgentRuntime({
    roots: [rootDir],
    secret: 'sec-token',
    label: 'Sec-PC',
    allowWrite: true,
    allowExec: false,
    allowedOrigins: ['https://allowed.example.com'],
  });

  await assert.rejects(
    () => agent.handleRpc('pc_write', { path: 'escape-link.txt', content: 'evil' }),
    /悬空符号链接/,
  );
  assert.equal(fs.existsSync(path.join(outsideDir, 'pwned.txt')), false);

  await assert.rejects(
    () => agent.handleRpc('pc_write', { path: '.SSH/authorized_keys', content: 'key' }),
    /敏感目录/,
  );

  await assert.rejects(
    () => agent.handleRpc('pc_search', { path: 'note.txt', query: 'hello' }),
    /不是目录/,
  );

  const srv = agent.createHttpServer();
  const port = await listenServer(srv);
  try {
    const preflight = await fetch(`http://127.0.0.1:${port}/health`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://allowed.example.com',
        'Access-Control-Request-Private-Network': 'true',
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://allowed.example.com');
    assert.equal(preflight.headers.get('access-control-allow-private-network'), 'true');

    const deniedOrigin = await fetch(`http://127.0.0.1:${port}/health`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example.com' },
    });
    assert.equal(deniedOrigin.headers.get('access-control-allow-origin'), null);

    const badJson = await fetch(`http://127.0.0.1:${port}/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pc-agent-token': 'sec-token' },
      body: '{invalid',
    });
    assert.equal(badJson.status, 400);
  } finally {
    await closeServer(srv);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('router sends kicked control message, handles long UTF-8 close reasons, and tracks pinnedDeviceOnline', async () => {
  const tmpData = makeTempDir('lpc-kick-');
  const { server: pluginServer, router } = createPluginServer({ dataDir: tmpData });
  const port = await listenServer(pluginServer);
  const received = [];
  let closeReason = '';

  const ws = await new Promise((resolve, reject) => {
    const sock = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    sock.on('open', () => {
      sock.send(JSON.stringify({
        type: 'hello',
        deviceId: 'kick-dev',
        label: 'Kick-PC',
        mode: 'companion',
        companionConnected: true,
        roots: ['/tmp'],
        permissions: { read: true, write: false, exec: false },
        focused: true,
      }));
    });
    sock.on('message', (raw) => {
      const m = JSON.parse(String(raw));
      received.push(m);
      if (m.type === 'welcome') resolve(sock);
    });
    sock.on('close', (_code, reasonBuf) => {
      closeReason = reasonBuf.toString('utf8');
    });
    sock.on('error', reject);
  });

  try {
    router.selectDevice('kick-dev');
    assert.equal(router.getStatus().pinnedDeviceOnline, true);

    const closed = new Promise((resolve) => ws.once('close', resolve));
    const longChineseReason = '配对密钥已被管理员重置请立即更新客户端连接配置否则无法继续使用本地文件访问服务以及终端命令执行功能请重新下载最新版本';
    router.kickDevice('kick-dev', longChineseReason);
    await closed;

    assert.ok(received.some((m) => m.type === 'kicked' && m.code === 4409));
    assert.ok(Buffer.byteLength(closeReason, 'utf8') <= 123);
    assert.equal(router.getStatus().pinnedDeviceOnline, false);
  } finally {
    ws.terminate();
    await closeServer(pluginServer);
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('pc-agent rejects non-directory cwd in pc_exec and normalizes repeated wildcards in glob search', async () => {
  const tmp = makeTempDir('lpc-edge-');
  const rootDir = path.join(tmp, 'root');
  fs.mkdirSync(rootDir, { recursive: true });
  fs.writeFileSync(path.join(rootDir, 'sample.ts'), 'const value = 123;\n', 'utf8');

  const agent = createPcAgentRuntime({
    roots: [rootDir],
    secret: 'edge-token',
    label: 'Edge-PC',
    allowWrite: false,
    allowExec: true,
  });

  try {
    await assert.rejects(
      () => agent.handleRpc('pc_exec', { command: 'echo hi', cwd: 'sample.ts' }),
      /工作目录不是文件夹/,
    );
    const searched = await agent.handleRpc('pc_search', { query: '123', glob: '*****.ts' });
    assert.equal(searched.matches.length, 1);
    assert.equal(searched.matches[0].path, 'sample.ts');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('register-mcp preserves JSONC comments-stripped content, refuses corrupt JSON, and preserves TOML [[array]] tables', () => {
  const tmp = makeTempDir('lpc-reg-safety-');
  const homeDir = path.join(tmp, 'home');
  const agyHome = path.join(tmp, 'agy-home');
  fs.mkdirSync(path.join(homeDir, '.codex'), { recursive: true });
  fs.mkdirSync(path.join(homeDir, '.config', 'opencode'), { recursive: true });
  fs.mkdirSync(path.join(agyHome, '.gemini', 'config'), { recursive: true });

  // JSONC with // comment, /* */ comment, URL string containing //, and trailing comma
  fs.writeFileSync(
    path.join(homeDir, '.config', 'opencode', 'opencode.jsonc'),
    `{
      // top comment
      "$schema": "https://opencode.ai/config.json",
      /* block comment */
      "mcp": {
        "keep-me": {
          "type": "local",
          "command": ["echo", "ok"],
        },
      },
    }`,
    'utf8',
  );

  // TOML with [[projects]] array table right after [mcp_servers.mintcli-local-pc]
  fs.writeFileSync(
    path.join(homeDir, '.codex', 'config.toml'),
    [
      '[mcp_servers.mintcli-local-pc]',
      'command = "old"',
      '',
      '[[projects]]',
      'path = "/home/ubuntu"',
      '',
    ].join('\n'),
    'utf8',
  );

  try {
    registerAllProviders({ homeDir, agyHomeDir: agyHome });
    const opencode = JSON.parse(fs.readFileSync(path.join(homeDir, '.config', 'opencode', 'opencode.jsonc'), 'utf8'));
    assert.equal(opencode.$schema, 'https://opencode.ai/config.json');
    assert.ok(opencode.mcp['keep-me'], 'existing JSONC entry must be preserved');
    assert.ok(opencode.mcp['mintcli-local-pc']);

    const codexToml = fs.readFileSync(path.join(homeDir, '.codex', 'config.toml'), 'utf8');
    assert.ok(codexToml.includes('[[projects]]'), 'TOML array table must not be deleted');
    assert.ok(codexToml.includes('path = "/home/ubuntu"'));
    TOML.parse(codexToml);

    // Corrupt JSON must throw instead of silently wiping
    fs.writeFileSync(path.join(homeDir, '.claude.json'), '{not valid json', 'utf8');
    assert.throws(
      () => registerAllProviders({ homeDir, agyHomeDir: agyHome }),
      /Refusing to overwrite invalid JSON/,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
