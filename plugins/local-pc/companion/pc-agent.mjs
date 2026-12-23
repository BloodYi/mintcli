#!/usr/bin/env node
// mintcli Local PC Companion Agent — runs on the user's computer (127.0.0.1 only).
// Zero external dependencies; bridges local files (and optionally shell exec) to the
// open mintcli browser tab over loopback HTTP + pairing token.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const AGENT_VERSION = '1.1.0';
const FEATURES = ['readRange', 'writeEncoding', 'transfer'];
const execFileAsync = promisify(execFile);
const DEFAULT_PORT = 18471;
const EXEC_KEEP_BYTES = 64 * 1024; // kept from each end of stdout / stderr
const INSTALL_DIR_NAME = 'mintcli-pc';
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const RUN_VALUE = 'MintcliLocalPC';
const SKIP_DIRS = new Set([
  'node_modules', '.git', '.venv', '__pycache__', '.next', 'dist', 'build', 'target',
  'appdata', '.cache', '.npm', '.gradle', '.nuget', 'library',
]);
const SENSITIVE_BASENAMES = new Set([
  '.ssh', '.gnupg', '.aws', '.kube', '.docker', '.netrc', '.git-credentials', '.npmrc', '.pypirc',
]);

// <shared-text> — identical in companion/pc-agent.mjs and index.js (both must stay single files; a test compares them)
const MAX_READ_BYTES = 512 * 1024;
const MAX_CHUNK_BYTES = 2 * 1024 * 1024;
const COUNT_LINES_LIMIT = 256 * 1024 * 1024; // above this, stop reading once the requested lines are found
const TAIL_WINDOW = 8 * 1024 * 1024;
const SEARCH_BUDGET_MS = 40_000;
const SEARCH_MAX_FILES = 300_000;
const SEARCH_MAX_FILE_BYTES = 2 * 1024 * 1024;
const fail = (code, message) => Object.assign(new Error(message), { code });

/** Encoding of a text buffer (utf-8 / utf-16le / utf-16be / gb18030), or null when it is binary. */
function detectEncoding(buf) {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return 'utf-8';
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return 'utf-16le';
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return 'utf-16be';
  const head = buf.subarray(0, 64 * 1024);
  if (head.includes(0)) {
    const zeros = [0, 0];
    for (let i = 0; i < head.length; i += 1) if (head[i] === 0) zeros[i & 1] += 1;
    const half = Math.max(1, head.length / 2);
    if (zeros[1] / half > 0.3 && zeros[0] / half < 0.05) return 'utf-16le';
    if (zeros[0] / half > 0.3 && zeros[1] / half < 0.05) return 'utf-16be';
    return null;
  }
  // stream:true keeps a character cut off at the end of the buffer from counting as damage.
  const text = new TextDecoder('utf-8').decode(buf, { stream: true });
  let bad = 0;
  let wide = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (c > 0x7f) { wide += 1; if (c === 0xfffd) bad += 1; }
  }
  return bad === 0 || bad * 10 < wide ? 'utf-8' : 'gb18030';
}

function normalizeEncoding(name) {
  const key = String(name || '').trim().toLowerCase().replace(/_/g, '-');
  if (!key || key === 'auto') return null;
  if (key === 'utf8' || key === 'utf-8') return 'utf-8';
  if (['gbk', 'gb2312', 'gb18030', 'cp936', 'ansi'].includes(key)) return 'gb18030';
  if (key === 'utf16' || key === 'utf-16' || key === 'utf16le' || key === 'utf-16le') return 'utf-16le';
  if (key === 'utf16be' || key === 'utf-16be') return 'utf-16be';
  throw fail('bad_encoding', `不支持的编码: ${name}（可用 utf-8 / gbk / utf-16le / utf-16be）`);
}

let gbkTable = null;
function encodeGbk(text) {
  if (!gbkTable) {
    gbkTable = new Map();
    const dec = new TextDecoder('gbk');
    for (let hi = 0x81; hi <= 0xfe; hi += 1) {
      for (let lo = 0x40; lo <= 0xfe; lo += 1) {
        if (lo === 0x7f) continue;
        const ch = dec.decode(Uint8Array.of(hi, lo));
        if (ch.length === 1 && ch !== '\ufffd' && !gbkTable.has(ch)) gbkTable.set(ch, (hi << 8) | lo);
      }
    }
  }
  const out = [];
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (code < 0x80) { out.push(code); continue; }
    const pair = gbkTable.get(ch);
    if (pair === undefined) throw fail('unencodable', `字符 ${JSON.stringify(ch)} 无法用 GBK 表示，请改用 utf-8`);
    out.push(pair >> 8, pair & 0xff);
  }
  return Uint8Array.from(out);
}

