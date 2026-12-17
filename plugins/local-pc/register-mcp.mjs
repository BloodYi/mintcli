#!/usr/bin/env node
// Registers (or unregisters) the mintcli-local-pc MCP server across all 5 mintcli
// engines: Claude, Codex, Cursor, OpenCode, and Antigravity (agy).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER_NAME = 'mintcli-local-pc';

export function stripJsonc(text) {
  let noComments = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      noComments += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      noComments += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 1;
      while (i + 1 < text.length && text[i + 1] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 1;
      while (i + 1 < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i += 1;
      continue;
    }
    noComments += ch;
  }

  let out = '';
  inString = false;
  escaped = false;
  for (let i = 0; i < noComments.length; i += 1) {
    const ch = noComments[i];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < noComments.length && /\s/.test(noComments[j])) j += 1;
      if (noComments[j] === '}' || noComments[j] === ']') {
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function readJsonOrEmpty(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    try {
      return JSON.parse(stripJsonc(raw));
    } catch (err) {
      throw new Error(`Refusing to overwrite invalid JSON/JSONC file ${filePath}: ${err.message}`);
    }
  }
}

function writeJsonAtomic(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function upsertJsonServer(filePath, topKey, entry, remove = false) {
  const data = readJsonOrEmpty(filePath);
  const current = (data[topKey] && typeof data[topKey] === 'object' && !Array.isArray(data[topKey]))
    ? { ...data[topKey] }
    : {};
  if (remove) {
    delete current[SERVER_NAME];
  } else {
    current[SERVER_NAME] = entry;
  }
  data[topKey] = current;
  writeJsonAtomic(filePath, data);
  return filePath;
}

function escapeTomlString(str) {
  return `"${String(str).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function removeTomlSections(tomlText, prefixes) {
  const lines = tomlText.split(/\r?\n/);
  const out = [];
  let skipping = false;
  for (const line of lines) {
    const trimmed = line.trim();
    const headerMatch = trimmed.match(/^\[\[?\s*([^\]#]+?)\s*\]\]?(?:\s*#.*)?$/);
    if (headerMatch) {
      const name = headerMatch[1].trim();
      skipping = prefixes.some((p) => name === p || name.startsWith(`${p}.`));
      if (skipping) continue;
    }
    if (!skipping) out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd();
}

function upsertCodexToml(filePath, { command, args, env }, remove = false) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
  const cleaned = removeTomlSections(existing, [`mcp_servers.${SERVER_NAME}`, `mcp_servers."${SERVER_NAME}"`]);

  if (remove) {
    fs.writeFileSync(filePath, cleaned ? `${cleaned}\n` : '', { mode: 0o600 });
    return filePath;
  }

  const block = [
    `[mcp_servers.${SERVER_NAME}]`,
    `command = ${escapeTomlString(command)}`,
    `args = [${args.map(escapeTomlString).join(', ')}]`,
    '',
    `[mcp_servers.${SERVER_NAME}.env]`,
    ...Object.entries(env).map(([k, v]) => `${k} = ${escapeTomlString(v)}`),
  ].join('\n');

  const next = cleaned ? `${cleaned}\n\n${block}\n` : `${block}\n`;
  fs.writeFileSync(filePath, next, { mode: 0o600 });
  return filePath;
}

export function registerAllProviders({
  homeDir = process.env.HOME || '/var/lib/mintcli',
  agyHomeDir = process.env.AGY_HOME || '/var/lib/mintcli/antigravity-home',
  nodePath = process.execPath,
  mcpScriptPath = path.join(HERE, 'mcp-server.mjs'),
  dataDir = path.join(homeDir, '.mintcli', 'plugin-data', 'local-pc'),
  remove = false,
} = {}) {
  const env = { LOCAL_PC_DATA: dataDir };
  const results = [];

  // 1. Claude (~/.claude.json)
  const claudeFile = path.join(homeDir, '.claude.json');
  upsertJsonServer(claudeFile, 'mcpServers', { type: 'stdio', command: nodePath, args: [mcpScriptPath], env }, remove);
  results.push({ provider: 'claude', file: claudeFile });

  // 2. Cursor (~/.cursor/mcp.json)
  const cursorFile = path.join(homeDir, '.cursor', 'mcp.json');
  upsertJsonServer(cursorFile, 'mcpServers', { command: nodePath, args: [mcpScriptPath], env }, remove);
  results.push({ provider: 'cursor', file: cursorFile });

  // 3. OpenCode (~/.config/opencode/opencode.jsonc or opencode.json)
  const opencodeDir = path.join(homeDir, '.config', 'opencode');
  const opencodeJsonc = path.join(opencodeDir, 'opencode.jsonc');
  const opencodeJson = path.join(opencodeDir, 'opencode.json');
  const opencodeFile = fs.existsSync(opencodeJsonc) ? opencodeJsonc : opencodeJson;
  upsertJsonServer(opencodeFile, 'mcp', {
    type: 'local',
    command: [nodePath, mcpScriptPath],
    enabled: true,
    environment: env,
  }, remove);
  results.push({ provider: 'opencode', file: opencodeFile });

  // 4. Codex (~/.codex/config.toml)
  const codexFile = path.join(homeDir, '.codex', 'config.toml');
  upsertCodexToml(codexFile, { command: nodePath, args: [mcpScriptPath], env }, remove);
  results.push({ provider: 'codex', file: codexFile });

  // 5. Antigravity (AGY_HOME/.gemini/config/mcp_config.json)
  if (agyHomeDir && fs.existsSync(agyHomeDir)) {
    const agyFile = path.join(agyHomeDir, '.gemini', 'config', 'mcp_config.json');
    upsertJsonServer(agyFile, 'mcpServers', { command: nodePath, args: [mcpScriptPath], env }, remove);
    results.push({ provider: 'antigravity', file: agyFile });
  }

  return results;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const remove = process.argv.includes('--remove');
  const res = registerAllProviders({ remove });
  console.log(JSON.stringify({ ok: true, action: remove ? 'removed' : 'registered', results: res }, null, 2));
}
