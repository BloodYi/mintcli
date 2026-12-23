#!/usr/bin/env node
// CLI wrapper for mintcli-local-pc so any shell/Bash-capable agent or user script
// can also interact with the currently connected computer.
import path from 'node:path';
import { callPluginServer } from './mcp-server.mjs';

function takeOption(list, name) {
  const i = list.indexOf(name);
  return i >= 0 && list[i + 1] !== undefined ? list.splice(i, 2)[1] : undefined;
}

function help() {
  console.log(`localpc — control the computer currently connected in the user's mintcli browser

Usage:
  localpc status
  localpc select <deviceId|auto>
  localpc list [path] [--recursive] [--depth N] [--device ID]
  localpc search <query> [--path DIR] [--glob PATTERN] [--names-only] [--device ID]
  localpc read <path> [startLine] [endLine] [--tail N] [--encoding gbk] [--device ID]
  localpc stat <path> [--device ID]
  localpc write <path> <content> [--stdin] [--no-overwrite] [--encoding gbk] [--device ID]
  localpc pull <path> [savePath] [--overwrite] [--device ID]      copy any file from the computer to this server
  localpc push <localPath> <path> [--overwrite] [--device ID]     copy any file from this server to the computer
  localpc exec <command> [--cwd DIR] [--timeout SEC] [--device ID]
`);
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
    help();
    return;
  }

  let tool;
  let args = {};
  let deviceId;
  const rest = [];
  for (let i = 1; i < argv.length; i += 1) {
    if ((argv[i] === '--device' || argv[i] === '-d') && argv[i + 1]) {
      deviceId = argv[++i];
    } else {
      rest.push(argv[i]);
    }
  }

  if (cmd === 'status') {
    tool = 'pc_status';
  } else if (cmd === 'select') {
    tool = 'pc_select_device';
    args = { deviceId: rest[0] || 'auto' };
  } else if (cmd === 'list' || cmd === 'ls') {
    tool = 'pc_list';
    args = { path: '.', recursive: false };
    for (let i = 0; i < rest.length; i += 1) {
      if (rest[i] === '--recursive' || rest[i] === '-r') args.recursive = true;
      else if (rest[i] === '--depth' && rest[i + 1]) args.maxDepth = Number(rest[++i]);
      else if (!rest[i].startsWith('-')) args.path = rest[i];
    }
  } else if (cmd === 'search') {
    tool = 'pc_search';
    args = { query: '', path: '.' };
    for (let i = 0; i < rest.length; i += 1) {
      if (rest[i] === '--path' && rest[i + 1]) args.path = rest[++i];
      else if (rest[i] === '--glob' && rest[i + 1]) args.glob = rest[++i];
      else if (rest[i] === '--names-only') args.contentSearch = false;
      else if (!args.query) args.query = rest[i];
    }
  } else if (cmd === 'read' || cmd === 'cat') {
    const tailLines = takeOption(rest, '--tail');
    const encoding = takeOption(rest, '--encoding');
    if (!rest[0]) throw new Error('Usage: localpc read <path> [startLine] [endLine]');
    tool = 'pc_read';
    args = {
      path: rest[0],
      ...(rest[1] ? { startLine: Number(rest[1]) } : {}),
      ...(rest[2] ? { endLine: Number(rest[2]) } : {}),
      ...(tailLines ? { tailLines: Number(tailLines) } : {}),
      ...(encoding ? { encoding } : {}),
    };
  } else if (cmd === 'pull' || cmd === 'push') {
    const overwrite = rest.includes('--overwrite');
    const [from, to] = rest.filter((a) => a !== '--overwrite');
    if (!from || (cmd === 'push' && !to)) throw new Error('Usage: localpc pull <path> [savePath] | localpc push <localPath> <path>');
    tool = `pc_${cmd}`;
    args = cmd === 'pull'
      ? { path: from, overwrite, ...(to ? { savePath: path.resolve(to) } : {}) }
      : { localPath: path.resolve(from), path: to, overwrite };
  } else if (cmd === 'stat') {
    tool = 'pc_stat';
    args = { path: rest[0] || '.' };
  } else if (cmd === 'write') {
    tool = 'pc_write';
    const encoding = takeOption(rest, '--encoding');
    let useStdin = false;
    let overwrite = true;
    const positional = [];
    for (let i = 0; i < rest.length; i += 1) {
      if (rest[i] === '--stdin') useStdin = true;
      else if (rest[i] === '--no-overwrite') overwrite = false;
      else positional.push(rest[i]);
    }
    if (!positional[0]) throw new Error('Usage: localpc write <path> <content> [--stdin] [--no-overwrite]');
    const content = useStdin ? await readStdin() : positional.slice(1).join(' ');
    args = { path: positional[0], content, overwrite, ...(encoding ? { encoding } : {}) };
  } else if (cmd === 'exec') {
    tool = 'pc_exec';
    let cwd = '.';
    let timeoutSec;
    const parts = [];
    for (let i = 0; i < rest.length; i += 1) {
      if (rest[i] === '--cwd' && rest[i + 1]) {
        cwd = rest[++i];
      } else if (rest[i] === '--timeout' && rest[i + 1]) {
        timeoutSec = Number(rest[++i]);
      } else {
        parts.push(rest[i]);
      }
    }
    if (!parts.length) throw new Error('Usage: localpc exec <command> [--cwd DIR] [--timeout SEC]');
    args = { command: parts.join(' '), cwd, ...(timeoutSec ? { timeoutSec } : {}) };
  } else {
    console.error(`Unknown command: ${cmd}`);
    help();
    process.exit(1);
  }

  if (deviceId && tool !== 'pc_status' && tool !== 'pc_select_device') {
    args.deviceId = deviceId;
  }

  const res = await callPluginServer(tool, args);
  if (tool === 'pc_read' && typeof res?.content === 'string') {
    process.stdout.write(res.content + (res.content.endsWith('\n') ? '' : '\n'));
  } else {
    console.log(JSON.stringify(res, null, 2));
  }
}

main().catch((err) => {
  console.error(err.message || String(err));
  process.exit(1);
});
