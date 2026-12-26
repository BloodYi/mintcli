import diagnosticsChannel from 'node:diagnostics_channel';
import { accessSync, constants } from 'node:fs';
import path from 'node:path';

import * as pty from 'node-pty';

//----------------- TERMINALS ------------

/**
 * Announces a terminal, as Node.js announces a child process on its own channel `child_process`.
 * The task isolation listens to both, to move what was started out of the server's memory group.
 */
export const terminalStarted = diagnosticsChannel.channel('mintcli:terminal-started');

// The shell receives all arguments positionally. It exits on a failed move before starting the task.
let membership: string | undefined;
const enter = 'set -e; echo 1000 > /proc/self/oom_score_adj; echo 0 > "$1"; shift; exec "$@"';

type Launch = { file: string; args: string[]; cwd?: string; envPairs?: string[]; uid?: number; gid?: number };
function wrapTask(message: unknown): void {
  const { options } = message as { options: Launch };
  if (!membership || !options?.file || options.uid != null || options.gid != null ||
      options.args?.[0] !== options.file || path.basename(options.file) === 'systemd-run') return;
  // Preserve native spawn errors when the program is missing. The normalizer may pass a Buffer cwd.
  if (options.cwd && typeof options.cwd !== 'string') return;
  const search = options.envPairs?.find(pair => pair.startsWith('PATH='))?.slice(5) ?? '/usr/bin:/bin';
  const dirs = options.file.includes('/') ? [''] : search.split(':');
  if (!dirs.some(dir => {
    try {
      accessSync(path.resolve(options.cwd || '.', dir, options.file), constants.X_OK);
      return true;
    } catch { return false; }
  })) return;
  options.args = ['/bin/sh', '-c', enter, 'mintcli-task', membership, ...options.args];
  options.file = '/bin/sh';
}

/** The spawn start channel runs after Node normalizes shell commands and before libuv creates the child. */
export function isolateLaunches(group: string): () => void {
  membership = group;
  const channel = diagnosticsChannel.tracingChannel('child_process.spawn').start;
  channel.subscribe(wrapTask);
  return () => {
    channel.unsubscribe(wrapTask);
    membership = undefined;
  };
}

/**
 * Opens a terminal. Everything that needs one uses this instead of `pty.spawn`, because node-pty tells
 * nobody about the processes it starts. It is not in `utils.ts`, which would then load node-pty, a compiled
 * package, for everybody.
 *
 * Used by the terminal in the browser, the Claude accounts (login and `/usage`) and the CLI logins.
 */
export const spawnTerminal: typeof pty.spawn = (file, args, options) => {
  const terminal = membership && Array.isArray(args) && path.basename(file) !== 'systemd-run'
    ? pty.spawn('/bin/sh', ['-c', enter, 'mintcli-task', membership, file, ...args], options)
    : pty.spawn(file, args, options);
  terminalStarted.publish({ pid: terminal.pid });
  return terminal;
};
