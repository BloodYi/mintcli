// 我的 Chrome — plugin server.
//  * control server (127.0.0.1, random port, reported to mintcli): the plugin page's RPCs plus
//    /call, the tool endpoint the `mychrome` CLI uses. /call needs the secret in control.json.
//  * bridge server (127.0.0.1, fixed port, published as wss://…/bridge): the only thing the
//    internet can reach. It accepts one Chrome extension, authenticated by the pairing token.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Bridge } from './lib/bridge.mjs';
import { createTools } from './lib/tools.mjs';
import { zip } from './lib/zip.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA = process.env.MYCHROME_DATA || path.join(process.env.HOME || '/var/lib/mintcli', '.mintcli', 'plugin-data', 'my-chrome');
const CONFIG = path.join(DATA, 'config.json'), CONTROL = path.join(DATA, 'control.json');
const DEFAULTS = { token: '', issuedAt: 0, bridgePort: 18470, publicUrl: '' };
fs.mkdirSync(DATA, { recursive: true, mode: 0o700 });

const log = (...a) => console.error(new Date().toISOString(), ...a);
const read = (f, d = null) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
function writeJson(file, obj) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 1), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
let config = { ...DEFAULTS, ...(read(CONFIG, {}) || {}) };
if (process.env.MYCHROME_BRIDGE_PORT) config.bridgePort = Number(process.env.MYCHROME_BRIDGE_PORT);
function newToken() { config.token = randomBytes(32).toString('base64url'); config.issuedAt = Date.now(); writeJson(CONFIG, config); }
if (!config.token) newToken();

const controlSecret = randomBytes(32).toString('base64url');
const bridge = new Bridge({ getToken: () => config.token, log });
const tools = createTools({ bridge, log });
let bridgeError = '';

const publicUrl = () => config.publicUrl || `ws://127.0.0.1:${config.bridgePort}/bridge`;
const connectionCode = () => 'mcb1:' + Buffer.from(JSON.stringify({ u: publicUrl(), t: config.token, i: config.issuedAt })).toString('base64url');
const extensionVersion = () => (read(path.join(HERE, 'extension', 'manifest.json'), {}) || {}).version || '';

function extensionZip() {
  const dir = path.join(HERE, 'extension'), files = [];
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(r);
      else if (e.name !== 'default-config.json') files.push({ name: `mintcli-chrome-bridge/${r}`, data: fs.readFileSync(path.join(dir, r)) });
    }
  };
  walk('');
  // The connection code travels inside the zip, so loading the folder is all the user has to do.
  files.push({ name: 'mintcli-chrome-bridge/default-config.json', data: Buffer.from(JSON.stringify({ code: connectionCode() })) });
  return zip(files);
}

function status() {
  const info = bridge.info;
  return {
    ok: true, connected: Boolean(info), browser: info, publicUrl: publicUrl(), publicConfigured: Boolean(config.publicUrl),
    tokenIssuedAt: config.issuedAt, bridgePort: config.bridgePort, bridgeError, extensionVersion: extensionVersion(),
    current: tools.current(), activity: tools.activity(),
  };
}

async function body(req, limit = 4 * 1024 * 1024) {
  let b = '';
  for await (const chunk of req) { b += chunk; if (b.length > limit) throw new Error('请求体太大'); }
  return b ? JSON.parse(b) : {};
}
const same = (a, b) => timingSafeEqual(createHash('sha256').update(String(a)).digest(), createHash('sha256').update(String(b)).digest());

const control = http.createServer(async (req, res) => {
  const send = (o, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  try {
    const url = new URL(req.url, 'http://x');
    const route = `${req.method} ${url.pathname}`;
    if (route === 'POST /call') {
      if (!same(req.headers['x-mychrome-secret'] || '', controlSecret)) return send({ ok: false, code: 'unauthorized', error: 'bad control secret' }, 401);
      const b = await body(req);
      try { return send({ ok: true, ...(await tools.run(String(b.tool || ''), b.args || {})) }); } catch (e) {
        return send({ ok: false, code: e.code || 'error', error: String(e.message || e) });
      }
    }
    if (route === 'GET /status') return send(status());
    if (route === 'GET /setup') return send({ ok: true, code: connectionCode(), publicUrl: publicUrl() });
    if (route === 'GET /extension') return send({ ok: true, filename: `mintcli-chrome-bridge-${extensionVersion()}.zip`, base64: extensionZip().toString('base64') });
    if (route === 'POST /rotate') { newToken(); bridge.kick(4401, 'token rotated'); return send({ ...status(), rotated: true }); }
    if (route === 'POST /disconnect') { bridge.kick(4409, 'kicked from plugin page'); return send(status()); }
    if (route === 'POST /test') {
      try { const r = await tools.run('tabs', {}); return send({ ok: true, tabs: r.data }); } catch (e) { return send({ ok: false, error: String(e.message || e) }); }
    }
    send({ ok: false, error: 'not found' }, 404);
  } catch (e) { send({ ok: false, error: String(e.message || e).slice(0, 300) }); }
});

const bridgeHttp = http.createServer((req, res) => {
  res.writeHead(req.url === '/' ? 200 : 404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
  res.end(req.url === '/' ? 'mintcli chrome bridge\n' : 'not found\n');
});
bridge.listen(bridgeHttp);
bridgeHttp.on('error', (e) => { bridgeError = e.code === 'EADDRINUSE' ? `端口 ${config.bridgePort} 被占用，浏览器连不进来` : String(e.message); log('bridge listen error:', e.message); });
bridgeHttp.listen(config.bridgePort, '127.0.0.1', () => log(`bridge listening on 127.0.0.1:${config.bridgePort}`));

process.on('uncaughtException', (e) => log('uncaughtException:', e && e.stack || e));
process.on('unhandledRejection', (e) => log('unhandledRejection:', e && e.stack || e));
const cleanup = () => { try { if ((read(CONTROL) || {}).pid === process.pid) fs.unlinkSync(CONTROL); } catch {} process.exit(0); };
process.on('SIGTERM', cleanup); process.on('SIGINT', cleanup);

control.listen(0, '127.0.0.1', () => {
  const port = control.address().port;
  writeJson(CONTROL, { port, secret: controlSecret, pid: process.pid, startedAt: Date.now() });
  console.log(JSON.stringify({ ready: true, port }));
});