function encodeUtf16(text, littleEndian) {
  const body = `\ufeff${text.replace(/^\ufeff/, '')}`;
  const view = new DataView(new ArrayBuffer(body.length * 2));
  for (let i = 0; i < body.length; i += 1) view.setUint16(i * 2, body.charCodeAt(i), littleEndian);
  return new Uint8Array(view.buffer);
}

function encodeText(text, encoding) {
  if (encoding === 'gb18030') return encodeGbk(text);
  if (encoding.startsWith('utf-16')) return encodeUtf16(text, encoding === 'utf-16le');
  return new TextEncoder().encode(text);
}

async function sniffEncoding(readAt, size) {
  const head = await readAt(0, Math.min(size, 4 * 1024 * 1024));
  const first = detectEncoding(head);
  // Plain-ASCII start: a GBK log may only show its Chinese further down, so look at the end as well.
  if (first !== 'utf-8' || size <= head.length || head.some((b) => b > 0x7f)) return first;
  const length = Math.min(size - head.length, 1024 * 1024);
  const tail = await readAt(size - length, length);
  const nl = tail.indexOf(0x0a);
  return detectEncoding(nl >= 0 ? tail.subarray(nl) : tail) || first;
}

/** Reads any line range of a file of any size; only the returned text is limited to maxBytes. */
async function readTextRange(readAt, size, args) {
  const maxBytes = Math.min(MAX_READ_BYTES, Math.max(1024, Number(args.maxBytes) || MAX_READ_BYTES));
  const tailLines = Math.min(20_000, Math.max(0, Math.floor(Number(args.tailLines) || 0)));
  const startLine = Math.max(1, Math.floor(Number(args.startLine) || 1));
  const wantedEnd = Number(args.endLine) > 0 ? Math.floor(Number(args.endLine)) : Infinity;
  const encoding = normalizeEncoding(args.encoding) || await sniffEncoding(readAt, size);
  if (!encoding) return { binary: true, size, content: `[二进制文件，大小 ${size} 字节；用 pc_pull 取回服务器再查看]` };

  let position = tailLines ? Math.max(0, size - TAIL_WINDOW) : 0;
  if (encoding.startsWith('utf-16')) position -= position % 2;
  const partialFile = position > 0; // started mid-file: the first line is incomplete
  let dropFirst = partialFile;
  const decoder = new TextDecoder(encoding);
  const utf8 = new TextEncoder();
  const lines = [];
  let bytes = 0;
  let lineNo = 0;
  let full = false;
  let cutLine = false;
  let current = '';
  let stoppedEarly = false;

  const finishLine = () => {
    const line = current.endsWith('\r') ? current.slice(0, -1) : current;
    current = '';
    if (dropFirst) { dropFirst = false; return; }
    lineNo += 1;
    if (tailLines) {
      lines.push(line);
      bytes += utf8.encode(line).length + 1;
      while (lines.length > 1 && (lines.length > tailLines || bytes > maxBytes)) {
        if (lines.length <= tailLines) full = true;
        bytes -= utf8.encode(lines.shift()).length + 1;
      }
      return;
    }
    if (lineNo < startLine || lineNo > wantedEnd || full) return;
    const length = utf8.encode(line).length + 1;
    if (lines.length && bytes + length > maxBytes) { full = true; return; }
    lines.push(line);
    bytes += length;
  };
  const addText = (text) => {
    // A single enormous line must not grow without limit.
    const room = maxBytes - current.length;
    if (text.length > room) cutLine = true;
    current += room > 0 ? text.slice(0, room) : '';
  };
  const feed = (text) => {
    let from = 0;
    for (;;) {
      const nl = text.indexOf('\n', from);
      if (nl < 0) { if (from < text.length) addText(text.slice(from)); return; }
      if (nl > from) addText(text.slice(from, nl));
      finishLine();
      from = nl + 1;
    }
  };
  while (position < size) {
    const chunk = await readAt(position, Math.min(512 * 1024, size - position));
    if (!chunk.length) break;
    position += chunk.length;
    feed(decoder.decode(chunk, { stream: true }));
    if (!tailLines && size > COUNT_LINES_LIMIT && (full || lineNo >= wantedEnd)) { stoppedEarly = true; break; }
  }
  if (!stoppedEarly) { feed(decoder.decode()); finishLine(); }

  const last = tailLines ? lineNo : startLine + lines.length - 1;
  const result = {
    binary: false,
    encoding: encoding === 'gb18030' ? 'gbk' : encoding,
    size,
    totalLines: stoppedEarly || partialFile ? null : lineNo,
    startLine: partialFile ? null : tailLines ? lineNo - lines.length + 1 : startLine,
    endLine: partialFile ? null : last,
    truncatedByBytes: full || cutLine,
    content: lines.join('\n'),
  };
  if (full && !tailLines) result.nextStartLine = last + 1;
  if (cutLine) result.note = '有超长的行，只保留了开头部分';
  if (!tailLines && !lines.length) result.note = `文件只有 ${lineNo} 行，没有第 ${startLine} 行`;
  return result;
}

