#!/usr/bin/env node
// mintcli Local PC Companion Agent — runs on the user's computer (127.0.0.1 only).
// Zero external dependencies; bridges local files (and optionally shell exec) to the
// open mintcli browser tab over loopback HTTP + pairing token.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { exec } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PORT = 18471;
const MAX_READ_BYTES = 512 * 1024;
const MAX_EXEC_OUTPUT = 128 * 1024;
const SKIP_DIRS = new Set([
  'node_modules', '.git', '.venv', '__pycache__', '.next', 'dist', 'build', 'target',
  'appdata', '.cache', '.npm', '.gradle', '.nuget', 'library',
]);
const SENSITIVE_BASENAMES = new Set([
  '.ssh', '.gnupg', '.aws', '.kube', '.docker', '.netrc', '.git-credentials', '.npmrc', '.pypirc',
]);

function sha(v) {
  return createHash('sha256').update(String(v)).digest();
}

function safeEqual(a, b) {
  return timingSafeEqual(sha(a || ''), sha(b || ''));
}

function parseCliArgs(argv) {
  const opts = {
    roots: [],
    allowedOrigins: [],
    port: null,
    secret: null,
    allowWrite: null,
    allowExec: null,
    includeSensitive: false,
    label: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root' && argv[i + 1]) {
      opts.roots.push(argv[++i]);
    } else if (arg === '--origin' && argv[i + 1]) {
      opts.allowedOrigins.push(argv[++i]);
    } else if (arg === '--port' && argv[i + 1]) {
      opts.port = Number(argv[++i]);
    } else if (arg === '--secret' && argv[i + 1]) {
      opts.secret = argv[++i];
    } else if (arg === '--label' && argv[i + 1]) {
      opts.label = argv[++i];
    } else if (arg === '--allow-write') {
      opts.allowWrite = true;
    } else if (arg === '--readonly') {
      opts.allowWrite = false;
      opts.allowExec = false;
    } else if (arg === '--allow-exec') {
      opts.allowExec = true;
    } else if (arg === '--include-sensitive') {
      opts.includeSensitive = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log(`mintcli Local PC Companion Agent
Usage:
  node pc-agent.mjs [options]

Options:
  --root <dir>          Allowed root directory (repeatable; default: user home)
  --port <num>          Loopback port on 127.0.0.1 (default: 18471)
  --secret <token>      Pairing secret (default: from config.json or generated)
  --label <name>        Display label for this PC (default: hostname)
  --allow-write         Allow pc_write to create/update files inside allowed roots
  --allow-exec          Allow pc_exec to run shell commands inside allowed roots
  --readonly            Force read-only mode (disables write & exec)
  --include-sensitive   Do not auto-skip ~/.ssh, ~/.gnupg, ~/.aws
`);
      process.exit(0);
    }
  }
  return opts;
}

function loadConfigFile() {
  const cfgPath = path.join(HERE, 'config.json');
  try {
    if (fs.existsSync(cfgPath)) {
      return JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    }
  } catch {
    // ignore malformed config
  }
  return {};
}

