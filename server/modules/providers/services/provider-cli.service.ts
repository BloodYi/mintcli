import spawn from 'cross-spawn';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Agent, fetch as undiciFetch } from 'undici';

import { antigravityBridge } from '@/modules/antigravity/index.js';
import { egressEnvironment, egressFetch } from '@/modules/egress/index.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import { resolveBundledClaudeExecutablePath, resolveClaudeCodeExecutablePath } from '@/shared/claude-cli-path.js';
import type { IProvider } from '@/shared/interfaces.js';
import type { CliVersionProbe, LLMProvider } from '@/shared/types.js';
import { AppError, IS_PLATFORM, stripAnsiSequences, findApplicationRoot } from '@/shared/utils.js';

/** How long the registry's answer is reused before it is asked again. */
const LATEST_VERSION_TTL_MS = 60 * 60 * 1000;
/** A failed lookup is retried sooner, but not on every settings page view of an offline server. */
const LATEST_VERSION_FAILURE_TTL_MS = 5 * 60 * 1000;
/** The registry gets this long; past it the settings page shows the installed version alone. */
const LATEST_VERSION_TIMEOUT_MS = 4000;
const NPM_REGISTRY_URL = 'https://registry.npmjs.org';

/** One update run may take this long: `claude update` downloads a ~250 MB binary. */
const UPDATE_TIMEOUT_MS = 10 * 60 * 1000;
/** After SIGTERM on timeout, the updater gets this long to exit before SIGKILL. */
const UPDATE_KILL_GRACE_MS = 10_000;
/** Only the tail of the updater's output is returned; that is where its result and errors are. */
const UPDATE_OUTPUT_LIMIT = 20_000;
/** Raw output kept while the updater runs; spinner and progress-bar redraws shrink a lot once collapsed. */
const UPDATE_RAW_OUTPUT_LIMIT = 256_000;

// How the updaters word a write they were refused: npm and Node print EACCES or
// EPERM, `claude update` says "Insufficient permissions", and `opencode upgrade`
// only passes on npm's exit code, which is 243 (errno -13, EACCES).
const PERMISSION_DENIED_PATTERN = /\bEACCES\b|\bEPERM\b|permission denied|insufficient permissions|exit code 243\b/i;
const FAILURE_PATTERN = /\bfailed\b/i;
const RELEASE_VERSION_PATTERN = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

type CliUpdater = {
  /** The CLI chats run, or undefined when they run a binary that ships inside mintcli's dependencies. */
  resolveCommand: () => string | undefined;
  /** Arguments that make the CLI update itself. */
  args: string[];
  /** The npm package whose `latest` dist-tag is the newest release, or null when the CLI is not on npm. */
  npmPackage: string | null;
};

// Each CLI updates itself with its own updater. That updater knows how it was
// installed (npm, a native installer, Homebrew, ...), which a blanket
// `npm install -g` does not: on a native or Homebrew install it would add a
// second copy that PATH may not even pick. Codex is absent on purpose: chats
// use a separate managed install when enabled; otherwise Codex remains bundled.
const CLI_UPDATERS: Partial<Record<LLMProvider, CliUpdater>> = {
  claude: {
    // undefined only on Windows when no CLI resolves: the SDK then runs its bundled binary.
    resolveCommand: () => resolveClaudeCodeExecutablePath(process.env.CLAUDE_CLI_PATH),
    args: ['update'],
    npmPackage: '@anthropic-ai/claude-code',
  },
  cursor: {
    // cursor-agent is distributed by Cursor's installer only, so there is no registry to compare with.
    resolveCommand: () => 'cursor-agent',
    args: ['update'],
    npmPackage: null,
  },
  opencode: {
    resolveCommand: () => 'opencode',
    args: ['upgrade'],
    npmPackage: 'opencode-ai',
  },
};

/** Why the settings page offers no update: the CLI ships with mintcli, or the hosting platform manages the CLIs. */
type CliUpdateUnavailableReason = 'bundled' | 'platform';

/** Why an update run went wrong, as read from its exit code and output. */
type CliUpdateFailure = 'permission_denied' | 'timed_out' | 'failed';

type ProviderCliUpdateResult = {
  provider: LLMProvider;
  command: string;
  /** null when the updater could not be started or was stopped by the timeout. */
  exitCode: number | null;
  output: string;
  previousVersion: string | null;
  installedVersion: string | null;
  /** null when neither the exit code nor the output reports a failure. */
  failure: CliUpdateFailure | null;
};