function globToRegex(glob) {
  return new RegExp(`^${glob.replace(/\*+/g, '*').replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i');
}
// </shared-text>

function decodeBuffer(buf) {
  return new TextDecoder(detectEncoding(buf) || 'utf-8').decode(buf);
}

/** Keeps the first and last part of a stream, so long output is shortened instead of failing the command. */
class OutputKeeper {
  constructor() { this.total = 0; this.head = []; this.headBytes = 0; this.tail = []; this.tailBytes = 0; }
  push(chunk) {
    this.total += chunk.length;
    let rest = chunk;
    if (this.headBytes < EXEC_KEEP_BYTES) {
      const part = rest.subarray(0, EXEC_KEEP_BYTES - this.headBytes);
      this.head.push(part);
      this.headBytes += part.length;
      rest = rest.subarray(part.length);
    }
    if (!rest.length) return;
    this.tail.push(rest);
    this.tailBytes += rest.length;
    while (this.tail.length && this.tailBytes - this.tail[0].length >= EXEC_KEEP_BYTES) this.tailBytes -= this.tail.shift().length;
  }
  text() {
    const head = Buffer.concat(this.head);
    let tail = Buffer.concat(this.tail);
    if (tail.length > EXEC_KEEP_BYTES) tail = tail.subarray(tail.length - EXEC_KEEP_BYTES);
    const omitted = this.total - head.length - tail.length;
    if (omitted <= 0) return { text: decodeBuffer(Buffer.concat([head, tail])), omitted: 0 };
    return { text: `${decodeBuffer(head)}\n…[中间省略 ${omitted} 字节]…\n${decodeBuffer(tail)}`, omitted };
  }
}

function killTree(child) {
  if (process.platform === 'win32') {
    execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
    return;
  }
  try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
}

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
    includeSensitive: undefined,
    label: null,
    action: 'run',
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
    } else if (arg === '--install' || arg === '--uninstall' || arg === '--background') {
      opts.action = arg.slice(2);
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
  --background          Start hidden in the background and return
  --install             (Windows) Copy to %USERPROFILE%\\mintcli-pc, start at logon, start now
  --uninstall           (Windows) Stop the companion and remove it from logon startup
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

  // Stable across restarts, so the server can tell that a web page and the extension bridge the same computer.
  const machineId = createHash('sha256').update(`${os.hostname()}|${os.homedir()}|${os.platform()}`).digest('hex').slice(0, 16);

  // The companion's own files hold the pairing secret and the write / exec switches: never writable remotely.
  const ownDir = fs.realpathSync(HERE);
  const protectedDir = path.basename(path.dirname(ownDir)) === INSTALL_DIR_NAME ? path.dirname(ownDir) : ownDir;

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

  function openRegularFile(inputPath) {
    if (!inputPath) throw new Error('path is required');
    const { realPath } = resolveAllowedPath(inputPath);
    const st = fs.statSync(realPath);
    if (!st.isFile()) throw new Error(`不是普通文件: ${realPath}`);
    return { realPath, st };
  }

  async function readFileSlice(args = {}) {
    const { realPath, st } = openRegularFile(args.path);
    const fh = await fs.promises.open(realPath, 'r');
    const readAt = async (position, length) => {
      const buf = Buffer.alloc(length);
      const { bytesRead } = await fh.read(buf, 0, length, position);
      return buf.subarray(0, bytesRead);
    };
    try {
      return { path: realPath, ...await readTextRange(readAt, st.size, args) };
    } finally {
      await fh.close();
    }
  }

  async function downloadChunk(args = {}) {
    const { realPath, st } = openRegularFile(args.path);
    const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
    const length = Math.min(MAX_CHUNK_BYTES, Math.max(1, Math.floor(Number(args.length) || MAX_CHUNK_BYTES)));
    const buf = Buffer.alloc(Math.max(0, Math.min(length, st.size - offset)));
    const fh = await fs.promises.open(realPath, 'r');
    let got = 0;
    try {
      while (got < buf.length) {
        const { bytesRead } = await fh.read(buf, got, buf.length - got, offset + got);
        if (!bytesRead) break;
        got += bytesRead;
      }
    } finally {
      await fh.close();
    }
    return { path: realPath, size: st.size, mtimeMs: Math.round(st.mtimeMs), offset, bytes: got, eof: offset + got >= st.size, data: buf.subarray(0, got).toString('base64') };
  }

  async function searchFiles(args = {}) {
    const { realPath } = resolveAllowedPath(args.path || '.');
    if (!fs.statSync(realPath).isDirectory()) throw new Error(`不是目录: ${realPath}`);
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    const glob = typeof args.glob === 'string' ? args.glob.trim() : '';
    const contentSearch = args.contentSearch !== false && Boolean(query);
    const maxResults = Math.min(100, Math.max(1, Number(args.maxResults) || 40));
    const queryLower = query.toLowerCase();
    const globRegex = glob ? globToRegex(glob) : null;

    const deadline = Date.now() + SEARCH_BUDGET_MS;
    const matches = [];
    const skipped = new Set();
    let scannedFiles = 0;
    let skippedLargeFiles = 0;
    let steps = 0;
    let stoppedBy = null;
    // Breadth-first: files near the top are found before any deep folder can use up the time.
    const queue = [realPath];
    scan: for (let head = 0; head < queue.length; head += 1) {
      const dir = queue[head];
      queue[head] = null;
      let items;
      try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const item of items) {
        steps += 1;
        if (steps % 50 === 0) {
          await new Promise((r) => setImmediate(r));
          if (Date.now() > deadline) { stoppedBy = 'time'; break scan; }
        }
        if (isSensitiveName(item.name)) continue;
        const full = path.join(dir, item.name);
        if (item.isDirectory()) {
          if (isSkippedDir(item.name)) skipped.add(item.name); else queue.push(full);
          continue;
        }
        if (!item.isFile()) continue;
        if (scannedFiles >= SEARCH_MAX_FILES) { stoppedBy = 'files'; break scan; }
        scannedFiles += 1;

        const rel = path.relative(realPath, full).split(path.sep).join('/');
        if (globRegex && !globRegex.test(item.name) && !globRegex.test(rel)) continue;
        if (!queryLower || rel.toLowerCase().includes(queryLower)) {
          matches.push({ path: rel, fullPath: full, matchType: 'filename' });
          if (matches.length >= maxResults) { stoppedBy = 'maxResults'; break scan; }
        }
        if (!contentSearch) continue;
        try {
          const size = fs.statSync(full).size;
          if (size === 0) continue;
          if (size > SEARCH_MAX_FILE_BYTES) { skippedLargeFiles += 1; continue; }
          const raw = fs.readFileSync(full);
          const encoding = detectEncoding(raw);
          if (!encoding) continue;
          const lines = new TextDecoder(encoding).decode(raw).split(/\r?\n/);
          const idx = lines.findIndex((line) => line.toLowerCase().includes(queryLower));
          if (idx < 0) continue;
          matches.push({ path: rel, fullPath: full, matchType: 'content', line: idx + 1, preview: lines[idx].trim().slice(0, 200) });
          if (matches.length >= maxResults) { stoppedBy = 'maxResults'; break scan; }
        } catch {
          // ignore unreadable files
        }
      }
    }
    return {
      root: realPath,
      scannedFiles,
      truncated: Boolean(stoppedBy),
      ...(stoppedBy ? { stoppedBy } : {}),
      ...(stoppedBy === 'time' || stoppedBy === 'files' ? { note: '目录太大，没有搜完；请用 path 指定更小的范围' } : {}),
      ...(skipped.size ? { skippedDirs: [...skipped].slice(0, 20) } : {}),
      ...(skippedLargeFiles ? { skippedLargeFiles } : {}),
      matches,
    };
  }

  function resolveWritable(inputPath) {
    if (!allowWrite) throw fail('permission_denied', '当前本机伴侣处于只读模式（未启用 --allow-write）。');
    if (!inputPath) throw new Error('path is required');
    const { realPath } = resolveAllowedPath(inputPath, { allowNonExistentLeaf: true });
    if (isInsideRoot(realPath, protectedDir)) throw fail('protected_path', '不能远程修改本机伴侣自己的文件');
    return realPath;
  }

  function writeFileData(args = {}) {
    const realPath = resolveWritable(args.path);
    if (typeof args.content !== 'string') throw new Error('content must be a string');
    const exists = fs.existsSync(realPath);
    if (args.overwrite === false && exists) throw new Error(`文件已存在且 overwrite=false: ${realPath}`);
    const encoding = normalizeEncoding(args.encoding) || 'utf-8';
    const data = encodeText(args.content, encoding);
    let note;
    if (exists && !args.encoding) {
      const st = fs.statSync(realPath);
      const before = st.isFile() && st.size <= SEARCH_MAX_FILE_BYTES ? detectEncoding(fs.readFileSync(realPath)) : null;
      if (before && before !== 'utf-8') note = `原文件是 ${before === 'gb18030' ? 'gbk' : before} 编码，现在写成了 utf-8；要保持原编码请传 encoding`;
    }
    fs.mkdirSync(path.dirname(realPath), { recursive: true });
    fs.writeFileSync(realPath, data);
    return { path: realPath, bytesWritten: data.length, ok: true, ...(note ? { note } : {}) };
  }

  /** Chunks go to a side file that replaces the target only when complete, so a broken transfer never damages it. */
  function uploadChunk(args = {}) {
    const realPath = resolveWritable(args.path);
    if (!/^[\w-]{8,64}$/.test(String(args.uploadId || ''))) throw new Error('bad uploadId');
    const part = path.join(path.dirname(realPath), `.${path.basename(realPath)}.${args.uploadId}.part`);
    if (args.abort) { fs.rmSync(part, { force: true }); return { path: realPath, aborted: true }; }
    if (fs.existsSync(realPath)) {
      if (fs.statSync(realPath).isDirectory()) throw new Error(`目标是文件夹: ${realPath}`);
      if (args.overwrite === false) throw fail('exists', `文件已存在: ${realPath}`);
    }
    const offset = Number(args.offset) || 0;
    const data = Buffer.from(String(args.data || ''), 'base64');
    if (offset === 0) {
      fs.mkdirSync(path.dirname(realPath), { recursive: true });
      fs.writeFileSync(part, data);
    } else {
      const have = fs.existsSync(part) ? fs.statSync(part).size : -1;
      if (have !== offset) throw fail('bad_offset', `上传不连续（已有 ${have} 字节，收到的偏移是 ${offset}）`);
      fs.appendFileSync(part, data);
    }
    const received = offset + data.length;
    if (args.final) {
      try { fs.renameSync(part, realPath); } catch (err) { fs.rmSync(part, { force: true }); throw err; }
    }
    return { path: realPath, received, done: Boolean(args.final) };
  }

  function execCommand(args = {}) {
    if (!allowExec) throw fail('permission_denied', '当前本机伴侣未开启命令执行权限（未启用 --allow-exec）。');
    const command = typeof args.command === 'string' ? args.command.trim() : '';
    if (!command) throw new Error('command is required');
    const { realPath: cwd } = resolveAllowedPath(args.cwd || '.');
    if (!fs.statSync(cwd).isDirectory()) throw new Error(`工作目录不是文件夹: ${cwd}`);
    const timeoutMs = Math.min(120_000, Math.max(1000, (Number(args.timeoutSec) || 30) * 1000));
    const win = process.platform === 'win32';

    return new Promise((resolve) => {
      const out = new OutputKeeper();
      const err = new OutputKeeper();
      let timedOut = false;
      let settled = false;
      let spawnError = '';
      const child = spawn(win ? `chcp 65001>nul & ${command}` : command, {
        cwd, shell: true, windowsHide: true, detached: !win, stdio: ['ignore', 'pipe', 'pipe'],
      });
      const finish = (code, signal) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.stdout?.destroy();
        child.stderr?.destroy();
        const o = out.text();
        const e = err.text();
        const notes = [];
        if (timedOut) notes.push(`超过 ${timeoutMs / 1000} 秒，已终止命令及其子进程`);
        if (o.omitted || e.omitted) notes.push('输出过长，只保留了开头和结尾；命令本身没有被中断');
        if (spawnError) notes.push(spawnError);
        resolve({
          cwd,
          exitCode: typeof code === 'number' ? code : 1,
          killed: timedOut,
          ...(signal ? { signal } : {}),
          stdout: o.text,
          stderr: e.text,
          ...(notes.length ? { note: notes.join('；') } : {}),
        });
      };
      const timer = setTimeout(() => {
        timedOut = true;
        killTree(child);
        setTimeout(() => finish(null, 'SIGKILL'), 2000);
      }, timeoutMs);
      child.stdout?.on('data', (d) => out.push(d));
      child.stderr?.on('data', (d) => err.push(d));
      child.on('error', (e) => { spawnError = `命令启动失败: ${e.message}`; finish(1, null); });
      child.on('close', finish);
      // A program left running in the background keeps the pipes open; do not wait for it.
      child.on('exit', (code, signal) => setTimeout(() => finish(code, signal), 1500));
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
      case 'pc_download': return downloadChunk(params);
      case 'pc_upload': return uploadChunk(params);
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
      version: AGENT_VERSION,
      machineId,
      features: FEATURES,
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
    createHttpServer({ onShutdown = null } = {}) {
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
          if (req.method === 'POST' && pathname === '/shutdown' && onShutdown) {
            send({ ok: true });
            setTimeout(onShutdown, 100);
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

// ---- Windows install: fixed folder + start at logon ------------------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function probe(port, secret, route = '/health', method = 'GET') {
  try {
    const res = await fetch(`http://127.0.0.1:${port}${route}`, { method, headers: { 'x-pc-agent-token': secret }, signal: AbortSignal.timeout(3000) });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  } catch {
    return null;
  }
}

