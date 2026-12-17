#!/usr/bin/env node
// mintcli-local-pc stdio MCP server (zero dependencies).
// Bridges any MCP-capable provider (Claude, Codex, Antigravity, Cursor, OpenCode)
// to the active computer connected in the user's open mintcli browser tab.
import fs from 'node:fs';
import path from 'node:path';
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
        maxBytes: { type: 'number', description: 'Max bytes to read (default 524288).' },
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
        overwrite: { type: 'boolean', description: 'Whether to overwrite existing files (default true).' },
        deviceId: { type: 'string', description: 'Optional specific deviceId.' },
      },
      required: ['path', 'content'],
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

export async function callPluginServer(tool, args = {}) {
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
    throw new Error(data.error || `local-pc call failed (${response.status})`);
  }
  return data.result;
}

function sendJson(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function formatToolResult(tool, result) {
  if (tool === 'pc_read' && result && typeof result.content === 'string') {
    const header = [
      `Device: ${result.device?.label || 'unknown'} (${result.device?.mode || ''})`,
      `Path: ${result.path || ''}`,
      result.totalLines != null ? `Lines: ${result.startLine || 1}-${result.endLine || result.totalLines} / ${result.totalLines}` : null,
      result.truncatedByBytes ? '(truncated by byte limit)' : null,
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
          serverInfo: { name: 'mintcli-local-pc', version: '1.0.0' },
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