type ProviderAcpStatus = {
  available: boolean;
  protocolVersion: number | null;
  serverName: string | null;
  serverVersion: string | null;
  supportsSystemPromptAppend: boolean;
};

type ProviderCliStatus = {
  provider: LLMProvider;
  installed: boolean;
  installedVersion: string | null;
  /** Latest official release, or null when the release lookup is unavailable. */
  latestVersion: string | null;
  updateAvailable: boolean;
  /** What the update action runs, e.g. `claude update`; null when it is unavailable. */
  updateCommand: string | null;
  updateUnavailableReason: CliUpdateUnavailableReason | null;
  /**
   * Whether an update run is going on right now. An update outlives the page
   * that started it (another agent tab, a closed Settings dialog, a proxy that
   * gave up on the long request), so a page that sees this polls until it
   * turns false and then shows `lastUpdate`.
   */
  updateInProgress: boolean;
  /** The most recent finished update run since the server started, or null. */
  lastUpdate: ProviderCliUpdateResult | null;
  /** Official native ACP handshake info (Antigravity only). */
  acp?: ProviderAcpStatus | null;
};

/** An update run that has passed its checks and started the updater. */
type UpdateInProgress = {
  /** What `--version` reported just before the updater started; the status reports it while the run lasts. */
  before: CliVersionProbe;
  result: Promise<ProviderCliUpdateResult>;
};

type UpdaterRun = {
  exitCode: number | null;
  output: string;
  spawnErrorCode: string | null;
  timedOut: boolean;
};

type RunUpdaterOptions = {
  timeoutMs: number;
  killGraceMs: number;
  env: Record<string, string>;
};

type ProviderCliServiceDependencies = {
  resolveProvider(provider: string): IProvider;
  /** Providers with a chat run, background work or a busy Claude CLI session right now. */
  listBusyProviders(): Promise<LLMProvider[]>;
  fetch: typeof fetch;
  /** Resolves the environment passed to CLI updaters so they follow the provider's egress configuration. */
  resolveUpdaterEnv(provider: LLMProvider): Record<string, string>;
  platformMode: boolean;
  /** Enable isolated installations; native updater behavior remains available for unmanaged hosts. */
  managedUpdates: boolean;
  now(): number;
  latestVersionTimeoutMs: number;
  updateTimeoutMs: number;
  updateKillGraceMs: number;
  probeAntigravityAcp(refresh: boolean): Promise<ProviderAcpStatus | null>;
};

const directReleaseAgent = new Agent();

async function fetchPublicReleaseMetadata(
  provider: LLMProvider,
  url: string,
  timeoutMs: number,
  customFetch?: typeof fetch,
): Promise<Response> {
  const headers = { accept: 'application/json' };
  if (customFetch) {
    return customFetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  }
  const providerFetch = egressFetch(provider);
  try {
    const response = await providerFetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    if (response.ok) return response;
    throw new Error(`Release lookup returned HTTP ${response.status}`);
  } catch (error) {
    const env = egressEnvironment(provider, process.env);
    const usedProxy = env.MINTCLI_SELECTED_EGRESS_PORT !== '0'
      && Boolean(env.MINTCLI_SELECTED_EGRESS_PORT || process.env.HTTPS_PROXY || process.env.https_proxy || process.env.ALL_PROXY || process.env.all_proxy);
    if (!usedProxy) {
      throw error;
    }
    // Only public release metadata uses this direct fallback when a configured proxy is unavailable.
    return undiciFetch(url, {
      dispatcher: directReleaseAgent,
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    }) as unknown as Promise<Response>;
  }
}

async function defaultProbeAntigravityAcp(refresh: boolean): Promise<ProviderAcpStatus | null> {
  try {
    const response = await antigravityBridge.request('GET', refresh ? '/api/acp-info?refresh=1' : '/api/acp-info');
    if (!response.ok) return null;
    const body = (await response.json()) as { acp?: Record<string, unknown> } | null;
    const raw = body?.acp;
    if (!raw || typeof raw !== 'object') return null;
    return {
      available: raw.available === true,
      protocolVersion: typeof raw.protocolVersion === 'number' ? raw.protocolVersion : null,
      serverName: typeof raw.serverName === 'string' && raw.serverName ? raw.serverName : null,
      serverVersion: typeof raw.serverVersion === 'string' && raw.serverVersion ? raw.serverVersion : null,
      supportsSystemPromptAppend: raw.supportsSystemPromptAppend === true,
    };
  } catch {
    return null;
  }
}