/** PID listening on 127.0.0.1:port, from `netstat -ano` output. */
export function parseNetstatPid(text, port) {
  for (const line of String(text).split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    if (/^TCP$/i.test(cols[0]) && cols[1] === `127.0.0.1:${port}` && /:0$/.test(cols[2] || '') && /^\d+$/.test(cols.at(-1))) return Number(cols.at(-1));
  }
  return null;
}

async function stopRunning(port, secret, run) {
  const found = await probe(port, secret);
  if (!found) return;
  if (found.status !== 200) throw new Error(`端口 ${port} 上有另一个程序，或使用旧密钥的伴侣。请先关掉旧的伴侣窗口，再重新运行安装。`);
  const asked = await probe(port, secret, '/shutdown', 'POST');
  if (asked?.status !== 200) {
    // Versions before 1.1.0 cannot be asked to stop. The secret matched, so this is our own old companion.
    const { stdout } = await run('netstat', ['-ano', '-p', 'tcp']);
    const pid = parseNetstatPid(stdout, port);
    if (pid) await run('taskkill', ['/PID', String(pid), '/F']);
  }
  for (let i = 0; i < 20; i += 1) {
    if (!(await probe(port, secret))) return;
    await sleep(250);
  }
  throw new Error('旧的伴侣没有退出，请手动关掉它的窗口后再运行安装。');
}

