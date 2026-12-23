// mintcli Local PC Plugin Server
// - Exposes HTTP RPCs (/api/plugins/local-pc/rpc/*) + WebSocket (/plugin-ws/local-pc -> /ws)
// - Exposes /call authenticated by control.json secret for mcp-server.mjs & localpc CLI
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createDeviceRouter, LocalPcError } from './lib/router.mjs';
import { attachPureWebSocketServer } from './lib/ws-server.mjs';
import { buildZip } from './lib/zip.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DATA_DIR = process.env.LOCAL_PC_DATA || path.join(process.env.HOME || '/var/lib/mintcli', '.mintcli', 'plugin-data', 'local-pc');

const log = (...args) => console.error(new Date().toISOString(), '[local-pc]', ...args);
const sha = (v) => createHash('sha256').update(String(v)).digest();
const safeEqual = (a, b) => timingSafeEqual(sha(a || ''), sha(b || ''));

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

async function readBody(req, limit = 4 * 1024 * 1024) {
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > limit) {
      const err = new Error('Request body too large');
      err.statusCode = 413;
      throw err;
    }
    chunks.push(buf);
  }
  if (totalBytes === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    const err = new Error('Invalid JSON body');
    err.statusCode = 400;
    throw err;
  }
}

const readText = (...parts) => fs.readFileSync(path.join(HERE, ...parts), 'utf8');
const crlf = (lines) => `${lines.join('\r\n')}\r\n`;
const companionVersion = () => /AGENT_VERSION = '([^']+)'/.exec(readText('companion', 'pc-agent.mjs'))?.[1] || '';

function badRequest(message) {
  return Object.assign(new Error(message), { statusCode: 400 });
}

function walkFiles(dir, rel = '') {
  return fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((entry) => {
    const next = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return walkFiles(dir, next);
    return entry.name === 'default-config.json' ? [] : [{ rel: next, data: fs.readFileSync(path.join(dir, next)) }];
  });
}

function companionEntries(companionSecret, prefix) {
  const winBat = (title, args) => crlf(['@echo off', 'chcp 65001 >nul', 'cd /d "%~dp0"', `echo ${title}`, `node pc-agent.mjs${args}`, 'pause']);
  return [
    { name: `${prefix}/pc-agent.mjs`, data: readText('companion', 'pc-agent.mjs') },
    { name: `${prefix}/config.json`, data: JSON.stringify({ port: 18471, secret: companionSecret, allowWrite: false, allowExec: false }, null, 2) },
    { name: `${prefix}/start-windows-readonly.bat`, data: winBat('Starting mintcli Local PC Companion (read-only mode)...', '') },
    { name: `${prefix}/start-windows-full.bat`, data: winBat('Starting mintcli Local PC Companion (read + write + exec)...', ' --allow-write --allow-exec') },
    { name: `${prefix}/start-mac-linux.sh`, data: ['#!/usr/bin/env bash', 'set -euo pipefail', 'cd "$(dirname "$0")"', 'exec node pc-agent.mjs "$@"', ''].join('\n'), mode: 0o755 },
  ];
}

/** The extension only ever runs on, and talks to, the mintcli site it was downloaded from. */
function localPcExtensionEntries(companionSecret, origin, prefix) {
  let site;
  try { site = new URL(origin); } catch { throw badRequest('缺少 mintcli 网址，请从网页上的下载按钮下载'); }
  if (!/^https?:$/.test(site.protocol) || site.origin !== origin) throw badRequest('mintcli 网址无效');
  const match = `${site.protocol}//${site.hostname}/*`;
  const manifest = JSON.parse(readText('extension', 'manifest.json'));
  manifest.host_permissions = [...new Set(['http://127.0.0.1/*', match])];
  manifest.content_scripts[0].matches = [match];
  return [
    ...walkFiles(path.join(HERE, 'extension')).map(({ rel, data }) => ({
      name: `${prefix}/${rel}`,
      data: rel === 'manifest.json' ? JSON.stringify(manifest, null, 2) : data,
    })),
    { name: `${prefix}/default-config.json`, data: JSON.stringify({ companionSecret, companionUrl: 'http://127.0.0.1:18471', originHint: origin }, null, 2) },
  ];
}