const defaultDependencies: ProviderCliServiceDependencies = {
  resolveProvider: (provider) => providerRegistry.resolveProvider(provider),
  listBusyProviders: async () => (await sessionsService.listRunningSessions()).map((session) => session.provider),
  fetch: (input, init) => fetch(input, init),
  resolveUpdaterEnv: (provider) => ({ ...egressEnvironment(provider, process.env), NO_COLOR: '1' }),
  platformMode: IS_PLATFORM,
  managedUpdates: process.env.MINTCLI_MANAGED_CLIS === '1' && ['linux', 'darwin'].includes(process.platform),
  now: () => Date.now(),
  latestVersionTimeoutMs: LATEST_VERSION_TIMEOUT_MS,
  updateTimeoutMs: UPDATE_TIMEOUT_MS,
  updateKillGraceMs: UPDATE_KILL_GRACE_MS,
  probeAntigravityAcp: defaultProbeAntigravityAcp,
};

/**
 * Whether `candidate` is a later release than `current`. Both are
 * `major.minor.patch` with an optional prerelease; a release outranks its own
 * prereleases. Anything else (a date-based or unparsable version) compares as
 * not newer, so no update is ever advertised on a guess.
 */
function isNewerVersion(candidate: string, current: string): boolean {
  const next = RELEASE_VERSION_PATTERN.exec(candidate);
  const installed = RELEASE_VERSION_PATTERN.exec(current);
  if (!next || !installed) {
    return false;
  }

  for (let index = 1; index <= 3; index += 1) {
    const difference = Number(next[index]) - Number(installed[index]);
    if (difference !== 0) {
      return difference > 0;
    }
  }

  return !next[4] && Boolean(installed[4]);
}

