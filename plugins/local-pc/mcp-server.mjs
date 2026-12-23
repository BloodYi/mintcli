#!/usr/bin/env node
// mintcli-local-pc stdio MCP server (zero dependencies).
// Bridges any MCP-capable provider (Claude, Codex, Antigravity, Cursor, OpenCode)
// to the active computer connected in the user's open mintcli browser tab.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const DEFAULT_FALLBACK_DATA_DIR = '/var/lib/mintcli/.mintcli/plugin-data/local-pc';

function getControlCandidates() {
  const candidates = [];
  if (process.env.LOCAL_PC_DATA) {
    candidates.push(path.join(process.env.LOCAL_PC_DATA, 'control.json'));
  } else {
    const homeDir = process.env.HOME || '/var/lib/mintcli';
    candidates.push(path.join(homeDir, '.mintcli', 'plugin-data', 'local-pc', 'control.json'));
    const fallback = path.join(DEFAULT_FALLBACK_DATA_DIR, 'control.json');
    if (!candidates.includes(fallback)) {
      candidates.push(fallback);
    }
  }
  return candidates;
}

const TOOLS = [
  {
    name: 'pc_status',
    description: 'Check which computer(s) are currently connected from the open mintcli browser tab(s), their mode (browser-fs or companion), allowed roots, and read/write/exec permissions.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'pc_select_device',
    description: 'Pin a specific connected computer by deviceId or return to "auto" (which automatically targets whichever computer browser tab is currently active/focused).',
    inputSchema: {
      type: 'object',
      properties: {
        deviceId: {
          type: 'string',
          description: 'Device ID from pc_status, or "auto" to follow the active browser tab.',
        },
      },
      required: ['deviceId'],
    },
  },
  {
    name: 'pc_list',
    description: 'List files and folders on the user computer currently connected to mintcli.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path inside the mounted folder or allowed root (default ".").' },
        recursive: { type: 'boolean', description: 'Walk subdirectories recursively (default false).' },
        maxDepth: { type: 'number', description: 'Maximum recursion depth when recursive=true (1-5, default 2).' },
        maxEntries: { type: 'number', description: 'Maximum entries to return (1-500, default 200).' },
        deviceId: { type: 'string', description: 'Optional specific deviceId.' },
      },
    },
  },
  {
    name: 'pc_search',
    description: 'Search filenames or text contents in the connected computer folder.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Substring to match in file names or text contents.' },
        glob: { type: 'string', description: 'Optional filename glob filter like "*.ts" or "*.md".' },
        path: { type: 'string', description: 'Starting subpath (default ".").' },
        contentSearch: { type: 'boolean', description: 'Search inside text files too (default true when query is given).' },
        maxResults: { type: 'number', description: 'Max matches to return (1-100, default 40).' },
        deviceId: { type: 'string', description: 'Optional specific deviceId.' },
      },
    },
  },
  {
    name: 'pc_read',
    description: 'Read a text file from the connected computer, optionally slicing by 1-based line numbers.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path relative to the mounted folder or allowed root.' },
        startLine: { type: 'number', description: 'Optional 1-based start line.' },
        endLine: { type: 'number', description: 'Optional 1-based end line.' },
        tailLines: { type: 'number', description: 'Return only the last N lines (good for logs).' },
        encoding: { type: 'string', description: 'Force an encoding: utf-8, gbk, utf-16le, utf-16be. Detected automatically when omitted.' },
        maxBytes: { type: 'number', description: 'Max bytes of text to return (default and max 524288). Files of any size can be read by line range; continue from nextStartLine.' },
        deviceId: { type: 'string', description: 'Optional specific deviceId.' },
      },
      required: ['path'],
    },
  },
  {
    name: 'pc_stat',
    description: 'Inspect metadata (type, size, mtime) of a path on the connected computer.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to inspect.' },
        deviceId: { type: 'string', description: 'Optional specific deviceId.' },
      },
      required: ['path'],
    },
  },
  {
    name: 'pc_write',
    description: 'Write or create a file on the connected computer (only succeeds if the user granted write permission).',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Target file path.' },
        content: { type: 'string', description: 'Full UTF-8 text content to write.' },
        encoding: { type: 'string', description: 'utf-8 (default), gbk, utf-16le or utf-16be. Pass the encoding pc_read reported to keep a file as it was.' },
        overwrite: { type: 'boolean', description: 'Whether to overwrite existing files (default true).' },
        deviceId: { type: 'string', description: 'Optional specific deviceId.' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'pc_pull',
    description: 'Copy a file of any type (image, PDF, archive...) from the connected computer to this server, then open the saved file with your normal file tools.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path on the connected computer.' },
        savePath: { type: 'string', description: 'Absolute destination on this server (default: a new folder under the temp directory).' },
        overwrite: { type: 'boolean', description: 'Replace savePath if it exists (default false).' },
        deviceId: { type: 'string', description: 'Optional specific deviceId.' },
      },
      required: ['path'],
    },
  },
  {
    name: 'pc_push',
    description: 'Copy a file of any type from this server to the connected computer (needs write permission there).',
    inputSchema: {
      type: 'object',
      properties: {
        localPath: { type: 'string', description: 'Absolute path of the file on this server.' },
        path: { type: 'string', description: 'Destination file path on the connected computer.' },
        overwrite: { type: 'boolean', description: 'Replace the destination if it exists (default false).' },
        deviceId: { type: 'string', description: 'Optional specific deviceId.' },
      },
      required: ['localPath', 'path'],
    },
  },
  {
    name: 'pc_exec',
    description: 'Execute a shell command on the connected computer (only available when the Local PC Companion is running with --allow-exec).',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Command string to run on the connected computer.' },
        cwd: { type: 'string', description: 'Working directory inside allowed roots (default ".").' },
        timeoutSec: { type: 'number', description: 'Timeout in seconds (default 30, max 120).' },
        deviceId: { type: 'string', description: 'Optional specific deviceId.' },
      },
      required: ['command'],
    },
  },
];