function startBackground(script) {
  const logFile = path.join(path.dirname(script), 'companion.log');
  try { if (fs.statSync(logFile).size > 1024 * 1024) fs.truncateSync(logFile); } catch {}
  const fd = fs.openSync(logFile, 'a');
  const child = spawn(process.execPath, [script], { cwd: path.dirname(script), detached: true, windowsHide: true, stdio: ['ignore', fd, fd] });
  child.unref();
  fs.closeSync(fd);
}

export async function installCompanion(opts, { platform = process.platform, home = os.homedir(), sourceDir = HERE, run, start = startBackground, log = console.log } = {}) {
  if (platform !== 'win32') throw new Error('--install 目前只支持 Windows；macOS / Linux 请运行 start-mac-linux.sh。');
  const exec = run || ((cmd, args) => execFileAsync(cmd, args, { windowsHide: true }));
  const base = path.join(home, INSTALL_DIR_NAME);
  const target = path.join(base, 'companion');
  const script = path.join(target, 'pc-agent.mjs');
  const read = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } };
  const shipped = read(path.join(sourceDir, 'config.json'));
  const previous = read(path.join(target, 'config.json'));
  if (!shipped.secret) throw new Error('安装包里没有配对密钥，请从 mintcli 网页重新下载。');
  const config = { ...previous, ...shipped, allowWrite: opts.allowWrite === true, allowExec: opts.allowExec === true };
  for (const key of ['roots', 'label', 'allowedOrigins']) if (previous[key]) config[key] = previous[key];
  if (opts.roots?.length) config.roots = opts.roots.map((r) => path.resolve(r));
  if (opts.label) config.label = opts.label;

  await stopRunning(config.port || DEFAULT_PORT, config.secret, exec);
  fs.mkdirSync(target, { recursive: true });
  if (path.resolve(sourceDir) !== path.resolve(target)) fs.copyFileSync(path.join(sourceDir, 'pc-agent.mjs'), script);
  fs.writeFileSync(path.join(target, 'config.json'), JSON.stringify(config, null, 2), { mode: 0o600 });
  const extSource = path.join(sourceDir, '..', 'extensions');
  const extTarget = path.join(base, 'extensions');
  if (fs.existsSync(extSource) && path.resolve(extSource) !== path.resolve(extTarget)) fs.cpSync(extSource, extTarget, { recursive: true, force: true });

  const command = `"${process.execPath}" "${script}" --background`;
  await exec('reg', ['add', RUN_KEY, '/v', RUN_VALUE, '/t', 'REG_SZ', '/d', command, '/f']);
  start(script);
  let running = null;
  for (let i = 0; i < 40 && running?.status !== 200; i += 1) {
    await sleep(250);
    running = await probe(config.port || DEFAULT_PORT, config.secret);
  }
  if (running?.status !== 200) throw new Error(`已安装，但后台启动失败。请查看日志：${path.join(target, 'companion.log')}`);
  log(`[完成] 本机伴侣 ${running.body.version} 已在后台运行，以后登录 Windows 会自动启动`);
  log(`  权限: 写入=${config.allowWrite ? '开' : '关'}  执行命令=${config.allowExec ? '开' : '关'}`);
  log(`  安装位置: ${base}`);
  if (fs.existsSync(extTarget)) {
    log('');
    log('还差一步，更新两个 Chrome 扩展：');
    log('  1. 打开 chrome://extensions，移除旧的 mintcli Chrome Bridge 和 mintcli Local PC Bridge');
    log('  2. 打开「开发者模式」，点「加载已解压的扩展程序」，依次选择这两个文件夹：');
    for (const name of fs.readdirSync(extTarget)) log(`     ${path.join(extTarget, name)}`);
    log('  3. 打开（或刷新）一次 mintcli 网页');
  }
  return { base, script, command, config };
}

