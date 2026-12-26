import diagnosticsChannel from 'node:diagnostics_channel';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import { isolateLaunches, terminalStarted } from '@/shared/terminal.js';
import { readErrorMessage } from '@/shared/utils.js';

type TaskIsolationOptions = {
  /** The limit for all tasks together, as cgroups write it: `10240M`. */
  memoryMax?: string;
  cgroupRoot?: string;
  procRoot?: string;
};

/** The group systemd starts the server in, and the one the server makes next to it. */
const SERVER_GROUP = 'main';
const TASK_GROUP = 'tasks';
/**
 * When memory runs out, the kernel stops the process with the most points first: the memory it uses, plus
 * this many thousandths of all there is. Prefer killing a task under pressure at the shared limit.
 */
const TASK_OOM_SCORE = '1000';
/** Everything the server starts is announced and moved at once. This is for whatever slipped through. */
const SWEEP_INTERVAL_MS = 5_000;

/**
 * Moves every process that the server started out of the server's group. A process can start another one
 * before it is moved, which then stays behind, so this looks again until it finds nothing new.
 */
async function moveTasks(unit: string, procRoot: string, onProblem: (error: unknown) => void): Promise<void> {
  const seen = new Set(['', String(process.pid)]);
  for (;;) {
    const listed = await fs.readFile(path.join(unit, SERVER_GROUP, 'cgroup.procs'), 'utf8');
    const found = listed.split('\n').filter(pid => !seen.has(pid));
    if (found.length === 0) return;
    const names = await Promise.all(found.map(pid => (
      fs.readFile(path.join(procRoot, pid, 'comm'), 'utf8').catch(() => '')
    )));
    for (const [index, pid] of found.entries()) {
      seen.add(pid);
      await fs.writeFile(path.join(procRoot, pid, 'oom_score_adj'), TASK_OOM_SCORE).catch(onProblem);
      // This one has systemd move it to a group of its own, and must not be taken out of that again.
      if (names[index].trim() === 'systemd-run') continue;
      await fs.writeFile(path.join(unit, TASK_GROUP, 'cgroup.procs'), pid).catch(onProblem);
    }
  }
}

/**
 * Gives the processes this server starts (the CLIs, their tools, terminals) a memory group of their own.
 * They used to share one limit with the server, so a task that used it up could take the server down too.
 * Now such a task is stopped at its own, lower limit, and before the server if the shared one is reached.
 *
 * Normal launches join the group before exec. The sweep covers other launchers and older Node versions.
 *
 * It needs the setup in docs/systemd: the service's group is delegated to the server, which runs in its
 * `main` group, and MINTCLI_TASK_MEMORY_MAX holds the limit. Anywhere else it does nothing.
 *
 * Used by the server entrypoint, before anything is started. Returns a function that ends it, or null when
 * the tasks stay where they are.
 */
export async function startTaskIsolation(options: TaskIsolationOptions = {}): Promise<(() => void) | null> {
  const memoryMax = options.memoryMax ?? process.env.MINTCLI_TASK_MEMORY_MAX;
  const procRoot = options.procRoot ?? '/proc';
  if (!memoryMax || process.platform !== 'linux') return null;

  let unit: string;
  try {
    const own = /^0::(\/.+)$/m.exec(await fs.readFile(path.join(procRoot, 'self/cgroup'), 'utf8'))?.[1];
    if (!own || path.basename(own) !== SERVER_GROUP) throw new Error(`the server runs in ${own ?? 'no group'}`);
    unit = path.join(options.cgroupRoot ?? '/sys/fs/cgroup', path.dirname(own));
    await fs.writeFile(path.join(unit, 'cgroup.subtree_control'), '+memory +pids');
    await fs.mkdir(path.join(unit, TASK_GROUP), { recursive: true });
    await fs.writeFile(path.join(unit, TASK_GROUP, 'memory.max'), memoryMax);
  } catch (error) {
    console.warn('[WARN] Tasks share the memory limit of the server:', readErrorMessage(error));
    return null;
  }

  const reported = new Set<string>();
  const onProblem = (error: unknown): void => {
    const code = (error as NodeJS.ErrnoException)?.code ?? '';
    // It ended after the list was read. Anything else would come back with every process, so once is enough.
    if (code === 'ENOENT' || code === 'ESRCH' || reported.has(code)) return;
    reported.add(code);
    console.warn('[WARN] A task shares the memory limit of the server:', readErrorMessage(error));
  };

  const restore = !options.procRoot && !options.cgroupRoot
    ? isolateLaunches(path.join(unit, TASK_GROUP, 'cgroup.procs')) : undefined;
  let sweeping = false;
  let sweepAgain = false;
  const sweep = async (): Promise<void> => {
    if (sweeping) {
      sweepAgain = true;
      return;
    }
    sweeping = true;
    do {
      sweepAgain = false;
      await moveTasks(unit, procRoot, onProblem).catch(onProblem);
    } while (sweepAgain);
    sweeping = false;
  };

  // Node publishes the first one just before the process exists.
  const announcements = ['child_process', terminalStarted.name];
  const onStart = () => { setImmediate(() => void sweep()); };
  for (const channel of announcements) diagnosticsChannel.subscribe(channel, onStart);
  const timer = setInterval(() => void sweep(), SWEEP_INTERVAL_MS);
  timer.unref();
  await sweep();
  return () => {
    for (const channel of announcements) diagnosticsChannel.unsubscribe(channel, onStart);
    restore?.();
    clearInterval(timer);
  };
}