function readControl() {
  for (const controlPath of getControlCandidates()) {
    try {
      if (!fs.existsSync(controlPath)) continue;
      const data = JSON.parse(fs.readFileSync(controlPath, 'utf8'));
      if (data && data.port && data.secret) return data;
    } catch {
      // try next candidate
    }
  }
  return null;
}

async function postTool(tool, args = {}) {
  const ctrl = readControl();
  if (!ctrl) {
    throw new Error(
      'local-pc 插件服务尚未启动。请在当前电脑的 mintcli 网页打开一次「我的电脑 · Local PC」标签页并挂载目录或连接本机伴侣。',
    );
  }
  let response;
  try {
    response = await fetch(`http://127.0.0.1:${ctrl.port}/call`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-localpc-secret': ctrl.secret,
      },
      body: JSON.stringify({ tool, args }),
      signal: AbortSignal.timeout(130_000),
    });
  } catch (err) {
    throw new Error(
      `无法连接 local-pc 插件服务 (127.0.0.1:${ctrl.port}): ${err?.message || err}。请刷新或打开「我的电脑 · Local PC」标签页唤醒服务。`,
    );
  }
  const data = await response.json();
  if (!response.ok || data.ok === false) {
    throw Object.assign(new Error(data.error || `local-pc call failed (${response.status})`), { code: data.code });
  }
  return data.result;
}

// Chunks start small and grow while the link keeps up: one huge message on a slow link holds up the
// heartbeat behind it, and the connection is then declared dead.
const MIN_CHUNK_BYTES = 64 * 1024;
const FIRST_CHUNK_BYTES = 256 * 1024;
const MAX_CHUNK_BYTES = 1536 * 1024;
const LINK_ERRORS = new Set(['timeout', 'pc_offline', 'pc_replaced', 'device_not_found']);
const MAX_RETRIES = 4; // in a row, without any progress

async function deviceStatus() {
  const ctrl = readControl();
  if (!ctrl) return null;
  try { return await (await fetch(`http://127.0.0.1:${ctrl.port}/status`, { signal: AbortSignal.timeout(5000) })).json(); } catch { return null; }
}