export async function uninstallCompanion({ platform = process.platform, home = os.homedir(), run, log = console.log } = {}) {
  if (platform !== 'win32') throw new Error('--uninstall 目前只支持 Windows。');
  const exec = run || ((cmd, args) => execFileAsync(cmd, args, { windowsHide: true }));
  const target = path.join(home, INSTALL_DIR_NAME, 'companion');
  try { await exec('reg', ['delete', RUN_KEY, '/v', RUN_VALUE, '/f']); } catch {}
  let config = {};
  try { config = JSON.parse(fs.readFileSync(path.join(target, 'config.json'), 'utf8')); } catch {}
  if (config.secret) await stopRunning(config.port || DEFAULT_PORT, config.secret, exec);
  log(`[完成] 已停止伴侣并取消开机自启。文件还在 ${path.join(home, INSTALL_DIR_NAME)}，不需要可以直接删除。`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.action !== 'run') {
    try {
      if (cli.action === 'install') await installCompanion(cli);
      else if (cli.action === 'uninstall') await uninstallCompanion();
      else startBackground(fileURLToPath(import.meta.url));
      process.exit(0);
    } catch (err) {
      console.error(`[失败] ${err?.message || err}`);
      process.exit(1);
    }
  }
  const agent = createPcAgentRuntime(cli);
  const server = agent.createHttpServer({ onShutdown: () => process.exit(0) });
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
    if (!cli.secret && !loadConfigFile().secret) console.log(`  配对密钥: ${agent.secret}`);
    console.log(`  权限状态: read=true, write=${meta.permissions.write}, exec=${meta.permissions.exec}`);
    console.log('======================================================');
  });
}