/** Renders the updater as a user would type it, for display only; it is spawned without a shell. */
function formatCommand(command: string, args: string[]): string {
  const quote = (part: string) => (/[\s"']/.test(part) ? `"${part.replace(/"/g, '\\"')}"` : part);
  return [command, ...args].map(quote).join(' ');
}

function getProviderLabel(provider: LLMProvider): string {
  const labels: Record<LLMProvider, string> = {
    claude: 'Claude Code',
    codex: 'Codex',
    cursor: 'Cursor CLI',
    opencode: 'OpenCode',
    antigravity: 'Antigravity',
  };
  return labels[provider];
}

/**
 * Turns what an updater drew for a terminal into plain lines. Spinners and
 * progress bars redraw one line with `\r` or a cursor-to-column sequence
 * (`opencode upgrade` sends `ESC[999D` for every frame), so only the last
 * non-empty state of each line is kept before the escapes are stripped.
 */
function toPlainOutput(raw: string): string {
  const lines = stripAnsiSequences(raw.replace(/\u001B\[\d*[DG]/g, '\r'))
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.split('\r').filter((state) => state.trim()).pop() ?? '');
  return lines.join('\n').trim().slice(-UPDATE_OUTPUT_LIMIT);
}

/**
 * Runs one updater to completion and keeps the tail of its combined output.
 * No shell is involved: the command is the configured CLI and the arguments
 * are fixed per provider. On POSIX the updater gets its own process group so
 * a timeout also stops the npm or download child it started.
 */
function runUpdater(command: string, args: string[], options: RunUpdaterOptions): Promise<UpdaterRun> {
  return new Promise((resolve) => {
    let output = '';
    let timedOut = false;
    let settled = false;
    const timers: NodeJS.Timeout[] = [];

    const later = (delayMs: number, callback: () => void) => {
      const timer = setTimeout(callback, delayMs);
      timer.unref?.();
      timers.push(timer);
    };

    const finish = (result: Omit<UpdaterRun, 'output' | 'timedOut'>) => {
      if (settled) {
        return;
      }
      settled = true;
      timers.forEach((timer) => clearTimeout(timer));
      resolve({ ...result, output: toPlainOutput(output), timedOut });
    };

    const child = spawn(command, args, {
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });

    const signalUpdater = (signal: NodeJS.Signals) => {
      try {
        if (process.platform !== 'win32' && child.pid) {
          process.kill(-child.pid, signal);
        } else {
          child.kill(signal);
        }
      } catch {
        // Already gone.
      }
    };

    later(options.timeoutMs, () => {
      timedOut = true;
      signalUpdater('SIGTERM');
      later(options.killGraceMs, () => {
        signalUpdater('SIGKILL');
        // A process that left the group can keep the pipes open; stop waiting for it.
        later(2000, () => finish({ exitCode: null, spawnErrorCode: null }));
      });
    });

    // Decoded per stream, so a multi-byte character split across chunks survives.
    for (const stream of [child.stdout, child.stderr]) {
      stream?.setEncoding('utf8');
      stream?.on('data', (chunk: string) => {
        output = (output + chunk).slice(-UPDATE_RAW_OUTPUT_LIMIT);
      });
    }
    child.on('error', (error: NodeJS.ErrnoException) => {
      finish({ exitCode: null, spawnErrorCode: error.code ?? 'UNKNOWN' });
    });
    // 'close' waits for the pipes as well, so the last output is in. A
    // background process the updater left running could hold them open
    // forever, so its exit code is used after a short grace period.
    child.on('exit', (code) => {
      later(2000, () => finish({ exitCode: timedOut ? null : code, spawnErrorCode: null }));
    });
    child.on('close', (code) => {
      finish({ exitCode: timedOut ? null : code, spawnErrorCode: null });
    });
  });
}

/**
 * Classifies a finished update run. Exit codes alone are not enough:
 * `opencode upgrade` prints "Upgrade failed" and still exits 0, so a run that
 * left the version unchanged is also checked for a failure in its output.
 */
function classifyUpdateFailure(
  run: UpdaterRun,
  previousVersion: string | null,
  installedVersion: string | null,
): CliUpdateFailure | null {
  if (run.spawnErrorCode) {
    return run.spawnErrorCode === 'EACCES' || run.spawnErrorCode === 'EPERM' ? 'permission_denied' : 'failed';
  }
  if (run.timedOut) {
    return 'timed_out';
  }
  const permissionDenied = PERMISSION_DENIED_PATTERN.test(run.output);
  if (run.exitCode !== 0) {
    return permissionDenied ? 'permission_denied' : 'failed';
  }
  if (previousVersion === installedVersion) {
    if (permissionDenied) {
      return 'permission_denied';
    }
    if (FAILURE_PATTERN.test(run.output)) {
      return 'failed';
    }
  }
  return null;
}

/**
 * Creates the service behind Settings -> Agents -> Account's CLI version row:
 * the installed version, the newest release on npm, and the update action.
 * Exported so tests can swap the registry, the busy-session lookup and the
 * platform flag.
 */
export function createProviderCliService(dependencyOverrides: Partial<ProviderCliServiceDependencies> = {}) {
  const dependencies = { ...defaultDependencies, ...dependencyOverrides };
  const latestVersionCache = new Map<string, { version: string | null; expiresAt: number }>();
  const latestVersionLookups = new Map<string, Promise<string | null>>();
  const updatesInProgress = new Map<LLMProvider, UpdateInProgress>();
  const lastUpdateResults = new Map<LLMProvider, ProviderCliUpdateResult>();

  const fetchLatestVersion = async (provider: LLMProvider, npmPackage: string): Promise<string | null> => {
    const source = npmPackage === 'cursor' ? 'https://cursor.com/install'
      : npmPackage === 'antigravity' ? `https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/${process.platform === 'darwin' ? 'darwin' : 'linux'}_${process.arch === 'x64' ? 'amd64' : process.arch}.json`
      : `${NPM_REGISTRY_URL}/${npmPackage.replace('/', '%2F')}/latest`;
    const response = await fetchPublicReleaseMetadata(
      provider,
      source,
      dependencies.latestVersionTimeoutMs,
      dependencyOverrides.fetch,
    );
    if (!response.ok) {
      return null;
    }
    if (npmPackage === 'cursor') {
      return (await response.text()).match(/downloads\.cursor\.com\/lab\/([\w.-]+)\//)?.[1] ?? null;
    }
    const manifest = (await response.json()) as { version?: unknown } | null;
    const version = typeof manifest?.version === 'string' ? manifest.version : null;
    return version && RELEASE_VERSION_PATTERN.test(version) ? version : null;
  };

  /** Never throws: an unreachable registry only means no "update available" hint. */
  const getLatestVersion = (provider: LLMProvider, npmPackage: string, refresh = false): Promise<string | null> => {
    if (refresh) latestVersionCache.delete(npmPackage);
    const cached = latestVersionCache.get(npmPackage);
    if (cached && cached.expiresAt > dependencies.now()) {
      return Promise.resolve(cached.version);
    }

    // Concurrent page loads share one request instead of each asking the registry.
    let lookup = latestVersionLookups.get(npmPackage);
    if (!lookup) {
      lookup = fetchLatestVersion(provider, npmPackage)
        .catch(() => null)
        .then((version) => {
          const ttl = version ? LATEST_VERSION_TTL_MS : LATEST_VERSION_FAILURE_TTL_MS;
          latestVersionCache.set(npmPackage, { version, expiresAt: dependencies.now() + ttl });
          return version;
        })
        .finally(() => latestVersionLookups.delete(npmPackage));
      latestVersionLookups.set(npmPackage, lookup);
    }
    return lookup;
  };

  const resolveUpdateCommand = (provider: LLMProvider): { command: string; args: string[] } | null => {
    if (dependencies.managedUpdates) {
      // Resolve from the package, never from the caller's working directory.
      const root = findApplicationRoot(path.dirname(fileURLToPath(import.meta.url)));
      const args = [path.join(root, 'scripts/update-provider-cli.mjs'), provider];
      if (process.env.MINTCLI_CLI_SYSTEMD === '1' && process.platform === 'linux') {
        // A scope inherits the gateway environment without putting proxy values
        // into the command. It also stays in the subprocess group killed by our timeout.
        return { command: 'systemd-run', args: ['--quiet', '--scope', '--slice=mintcli.slice', '--property=TasksMax=200', process.execPath, ...args] };
      }
      return { command: process.execPath, args };
    }
    const updater = CLI_UPDATERS[provider];
    const command = updater?.resolveCommand();
    // SDK binaries must stay paired with the SDK; `claude update` would change a dependency in place.
    if (provider === 'claude' && command === resolveBundledClaudeExecutablePath()) return null;
    return updater && command ? { command, args: updater.args } : null;
  };

  const runUpdate = async (
    provider: IProvider,
    update: { command: string; args: string[] },
    before: CliVersionProbe,
  ): Promise<ProviderCliUpdateResult> => {
    const run = await runUpdater(update.command, update.args, {
      timeoutMs: dependencies.updateTimeoutMs,
      killGraceMs: dependencies.updateKillGraceMs,
      env: dependencies.resolveUpdaterEnv(provider.id),
    });
    let { version: installedVersion } = await provider.auth.checkInstalled();
    if (provider.id === 'antigravity') {
      const refreshedAcp = await dependencies.probeAntigravityAcp(true).catch(() => null);
      if (!installedVersion && refreshedAcp?.serverVersion) {
        installedVersion = refreshedAcp.serverVersion;
      }
    }

    return {
      provider: provider.id,
      command: formatCommand(update.command, update.args),
      exitCode: run.exitCode,
      output: run.output,
      previousVersion: before.version,
      installedVersion,
      failure: classifyUpdateFailure(run, before.version, installedVersion),
    };
  };

  return {
    /**
     * Installed version, newest npm release, whether this server can update
     * the CLI, and whether an update of it is running.
     */
    async getCliStatus(providerName: LLMProvider, refresh = false): Promise<ProviderCliStatus> {
      const provider = dependencies.resolveProvider(providerName);
      // While an updater runs, the version from just before it is reported
      // instead of probed: a page that follows the run asks every few seconds,
      // and the updater may be replacing that binary right then.
      const running = updatesInProgress.get(provider.id);
      const lastUpdateAtStart = lastUpdateResults.get(provider.id);
      let { installed, version: installedVersion } = running?.before ?? await provider.auth.checkInstalled();
      const update = resolveUpdateCommand(provider.id);
      const updateUnavailableReason: CliUpdateUnavailableReason | null = dependencies.platformMode
        ? 'platform'
        : update ? null : 'bundled';

      // Bundled CLIs still need version checks: hiding them made outdated dependencies look current.
      const npmPackage = provider.id === 'codex' ? '@openai/codex'
        : dependencies.managedUpdates && ['cursor', 'antigravity'].includes(provider.id) ? provider.id : CLI_UPDATERS[provider.id]?.npmPackage;
      const [latestVersion, acp] = await Promise.all([
        installed && !dependencies.platformMode && npmPackage
          ? getLatestVersion(provider.id, npmPackage, refresh)
          : Promise.resolve(null),
        provider.id === 'antigravity' && installed && !running
          ? dependencies.probeAntigravityAcp(refresh).catch(() => null)
          : Promise.resolve(null),
      ]);
      if (provider.id === 'antigravity' && !installedVersion && acp?.serverVersion) {
        installedVersion = acp.serverVersion;
      }

      // Read after the probe and the registry lookup. A run that ended meanwhile
      // replaced the binary: the version from before it would sit next to that
      // run's result, so the CLI is probed once more. A run that started
      // meanwhile, and still goes on, reports its own starting version (still no
      // probe while a run is going on).
      const runAfterLookup = updatesInProgress.get(provider.id);
      if (runAfterLookup !== running || lastUpdateResults.get(provider.id) !== lastUpdateAtStart) {
        ({ installed, version: installedVersion } = runAfterLookup?.before ?? await provider.auth.checkInstalled());
      }

      return {
        provider: provider.id,
        installed,
        installedVersion,
        latestVersion,
        updateAvailable: Boolean(installedVersion && latestVersion && (provider.id === 'cursor'
          ? /^\d{4}\.\d{2}\.\d{2}-[\w]+$/.test(installedVersion) && latestVersion !== installedVersion && latestVersion.slice(0, 10) >= installedVersion.slice(0, 10)
          : isNewerVersion(latestVersion, installedVersion))),
        updateCommand: update && updateUnavailableReason === null ? formatCommand(update.command, update.args) : null,
        updateUnavailableReason,
        updateInProgress: updatesInProgress.has(provider.id),
        lastUpdate: lastUpdateResults.get(provider.id) ?? null,
        ...(acp ? { acp } : {}),
      };
    },

    /**
     * Runs the CLI's own updater and reports its output and the version after
     * it. A second request while one runs gets the same result instead of
     * starting another updater over the first.
     */
    async updateCli(providerName: LLMProvider): Promise<ProviderCliUpdateResult> {
      if (dependencies.platformMode) {
        throw new AppError('The hosting platform manages the CLIs on this server.', {
          code: 'PROVIDER_CLI_UPDATE_UNAVAILABLE',
          statusCode: 403,
        });
      }

      const provider = dependencies.resolveProvider(providerName);
      const update = resolveUpdateCommand(provider.id);
      if (!update) {
        throw new AppError(`${getProviderLabel(provider.id)} ships with mintcli and is updated together with it.`, {
          code: 'PROVIDER_CLI_UPDATE_UNAVAILABLE',
          statusCode: 400,
        });
      }

      const running = updatesInProgress.get(provider.id);
      if (running) {
        return running.result;
      }

      const before = await provider.auth.checkInstalled();
      // Replacing the binary under a live turn can break it mid-run, and some
      // updaters (Claude's native installer) refuse while the CLI is running.
      // Asked last, so that no turn starts between this answer and the updater.
      const busyProviders = await dependencies.listBusyProviders();
      // A request that came in during those lookups may have started a run.
      const startedMeanwhile = updatesInProgress.get(provider.id);
      if (startedMeanwhile) {
        return startedMeanwhile.result;
      }
      if (busyProviders.includes(provider.id)) {
        throw new AppError(
          `${getProviderLabel(provider.id)} is busy in at least one session. Wait for it to finish or stop it, then update.`,
          { code: 'PROVIDER_CLI_BUSY', statusCode: 409 },
        );
      }

      if (!before.installed) {
        throw new AppError(`${getProviderLabel(provider.id)} is not installed on the server, so there is nothing to update.`, {
          code: 'PROVIDER_CLI_NOT_INSTALLED',
          statusCode: 409,
        });
      }

      // Registered only now that the updater starts, so a refused request is
      // never reported as running; nothing above awaits after the re-check.
      // The result is stored before the run leaves updatesInProgress, so a
      // status request never sees the run over without its result.
      const result = runUpdate(provider, update, before)
        .then((finished) => {
          lastUpdateResults.set(provider.id, finished);
          return finished;
        })
        .finally(() => updatesInProgress.delete(provider.id));
      updatesInProgress.set(provider.id, { before, result });
      return result;
    },
  };
}

/** Used by the provider routes for `GET /:provider/cli` and `POST /:provider/cli/update`. */
export const providerCliService = createProviderCliService();