/** Files of the separate 「我的 Chrome」 extension, so one download updates everything. Empty if that plugin is absent. */
function chromeBridgeEntries(myChromeDir, myChromeData, prefix) {
  const config = readJson(path.join(myChromeData, 'config.json'), {}) || {};
  const extDir = path.join(myChromeDir, 'extension');
  if (!config.token || !fs.existsSync(path.join(extDir, 'manifest.json'))) return [];
  const url = config.publicUrl || `ws://127.0.0.1:${config.bridgePort || 18470}/bridge`;
  const code = `mcb1:${Buffer.from(JSON.stringify({ u: url, t: config.token, i: config.issuedAt })).toString('base64url')}`;
  return [
    ...walkFiles(extDir).map(({ rel, data }) => ({ name: `${prefix}/${rel}`, data })),
    { name: `${prefix}/default-config.json`, data: JSON.stringify({ code }) },
  ];
}

function buildCompanionZip(companionSecret) {
  return buildZip(companionEntries(companionSecret, 'mintcli-local-pc-companion'));
}

function buildExtensionZip(companionSecret, origin) {
  return buildZip(localPcExtensionEntries(companionSecret, origin, 'mintcli-local-pc-extension'));
}

function buildKitZip(companionSecret, origin, { myChromeDir, myChromeData }) {
  const bat = (args) => crlf([
    '@echo off',
    'chcp 65001 >nul',
    'cd /d "%~dp0"',
    'if not exist companion\\pc-agent.mjs (',
    '  echo Please extract the whole zip first, then run this file from the extracted folder.',
    '  pause',
    '  exit /b 1',
    ')',
    'where node >nul 2>nul',
    'if errorlevel 1 (',
    '  echo Node.js 18 or newer is required: https://nodejs.org',
    '  pause',
    '  exit /b 1',
    ')',
    `node companion\\pc-agent.mjs ${args}`,
    'pause',
  ]);
  const root = 'mintcli-pc-kit';
  const chrome = chromeBridgeEntries(myChromeDir, myChromeData, `${root}/extensions/mintcli-chrome-bridge`);
  const readme = crlf([
    'mintcli 电脑端安装包（Windows）',
    '================================',
    '',
    '1. 先把整个压缩包解压出来（需要已安装 Node.js 18 或更新版本）。',
    '2. 双击其中一个：',
    '     install-full.bat      允许读取、写入文件和执行命令',
    '     install-readonly.bat  只允许读取文件',
    '   它会装到「用户文件夹\\mintcli-pc」，在后台运行，并在登录 Windows 时自动启动。',
    '   要换权限，再运行另一个即可。',
    '3. 打开 chrome://extensions，移除旧的 mintcli Chrome Bridge 和 mintcli Local PC Bridge，',
    '   打开「开发者模式」，点「加载已解压的扩展程序」，依次选择：',
    ...(chrome.length ? ['     用户文件夹\\mintcli-pc\\extensions\\mintcli-chrome-bridge'] : []),
    '     用户文件夹\\mintcli-pc\\extensions\\mintcli-local-pc',
    '4. 打开（或刷新）一次 mintcli 网页。',
    '',
    '取消开机自启并停止：双击 uninstall.bat。',
    'macOS / Linux：运行 companion/start-mac-linux.sh（没有自动开机启动），扩展在 extensions 文件夹里。',
    '',
    '压缩包里有你的配对密钥，不要发给别人。伴侣只监听 127.0.0.1，不对外开放。',
  ]);
  return buildZip([
    { name: `${root}/README.txt`, data: `\ufeff${readme}` },
    { name: `${root}/install-full.bat`, data: bat('--install --allow-write --allow-exec') },
    { name: `${root}/install-readonly.bat`, data: bat('--install') },
    { name: `${root}/uninstall.bat`, data: bat('--uninstall') },
    ...companionEntries(companionSecret, `${root}/companion`),
    ...localPcExtensionEntries(companionSecret, origin, `${root}/extensions/mintcli-local-pc`),
    ...chrome,
  ]);
}

