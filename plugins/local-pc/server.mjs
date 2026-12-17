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

function buildCompanionZip(companionSecret) {
  const agentSource = fs.readFileSync(path.join(HERE, 'companion', 'pc-agent.mjs'), 'utf8');
  const agentConfig = JSON.stringify({
    port: 18471,
    secret: companionSecret,
    allowWrite: false,
    allowExec: false,
  }, null, 2);

  const winBat = [
    '@echo off',
    'chcp 65001 >nul',
    'cd /d "%~dp0"',
    'echo Starting mintcli Local PC Companion (read-only mode)...',
    'node pc-agent.mjs',
    'pause',
    '',
  ].join('\r\n');

  const winBatFull = [
    '@echo off',
    'chcp 65001 >nul',
    'cd /d "%~dp0"',
    'echo Starting mintcli Local PC Companion (read + write + exec)...',
    'node pc-agent.mjs --allow-write --allow-exec',
    'pause',
    '',
  ].join('\r\n');

  const unixSh = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'cd "$(dirname "$0")"',
    'exec node pc-agent.mjs "$@"',
    '',
  ].join('\n');

  const readme = [
    'mintcli 本机全能伴侣 (Local PC Companion)',
    '==========================================',
    '',
    '1. 依赖要求: 本机已安装 Node.js 18+ (无需 npm install)。',
    '2. 启动方式:',
    '   - Windows 只读启动: 双击 start-windows-readonly.bat',
    '   - Windows 读写+命令启动: 双击 start-windows-full.bat',
    '   - macOS / Linux 启动: bash start-mac-linux.sh (或加 --allow-write --allow-exec)',
    '   - 指定授权目录: node pc-agent.mjs --root "D:\\Projects" --allow-write',
    '3. 连接方式: 启动后在电脑浏览器打开 mintcli 网页中的「我的电脑 · Local PC」标签页即可自动配对。',
    '4. 本程序仅监听 127.0.0.1:18471，不对外网开放；浏览器标签页关闭即自动断开。',
    '',
  ].join('\n');

  return buildZip([
    { name: 'mintcli-local-pc-companion/pc-agent.mjs', data: agentSource },
    { name: 'mintcli-local-pc-companion/config.json', data: agentConfig },
    { name: 'mintcli-local-pc-companion/start-windows-readonly.bat', data: winBat },
    { name: 'mintcli-local-pc-companion/start-windows-full.bat', data: winBatFull },
    { name: 'mintcli-local-pc-companion/start-mac-linux.sh', data: unixSh, mode: 0o755 },
    { name: 'mintcli-local-pc-companion/README.txt', data: readme },
  ]);
}

function buildExtensionZip(companionSecret, originHint = '') {
  const extDir = path.join(HERE, 'extension');
  const entries = [];
  const walk = (rel) => {
    const fullDir = path.join(extDir, rel);
    for (const entry of fs.readdirSync(fullDir, { withFileTypes: true })) {
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(nextRel);
      } else if (entry.name !== 'default-config.json') {
        entries.push({
          name: `mintcli-local-pc-extension/${nextRel}`,
          data: fs.readFileSync(path.join(extDir, nextRel)),
        });
      }
    }
  };
  walk('');
  entries.push({
    name: 'mintcli-local-pc-extension/default-config.json',
    data: JSON.stringify({
      companionSecret,
      companionUrl: 'http://127.0.0.1:18471',
      originHint: String(originHint || '').slice(0, 300),
    }, null, 2),
  });
  return buildZip(entries);
}

export function createPluginServer({ dataDir = DEFAULT_DATA_DIR } = {}) {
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
  const router = createDeviceRouter({ log });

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