export function createPcAgentRuntime(overrides = {}) {
  const fileCfg = loadConfigFile();
  const port = Number(overrides.port ?? fileCfg.port ?? DEFAULT_PORT);
  const secret = String(overrides.secret ?? fileCfg.secret ?? randomBytes(24).toString('base64url'));
  const label = String(overrides.label ?? fileCfg.label ?? os.hostname()).slice(0, 80);
  const allowWrite = Boolean(overrides.allowWrite ?? fileCfg.allowWrite ?? false);
  const allowExec = Boolean(overrides.allowExec ?? fileCfg.allowExec ?? false);
  const includeSensitive = Boolean(overrides.includeSensitive ?? fileCfg.includeSensitive ?? false);
  const rawAllowedOrigins = Array.isArray(overrides.allowedOrigins) && overrides.allowedOrigins.length > 0
    ? overrides.allowedOrigins
    : Array.isArray(fileCfg.allowedOrigins)
      ? fileCfg.allowedOrigins
      : [];
  const allowedOrigins = new Set(
    rawAllowedOrigins
      .map((o) => (typeof o === 'string' ? o.trim().replace(/\/+$/, '') : ''))
      .filter(Boolean),
  );

  const rawRoots = Array.isArray(overrides.roots) && overrides.roots.length > 0
    ? overrides.roots
    : Array.isArray(fileCfg.roots) && fileCfg.roots.length > 0
      ? fileCfg.roots
      : [os.homedir()];

  const roots = rawRoots
    .map((r) => {
      try {
        return fs.realpathSync(path.resolve(r));
      } catch {
        return null;
      }
    })
    .filter(Boolean);

  if (roots.length === 0) {
    roots.push(fs.realpathSync(os.homedir()));
  }

  function isInsideRoot(realTarget, realRoot) {
    const rel = path.relative(realRoot, realTarget);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  }

  function isSensitiveName(name) {
    return !includeSensitive && SENSITIVE_BASENAMES.has(String(name || '').toLowerCase());
  }

  function isSkippedDir(name) {
    return SKIP_DIRS.has(String(name || '').toLowerCase());
  }

  function hasSensitiveSegment(realTarget, matchedRoot) {
    if (includeSensitive) return false;
    const rel = path.relative(matchedRoot, realTarget);
    const parts = rel.split(path.sep).filter(Boolean);
    return parts.some((p) => SENSITIVE_BASENAMES.has(p.toLowerCase()));
  }

  function resolveAllowedPath(inputPath, { allowNonExistentLeaf = false } = {}) {
    const raw = typeof inputPath === 'string' && inputPath.trim() ? inputPath.trim() : '.';
    let candidate;
    if (raw === '.' || raw === '~') {
      candidate = raw === '~' ? os.homedir() : roots[0];
    } else if (raw.startsWith('~/') || raw.startsWith('~\\')) {
      candidate = path.join(os.homedir(), raw.slice(2));
    } else if (path.isAbsolute(raw)) {
      candidate = raw;
    } else {
      candidate = path.join(roots[0], raw);
    }

    let realPath;
    if (allowNonExistentLeaf && !fs.existsSync(candidate)) {
      // Guard against writing through a broken symlink that points outside allowed roots.
      let leafLstat = null;
      try {
        leafLstat = fs.lstatSync(candidate);
      } catch {
        leafLstat = null;
      }
      if (leafLstat?.isSymbolicLink()) {
        const err = new Error(`安全策略拒绝通过悬空符号链接写入: ${raw}`);
        err.code = 'symlink_blocked';
        throw err;
      }

      const parent = path.dirname(candidate);
      if (!fs.existsSync(parent)) {
        // Walk up to deepest existing ancestor while rejecting broken symlinks along the path
        let cur = parent;
        const tail = [path.basename(candidate)];
        while (!fs.existsSync(cur)) {
          let curLstat = null;
          try { curLstat = fs.lstatSync(cur); } catch {}
          if (curLstat?.isSymbolicLink()) {
            const err = new Error(`安全策略拒绝通过悬空符号链接写入: ${raw}`);
            err.code = 'symlink_blocked';
            throw err;
          }
          const next = path.dirname(cur);
          if (next === cur) break;
          tail.unshift(path.basename(cur));
          cur = next;
        }
        const realBase = fs.realpathSync(cur);
        realPath = path.join(realBase, ...tail);
      } else {
        realPath = path.join(fs.realpathSync(parent), path.basename(candidate));
      }
    } else {
      realPath = fs.realpathSync(candidate);
    }

    const matchedRoot = roots.find((r) => isInsideRoot(realPath, r));
    if (!matchedRoot) {
      const err = new Error(`路径超出授权目录范围: ${raw}`);
      err.code = 'path_outside_roots';
      throw err;
    }
    if (hasSensitiveSegment(realPath, matchedRoot)) {
      const err = new Error(`安全策略阻止访问敏感目录: ${raw}`);
      err.code = 'sensitive_path_blocked';
      throw err;
    }
    return { realPath, matchedRoot };
  }

  function listDir(args = {}) {
    const target = !args.path || args.path === '.' ? roots[0] : args.path;
    const { realPath } = resolveAllowedPath(target);
    const stat = fs.statSync(realPath);
    if (!stat.isDirectory()) {
      throw new Error(`不是目录: ${realPath}`);
    }
    const recursive = args.recursive === true;
    const maxDepth = Math.min(5, Math.max(1, Number(args.maxDepth) || 2));
    const maxEntries = Math.min(500, Math.max(1, Number(args.maxEntries) || 200));
    const entries = [];

    function walk(dir, depth, prefix) {
      if (entries.length >= maxEntries) return;
      let dirItems;
      try {
        dirItems = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      dirItems.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
      for (const item of dirItems) {
        if (entries.length >= maxEntries) break;
        if (isSensitiveName(item.name)) continue;
        const full = path.join(dir, item.name);
        const rel = prefix ? `${prefix}/${item.name}` : item.name;
        let size = null;
        let mtimeMs = null;
        try {
          const st = fs.lstatSync(full);
          size = st.isFile() ? st.size : null;
          mtimeMs = Math.round(st.mtimeMs);
        } catch {
          // ignore
        }
        entries.push({
          name: item.name,
          path: rel,
          fullPath: full,
          type: item.isDirectory() ? 'dir' : item.isSymbolicLink() ? 'symlink' : 'file',
          size,
          mtimeMs,
        });
        if (recursive && item.isDirectory() && depth < maxDepth && !isSkippedDir(item.name)) {
          walk(full, depth + 1, rel);
        }
      }
    }

    walk(realPath, 1, '');
    return {
      root: realPath,
      roots,
      truncated: entries.length >= maxEntries,
      entries,
    };
  }

  function statPath(args = {}) {
    const { realPath } = resolveAllowedPath(args.path || '.');
    const st = fs.statSync(realPath);
    return {
      path: realPath,
      type: st.isDirectory() ? 'dir' : 'file',
      size: st.size,
      mtime: st.mtime.toISOString(),
    };
  }

  function readFileSlice(args = {}) {
    if (!args.path) throw new Error('path is required');
    const { realPath } = resolveAllowedPath(args.path);
    const st = fs.statSync(realPath);
    if (!st.isFile()) throw new Error(`不是普通文件: ${realPath}`);

    const maxBytes = Math.min(MAX_READ_BYTES, Math.max(1024, Number(args.maxBytes) || MAX_READ_BYTES));
    const fd = fs.openSync(realPath, 'r');
    let buf;
    try {
      const readLen = Math.min(st.size, maxBytes);
      buf = Buffer.allocUnsafe(readLen);
      const bytesRead = readLen > 0 ? fs.readSync(fd, buf, 0, readLen, 0) : 0;
      buf = buf.subarray(0, bytesRead);
    } finally {
      fs.closeSync(fd);
    }

    if (buf.includes(0)) {
      return {
        path: realPath,
        binary: true,
        size: st.size,
        content: `[二进制文件，大小 ${st.size} 字节]`,
      };
    }

    const text = buf.toString('utf8');
    const lines = text.split(/\r?\n/);
    const totalLines = lines.length;
    const startLine = Math.max(1, Number(args.startLine) || 1);
    const rawEnd = args.endLine != null ? Number(args.endLine) : totalLines;
    const endLine = Math.min(totalLines, Number.isFinite(rawEnd) && rawEnd > 0 ? rawEnd : totalLines);
    const sliced = startLine <= endLine ? lines.slice(startLine - 1, endLine).join('\n') : '';

    return {
      path: realPath,
      binary: false,
      size: st.size,
      totalLines,
      startLine,
      endLine,
      truncatedByBytes: st.size > maxBytes,
      content: sliced,
    };
  }

  async function searchFiles(args = {}) {
    const { realPath } = resolveAllowedPath(args.path || '.');
    const rootStat = fs.statSync(realPath);
    if (!rootStat.isDirectory()) {
      throw new Error(`不是目录: ${realPath}`);
    }
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    const glob = typeof args.glob === 'string' ? args.glob.trim() : '';
    const contentSearch = args.contentSearch !== false && Boolean(query);
    const maxResults = Math.min(100, Math.max(1, Number(args.maxResults) || 40));
    const queryLower = query.toLowerCase();
    const globRegex = glob
      ? new RegExp(`^${glob.replace(/\*+/g, '*').replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i')
      : null;

    const matches = [];
    let scannedFiles = 0;
    const MAX_SCAN_FILES = 3000;

    async function walk(dir) {
      if (matches.length >= maxResults || scannedFiles >= MAX_SCAN_FILES) return;
      let items;
      try {
        items = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const item of items) {
        if (matches.length >= maxResults || scannedFiles >= MAX_SCAN_FILES) break;
        if (isSensitiveName(item.name)) continue;
        const full = path.join(dir, item.name);
        if (item.isDirectory()) {
          if (!isSkippedDir(item.name)) await walk(full);
          continue;
        }
        if (!item.isFile()) continue;
        scannedFiles += 1;
        if (scannedFiles % 50 === 0) {
          await new Promise((r) => setImmediate(r));
        }

        const rel = path.relative(realPath, full).split(path.sep).join('/');
        if (globRegex && !globRegex.test(item.name) && !globRegex.test(rel)) continue;

        if (!contentSearch) {
          if (!queryLower || rel.toLowerCase().includes(queryLower)) {
            matches.push({ path: rel, fullPath: full, matchType: 'filename' });
          }
          continue;
        }

        if (queryLower && rel.toLowerCase().includes(queryLower)) {
          matches.push({ path: rel, fullPath: full, matchType: 'filename' });
          if (matches.length >= maxResults) break;
        }

        try {
          const st = fs.statSync(full);
          if (st.size > 256 * 1024 || st.size === 0) continue;
          const raw = fs.readFileSync(full);
          if (raw.includes(0)) continue;
          const lines = raw.toString('utf8').split(/\r?\n/);
          for (let idx = 0; idx < lines.length; idx += 1) {
            if (lines[idx].toLowerCase().includes(queryLower)) {
              matches.push({
                path: rel,
                fullPath: full,
                matchType: 'content',
                line: idx + 1,
                preview: lines[idx].trim().slice(0, 200),
              });
              break;
            }
          }
        } catch {
          // ignore unreadable files
        }
      }
    }

    await walk(realPath);
    return {
      root: realPath,
      scannedFiles,
      truncated: matches.length >= maxResults || scannedFiles >= MAX_SCAN_FILES,
      matches,
    };
  }

  function writeFileData(args = {}) {
    if (!allowWrite) {
      const err = new Error('当前本机伴侣处于只读模式（未启用 --allow-write）。');
      err.code = 'permission_denied';
      throw err;
    }
    if (!args.path) throw new Error('path is required');
    if (typeof args.content !== 'string') throw new Error('content must be a string');
    const { realPath } = resolveAllowedPath(args.path, { allowNonExistentLeaf: true });
    if (args.overwrite === false && fs.existsSync(realPath)) {
      throw new Error(`文件已存在且 overwrite=false: ${realPath}`);
    }
    fs.mkdirSync(path.dirname(realPath), { recursive: true });
    fs.writeFileSync(realPath, args.content, 'utf8');
    return {
      path: realPath,
      bytesWritten: Buffer.byteLength(args.content, 'utf8'),
      ok: true,
    };
  }

  function execCommand(args = {}) {
    if (!allowExec) {
      const err = new Error('当前本机伴侣未开启命令执行权限（未启用 --allow-exec）。');
      err.code = 'permission_denied';
      throw err;
    }
    const command = typeof args.command === 'string' ? args.command.trim() : '';
    if (!command) throw new Error('command is required');
    const { realPath: cwd } = resolveAllowedPath(args.cwd || '.');
    if (!fs.statSync(cwd).isDirectory()) {
      throw new Error(`工作目录不是文件夹: ${cwd}`);
    }
    const timeoutMs = Math.min(120_000, Math.max(1000, (Number(args.timeoutSec) || 30) * 1000));

    const actualCommand = process.platform === 'win32'
      ? `chcp 65001>nul & ${command}`
      : command;

    return new Promise((resolve) => {
      exec(
        actualCommand,
        { cwd, timeout: timeoutMs, maxBuffer: MAX_EXEC_OUTPUT * 2, windowsHide: true },
        (error, stdout, stderr) => {
          const out = String(stdout || '').slice(0, MAX_EXEC_OUTPUT);
          const errText = String(stderr || '').slice(0, MAX_EXEC_OUTPUT);
          resolve({
            cwd,
            exitCode: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
            killed: Boolean(error?.killed),
            stdout: out,
            stderr: errText,
          });
        },
      );
    });
  }

  async function handleRpc(method, params) {
    switch (method) {
      case 'pc_list': return listDir(params);
      case 'pc_stat': return statPath(params);
      case 'pc_read': return readFileSlice(params);
      case 'pc_search': return searchFiles(params);
      case 'pc_write': return writeFileData(params);
      case 'pc_exec': return execCommand(params);
      default: {
        const err = new Error(`不支持的操作: ${method}`);
        err.code = 'unknown_method';
        throw err;
      }
    }
  }

  function info() {
    return {
      ok: true,
      label,
      platform: os.platform(),
      arch: os.arch(),
      hostname: os.hostname(),
      roots,
      permissions: { read: true, write: allowWrite, exec: allowExec },
    };
  }

  return {
    port,
    secret,
    info,
    handleRpc,
    createHttpServer() {
      return http.createServer(async (req, res) => {
        const origin = typeof req.headers.origin === 'string' ? req.headers.origin.replace(/\/+$/, '') : '';
        const headers = {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'access-control-allow-methods': 'GET, POST, OPTIONS',
          'access-control-allow-headers': 'content-type, x-pc-agent-token',
          'access-control-allow-private-network': 'true',
        };
        const originAllowed = origin && (
          allowedOrigins.size > 0
            ? (allowedOrigins.has(origin) || /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin))
            : (origin.startsWith('https://') || /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin))
        );
        if (originAllowed) {
          headers['access-control-allow-origin'] = origin;
          headers['vary'] = 'Origin';
        }
        const send = (obj, status = 200) => {
          if (res.writableEnded || res.destroyed) return;
          res.writeHead(status, headers);
          res.end(JSON.stringify(obj));
        };

        try {
          if (req.method === 'OPTIONS') {
            res.writeHead(204, headers);
            res.end();
            return;
          }

          if (!safeEqual(req.headers['x-pc-agent-token'] || '', secret)) {
            send({ ok: false, code: 'unauthorized', error: 'invalid pairing token' }, 401);
            return;
          }

          let pathname = '/';
          try {
            pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
          } catch {
            send({ ok: false, error: 'bad request url' }, 400);
            return;
          }

          if (req.method === 'GET' && pathname === '/health') {
            send(info());
            return;
          }
          if (req.method === 'POST' && pathname === '/rpc') {
            const chunks = [];
            let totalBytes = 0;
            for await (const chunk of req) {
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
              totalBytes += buf.length;
              if (totalBytes > 4 * 1024 * 1024) {
                send({ ok: false, error: 'request too large' }, 413);
                return;
              }
              chunks.push(buf);
            }
            let payload = {};
            if (totalBytes > 0) {
              try {
                payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              } catch {
                send({ ok: false, code: 'invalid_json', error: 'invalid JSON body' }, 400);
                return;
              }
            }
            try {
              const result = await handleRpc(String(payload.method || ''), payload.params || {});
              send({ ok: true, result });
            } catch (err) {
              send({ ok: false, code: err.code || 'error', error: err.message || String(err) }, 200);
            }
            return;
          }
          send({ ok: false, error: 'not found' }, 404);
        } catch (err) {
          send({ ok: false, error: String(err?.message || err).slice(0, 300) }, 500);
        }
      });
    },
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const cli = parseCliArgs(process.argv.slice(2));
  const agent = createPcAgentRuntime(cli);
  const server = agent.createHttpServer();
  server.on('error', (err) => {
    if (err?.code === 'EADDRINUSE') {
      console.error(`端口 127.0.0.1:${agent.port} 已被占用，本机伴侣可能已在运行。`);
    } else {
      console.error('伴侣服务启动失败:', err?.message || err);
    }
    process.exit(1);
  });
  server.listen(agent.port, '127.0.0.1', () => {
    const meta = agent.info();
    console.log('======================================================');
    console.log('  mintcli Local PC Companion Agent 已启动');
    console.log(`  监听地址: http://127.0.0.1:${agent.port}`);
    console.log(`  电脑名称: ${meta.label} (${meta.platform})`);
    console.log(`  授权目录: ${meta.roots.join(', ')}`);
    console.log(`  权限状态: read=true, write=${meta.permissions.write}, exec=${meta.permissions.exec}`);
    console.log(`  配对密钥: ${agent.secret}`);
    console.log('======================================================');
  });
}
