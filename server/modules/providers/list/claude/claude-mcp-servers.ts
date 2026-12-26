import { readFile, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { AnyRecord } from '@/shared/types.js';
import { readObjectRecord, readTaskmasterTasks } from '@/shared/utils.js';

/** A document TaskMaster can make tasks from. Its own examples are in `templates`, not in `docs`. */
const PRD_FILE_PATTERN = /\.(?:md|txt)$/i;

/** TaskMaster's own programs. */
const TASKMASTER_PROGRAM = /^task-master(?:-ai|-mcp)?$/i;

/** Its npm package, with or without a version: `task-master-ai@latest`. */
const TASKMASTER_PACKAGE = /^task-master-ai(?:@[^\\/]*)?$/i;

/** A file of that package: `/usr/lib/node_modules/task-master-ai/dist/mcp-server.js`. */
const TASKMASTER_FILE = /[\\/]node_modules[\\/]task-master-ai[\\/]/i;

/** Programs that start an npm package, and the subcommand that some of them need for it. */
const PACKAGE_RUNNERS = new Map<string, RegExp | null>([
  ['npx', null], ['pnpx', null], ['bunx', null],
  ['npm', /^(?:exec|x)$/], ['pnpm', /^(?:dlx|exec)$/], ['yarn', /^(?:dlx|exec)$/], ['bun', /^x$/],
]);

/** Options that take the next word as their value, so that this is not what is started. */
const RUNNER_OPTION_WITH_VALUE = /^(?:--registry|--cache|--prefix|--userconfig|--workspace|-w)$/;
const NODE_OPTION_WITH_VALUE = /^(?:-r|--require|--import|--loader|--experimental-loader|-C|--conditions|--env-file)$/;

/** `C:\nodejs\npx.cmd` is `npx`. */
const programName = (command: string): string => (
  (command.split(/[\\/]/).pop() ?? '').replace(/\.(?:cmd|exe|ps1)$/i, '').toLowerCase()
);

/** `npx [options] <package> …`, or `npx [options] --package <package> <program> …` */
function runsTaskmasterPackage(words: string[], subcommand: RegExp | null): boolean {
  let isInstalled = false;
  let awaited = subcommand;
  for (let index = 0; index < words.length; index += 1) {
    const [, option, value] = /^(-p|--package)(?:=(.*))?$/.exec(words[index]) ?? [];
    if (option) isInstalled ||= TASKMASTER_PACKAGE.test(value ?? words[index += 1] ?? '');
    else if (RUNNER_OPTION_WITH_VALUE.test(words[index])) index += 1;
    else if (words[index].startsWith('-')) continue;
    else if (!awaited) return TASKMASTER_PACKAGE.test(words[index]) || (isInstalled && TASKMASTER_PROGRAM.test(words[index]));
    else if (awaited.test(words[index])) awaited = null;
    else return false;
  }
  return false;
}

/** `node [options] <script> …` */
function runsTaskmasterScript(words: string[]): boolean {
  for (let index = 0; index < words.length; index += 1) {
    // What follows is code, and no script any more.
    if (/^(?:-e|--eval|-p|--print)$/.test(words[index])) return false;
    if (NODE_OPTION_WITH_VALUE.test(words[index])) index += 1;
    else if (!words[index].startsWith('-')) {
      return TASKMASTER_FILE.test(words[index]) || TASKMASTER_PROGRAM.test(programName(words[index]));
    }
  }
  return false;
}

/**
 * Whether a server is TaskMaster for certain: by its name, or because TaskMaster is what its command starts.
 * Only the words that say what is started count. The ones after them are for the program, and someone else's
 * server must never be left out because it is given a folder or a project with TaskMaster's name. TaskMaster
 * behind a script of the user's own is not recognized, and simply starts every time, as it always did.
 */
function isTaskmaster(name: string, entry: unknown): boolean {
  if (name === 'task-master-ai') return true;
  const server = readObjectRecord(entry);
  if (typeof server?.command !== 'string') return false;
  let words = [server.command, ...(Array.isArray(server.args) ? server.args : []).map(String)];
  // On Windows, scripts such as npx are started with `cmd /c`.
  if (programName(words[0]) === 'cmd') words = words.slice(words.findIndex(word => /^\/c$/i.test(word)) + 1);

  const program = programName(words.shift() ?? '');
  if (TASKMASTER_PROGRAM.test(program)) return true;
  const subcommand = PACKAGE_RUNNERS.get(program);
  if (subcommand !== undefined && runsTaskmasterPackage(words, subcommand)) return true;
  return (program === 'node' || program === 'bun') && runsTaskmasterScript(words[0] === 'run' ? words.slice(1) : words);
}

const isMissing = (error: unknown): boolean => (
  ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException)?.code ?? '')
);