export function createPluginServer({
  dataDir = DEFAULT_DATA_DIR,
  myChromeDir = path.join(HERE, '..', 'my-chrome'),
  myChromeData = path.join(dataDir, '..', 'my-chrome'),
  routerOptions = {},
} = {}) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const configPath = path.join(dataDir, 'config.json');
  const config = {
    companionSecret: '',
    issuedAt: 0,
    ...(readJson(configPath, {}) || {}),
  };

  function rotateCompanionSecret() {
    config.companionSecret = randomBytes(24).toString('base64url');
    config.issuedAt = Date.now();
    writeJsonAtomic(configPath, config);
    return config.companionSecret;
  }

  if (!config.companionSecret) {
    rotateCompanionSecret();
  }

  const controlSecret = randomBytes(32).toString('base64url');
  const pinPath = path.join(dataDir, 'pinned-device.json');
  const router = createDeviceRouter({
    log,
    savedPin: readJson(pinPath, null),
    savePin: (pin) => { if (pin) writeJsonAtomic(pinPath, pin); else fs.rmSync(pinPath, { force: true }); },
    ...routerOptions,
  });

  const server = http.createServer(async (req, res) => {
    const send = (obj, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(obj));
    };

    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const route = `${req.method} ${url.pathname}`;

      if (route === 'POST /call') {
        if (!safeEqual(req.headers['x-localpc-secret'] || '', controlSecret)) {
          return send({ ok: false, code: 'unauthorized', error: 'bad control secret' }, 401);
        }
        const payload = await readBody(req);
        try {
          const result = await router.runTool(String(payload.tool || ''), payload.args || {});
          return send({ ok: true, result });
        } catch (err) {
          return send({
            ok: false,
            code: err instanceof LocalPcError ? err.code : 'error',
            error: err.message || String(err),
          });
        }
      }

      if (route === 'GET /status') {
        return send({
          ok: true,
          companionSecret: config.companionSecret,
          issuedAt: config.issuedAt,
          companionVersion: companionVersion(),
          ...router.getStatus(),
        });
      }

      if (route === 'POST /select-device') {
        const payload = await readBody(req);
        try {
          const st = router.selectDevice(String(payload.deviceId || 'auto'));
          return send({ ok: true, ...st });
        } catch (err) {
          return send({ ok: false, error: err.message || String(err) });
        }
      }

      if (route === 'POST /disconnect') {
        const payload = await readBody(req);
        router.kickDevice(payload.deviceId ? String(payload.deviceId) : null);
        return send({ ok: true, ...router.getStatus() });
      }

      if (route === 'POST /rotate-secret') {
        const nextSecret = rotateCompanionSecret();
        router.kickCompanions('配对密钥已重置，请重新下载伴侣或在扩展更新密钥');
        return send({ ok: true, companionSecret: nextSecret, issuedAt: config.issuedAt });
      }

      if (route === 'POST /test') {
        const payload = await readBody(req);
        try {
          const result = await router.runTool('pc_list', {
            path: typeof payload.path === 'string' && payload.path ? payload.path : '.',
            deviceId: typeof payload.deviceId === 'string' ? payload.deviceId : undefined,
          });
          return send({ ok: true, result });
        } catch (err) {
          return send({ ok: false, code: err.code || 'error', error: err.message || String(err) });
        }
      }

      if (route === 'GET /kit-zip') {
        const buf = buildKitZip(config.companionSecret, url.searchParams.get('origin') || '', { myChromeDir, myChromeData });
        return send({ ok: true, filename: `mintcli-pc-kit-${companionVersion()}.zip`, base64: buf.toString('base64') });
      }

      if (route === 'GET /companion-zip') {
        const buf = buildCompanionZip(config.companionSecret);
        return send({
          ok: true,
          filename: 'mintcli-local-pc-companion.zip',
          base64: buf.toString('base64'),
        });
      }

      if (route === 'GET /extension-zip') {
        const originHint = url.searchParams.get('origin') || '';
        const buf = buildExtensionZip(config.companionSecret, originHint);
        return send({
          ok: true,
          filename: 'mintcli-local-pc-extension.zip',
          base64: buf.toString('base64'),
        });
      }

      return send({ ok: false, error: 'not found' }, 404);
    } catch (err) {
      const status = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
      return send({ ok: false, error: String(err?.message || err).slice(0, 300) }, status);
    }
  });

  attachPureWebSocketServer(server, {
    path: '/ws',
    onConnection: (ws, req) => {
      const clientIp = String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
      const userAgent = String(req.headers['user-agent'] || '');
      router.attachSocket(ws, { clientIp, userAgent });
    },
  });

  server.on('close', () => router.destroy());
  return { server, router, controlSecret };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const dataDir = process.env.LOCAL_PC_DATA || DEFAULT_DATA_DIR;
  const controlPath = path.join(dataDir, 'control.json');
  const { server, controlSecret: secret } = createPluginServer({ dataDir });

  const cleanup = () => {
    try {
      const current = readJson(controlPath, {});
      if (current && current.pid === process.pid) {
        fs.unlinkSync(controlPath);
      }
    } catch {
      // ignore
    }
    try {
      server.closeWebSockets?.();
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 500).unref();
    } catch {
      process.exit(0);
    }
  };

  process.on('SIGTERM', cleanup);
  process.on('SIGINT', cleanup);
  process.on('uncaughtException', (err) => log('uncaughtException:', err?.stack || err));
  process.on('unhandledRejection', (err) => log('unhandledRejection:', err?.stack || err));

  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    writeJsonAtomic(controlPath, {
      port,
      secret,
      pid: process.pid,
      startedAt: Date.now(),
    });
    console.log(JSON.stringify({ ready: true, port }));
  });
}