/** Calls step(chunkBytes) until it returns a value, riding out dropped connections to the same computer. */
async function runChunks(deviceId, step) {
  let size = FIRST_CHUNK_BYTES;
  let failures = 0;
  for (;;) {
    const started = Date.now();
    try {
      const done = await step(size, failures > 0);
      if (done) return done;
      failures = 0;
      const ms = Date.now() - started;
      if (ms < 1500) size = Math.min(MAX_CHUNK_BYTES, size * 2);
      else if (ms > 5000) size = Math.max(MIN_CHUNK_BYTES, size / 2);
    } catch (err) {
      failures += 1;
      if (!LINK_ERRORS.has(err.code) || failures > MAX_RETRIES) throw err;
      size = Math.max(MIN_CHUNK_BYTES, size / 4);
      const deadline = Date.now() + 45_000;
      while (!(await deviceStatus())?.devices?.some((d) => d.deviceId === deviceId)) {
        if (Date.now() > deadline) throw err;
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  }
}

/** The computer to use for a whole transfer, fixed up front so a retry can never land on another one. */
async function transferTarget(deviceId) {
  return deviceId || (await deviceStatus())?.activeDevice?.deviceId;
}
const MAX_TRANSFER_BYTES = 1024 * 1024 * 1024;

async function pullFile({ path: remotePath, savePath, overwrite = false, deviceId }) {
  if (!remotePath) throw new Error('path is required');
  if (savePath && !path.isAbsolute(savePath)) throw new Error('savePath must be absolute');
  if (savePath && !overwrite && fs.existsSync(savePath)) throw new Error(`服务器上已有 ${savePath}；要替换请传 overwrite=true`);
  const target = await transferTarget(deviceId);
  let first = null;
  let out = null;
  let part = '';
  let fd = null;
  let offset = 0;
  try {
    await runChunks(target, async (length) => {
      const chunk = await postTool('pc_download', { path: remotePath, offset, length, ...(target ? { deviceId: target } : {}) });
      if (!first) {
        first = chunk;
        if (chunk.size > MAX_TRANSFER_BYTES) throw new Error(`文件太大（${chunk.size} 字节），上限 1 GB`);
        const name = String(chunk.path).split(/[\\/]/).pop() || 'file';
        out = savePath || path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mintcli-pc-')), name);
        fs.mkdirSync(path.dirname(out), { recursive: true });
        part = `${out}.${randomUUID().slice(0, 8)}.part`;
        fd = fs.openSync(part, 'wx', 0o600);
      } else if (chunk.size !== first.size || chunk.mtimeMs !== first.mtimeMs) {
        throw new Error('传输过程中电脑上的文件被修改了，请重试');
      }
      const data = Buffer.from(chunk.data, 'base64');
      fs.writeSync(fd, data);
      offset += data.length;
      if (!data.length && !chunk.eof) throw new Error('电脑没有返回数据');
      return chunk.eof;
    });
    if (offset !== first.size) throw new Error(`大小不一致：应为 ${first.size}，收到 ${offset}`);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(part, out);
    return { ok: true, savedTo: out, size: offset, path: first.path, device: first.device };
  } catch (err) {
    if (fd !== null) fs.closeSync(fd);
    if (part) fs.rmSync(part, { force: true });
    throw err;
  }
}

async function pushFile({ localPath, path: remotePath, overwrite = false, deviceId }) {
  if (!localPath || !remotePath) throw new Error('localPath and path are required');
  const st = fs.statSync(localPath);
  if (!st.isFile()) throw new Error(`不是普通文件: ${localPath}`);
  if (st.size > MAX_TRANSFER_BYTES) throw new Error(`文件太大（${st.size} 字节），上限 1 GB`);
  const uploadId = randomUUID();
  const fd = fs.openSync(localPath, 'r');
  const target = await transferTarget(deviceId);
  const at = target ? { deviceId: target } : {};
  let offset = 0;
  let sent = null; // last chunk sent, whose answer may have been lost with the connection
  try {
    return await runChunks(target, async (length, retrying) => {
      if (retrying && sent && offset > 0) {
        // Did that chunk arrive after all? Then go on behind it instead of sending it twice.
        const probe = sent.final ? sent.path : sent.part;
        const have = await postTool('pc_stat', { path: probe, ...at }).catch((err) => { if (LINK_ERRORS.has(err.code)) throw err; return null; });
        if (have?.size === sent.end) {
          offset = sent.end;
          if (sent.final) return { ok: true, path: sent.path, size: offset, device: have.device };
        }
      }
      const buf = Buffer.alloc(Math.min(length, st.size - offset));
      const got = buf.length ? fs.readSync(fd, buf, 0, buf.length, offset) : 0;
      if (got !== buf.length) throw new Error('传输过程中服务器上的文件被修改了，请重试');
      const final = offset + got >= st.size;
      if (sent) sent = { ...sent, end: offset + got, final };
      const res = await postTool('pc_upload', { path: remotePath, uploadId, offset, data: buf.toString('base64'), final, overwrite, ...at });
      offset += got;
      if (final) return { ok: true, path: res.path, size: offset, device: res.device };
      const cut = Math.max(res.path.lastIndexOf('/'), res.path.lastIndexOf('\\')) + 1;
      sent = { path: res.path, part: `${res.path.slice(0, cut)}.${res.path.slice(cut)}.${uploadId}.part`, end: offset, final: false };
      return null;
    });
  } catch (err) {
    if (offset > 0) await postTool('pc_upload', { path: remotePath, uploadId, abort: true, deviceId: target }).catch(() => {});
    throw err;
  } finally {
    fs.closeSync(fd);
  }
}

export async function callPluginServer(tool, args = {}) {
  if (tool === 'pc_pull') return pullFile(args);
  if (tool === 'pc_push') return pushFile(args);
  return postTool(tool, args);
}

function sendJson(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function formatToolResult(tool, result) {
  if (tool === 'pc_read' && result && typeof result.content === 'string') {
    const header = [
      `Device: ${result.device?.label || 'unknown'} (${result.device?.mode || ''})`,
      `Path: ${result.path || ''}`,
      result.startLine != null && !result.binary ? `Lines: ${result.startLine}-${result.endLine} / ${result.totalLines ?? 'unknown'}` : null,
      result.encoding && result.encoding !== 'utf-8' ? `Encoding: ${result.encoding}` : null,
      result.truncatedByBytes ? `(truncated by byte limit${result.nextStartLine ? `; continue with startLine=${result.nextStartLine}` : ''})` : null,
      result.note || null,
    ].filter(Boolean).join(' | ');
    return `${header}\n\n${result.content}`;
  }
  return JSON.stringify(result, null, 2);
}

async function handleRequest(req) {
  const id = req.id ?? null;
  try {
    if (req.method === 'initialize') {
      const requestedVersion = req.params?.protocolVersion;
      const protocolVersion = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'].includes(requestedVersion)
        ? requestedVersion
        : '2024-11-05';
      sendJson({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'mintcli-local-pc', version: '1.1.0' },
          instructions: 'Read/search/manage files (and optionally run commands) on whichever computer currently has the user mintcli browser tab open. Start with pc_status or pc_list.',
        },
      });
      return;
    }

    if (req.method === 'notifications/initialized' || req.method === 'initialized') {
      return;
    }

    if (req.method === 'ping') {
      sendJson({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (req.method === 'tools/list') {
      sendJson({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }

    if (req.method === 'tools/call') {
      const name = String(req.params?.name || '');
      const args = (req.params?.arguments && typeof req.params.arguments === 'object') ? req.params.arguments : {};
      try {
        const result = await callPluginServer(name, args);
        sendJson({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: formatToolResult(name, result) }],
          },
        });
      } catch (err) {
        sendJson({
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: err.message || String(err) }],
          },
        });
      }
      return;
    }

    if (id !== null) {
      sendJson({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${req.method}` },
      });
    }
  } catch (err) {
    if (id !== null) {
      sendJson({
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: err.message || String(err) },
      });
    }
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    void handleRequest(parsed);
  });
}