/** Whether a `.taskmaster` folder has tasks, or a PRD to make them from. */
async function hasTaskmasterWork(folder: string): Promise<boolean> {
  try {
    const tasks = await readFile(path.join(folder, 'tasks', 'tasks.json'), 'utf8');
    if (readTaskmasterTasks(JSON.parse(tasks)).length > 0) return true;
  } catch (error) {
    // A file that is there but cannot be read may need TaskMaster to repair it.
    if (!isMissing(error)) return true;
  }
  try {
    return (await readdir(path.join(folder, 'docs'))).some(name => PRD_FILE_PATTERN.test(name));
  } catch (error) {
    return !isMissing(error);
  }
}

/** Whether the folder a turn runs in, or one above it, is a project that uses TaskMaster. */
async function usesTaskmaster(cwd: string): Promise<boolean> {
  for (let folder = path.resolve(cwd); ; folder = path.dirname(folder)) {
    if (await hasTaskmasterWork(path.join(folder, '.taskmaster'))) return true;
    if (path.dirname(folder) === folder) return false;
  }
}

/**
 * Leaves TaskMaster out of the servers every project gets, unless this project uses it.
 *
 * The CLI starts all its servers for every message and waits for them. TaskMaster takes
 * about two seconds and 370 MB, for tools that do nothing without its tasks.
 */
async function withoutIdleTaskmaster(servers: AnyRecord, cwd: string): Promise<AnyRecord> {
  const names = Object.keys(servers).filter(name => isTaskmaster(name, servers[name]));
  if (names.length === 0 || await usesTaskmaster(cwd)) return servers;
  return Object.fromEntries(Object.entries(servers).filter(([name]) => !names.includes(name)));
}

/** The servers in `~/.claude.json` that apply to a folder. Only reads the file, which belongs to the user. */
async function readUserMcpServers(cwd: string | undefined): Promise<AnyRecord> {
  let config: AnyRecord | null;
  try {
    config = readObjectRecord(JSON.parse(await readFile(path.join(os.homedir(), '.claude.json'), 'utf8')));
  } catch (error) {
    if (!isMissing(error)) console.error('Failed to read ~/.claude.json:', (error as Error).message);
    return {};
  }

  const servers = await withoutIdleTaskmaster(readObjectRecord(config?.mcpServers) ?? {}, cwd ?? process.cwd());
  if (!cwd) return servers;
  // Add/override with local-scope servers. The MCP settings page and the CLI keep them under
  // `projects[<path>]`; `claudeProjects` is only read for configs written by older builds.
  // Someone chose these for this very project, so TaskMaster stays when it is among them.
  return [config?.claudeProjects, config?.projects].reduce<AnyRecord>((merged, projects) => ({
    ...merged,
    ...readObjectRecord(readObjectRecord(readObjectRecord(projects)?.[cwd])?.mcpServers),
  }), servers);
}

/**
 * The MCP servers one turn starts with: the user's own, then those mintcli adds for the
 * session, which replace the user's when the names match. Null when there are none.
 *
 * Used by the Claude runtime provider to build the SDK options of each turn.
 */
export async function resolveClaudeMcpServers(
  cwd: string | undefined,
  sessionServers: AnyRecord | null,
): Promise<AnyRecord | null> {
  const servers = await readUserMcpServers(cwd);
  // The session's own browser server replaces the ones registered globally under older names.
  if (sessionServers && 'mintcli-browser' in sessionServers) {
    delete servers['cloudcli-browser'];
    delete servers['cloudcli-browser-use'];
  }
  const all = { ...servers, ...sessionServers };
  return Object.keys(all).length > 0 ? all : null;
}
