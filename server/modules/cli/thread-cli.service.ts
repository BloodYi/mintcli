import fs from 'node:fs';
import path from 'node:path';

import type { CliEnvironment, CliOutput } from '@/shared/types.js';
import { getAppDataDir } from '@/shared/utils.js';

type ThreadCliConfig = {
  url: string;
  apiKey?: string;
};

const CONFIG_FILENAME = 'thread-cli.json';

function configPath(): string {
  return path.join(getAppDataDir(), CONFIG_FILENAME);
}

function readConfig(env: CliEnvironment): ThreadCliConfig {
  const defaultPort = env.SERVER_PORT || env.PORT || '3001';
  let fileCfg: Partial<ThreadCliConfig> = {};
  try {
    const p = configPath();
    if (fs.existsSync(p)) {
      fileCfg = JSON.parse(fs.readFileSync(p, 'utf8')) as Partial<ThreadCliConfig>;
    }
  } catch {
    fileCfg = {};
  }
  return {
    url: (env.MINTCLI_URL || fileCfg.url || `http://127.0.0.1:${defaultPort}`).replace(/\/+$/, ''),
    apiKey: env.MINTCLI_API_KEY || fileCfg.apiKey,
  };
}

function writeConfig(cfg: ThreadCliConfig): void {
  const p = configPath();
  fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
  fs.writeFileSync(p, `${JSON.stringify(cfg, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
}

function parseFlags(args: string[]) {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      if (eqIdx !== -1) {
        flags[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
      } else {
        const key = arg.slice(2);
        const next = args[i + 1];
        if (next && !next.startsWith('--') && !['wait', 'json'].includes(key)) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

/**
 * Runs `mintcli thread <subcommand>` host CLI commands with semantic exit codes:
 * - 0: completed / ok
 * - 1: error / failed
 * - 2: waiting for human input or permission approval
 * - 3: wait timed out
 */
export async function runThreadCliCommand(
  subArgs: string[],
  env: CliEnvironment,
  output: CliOutput,
  fetchImpl: typeof fetch = fetch,
): Promise<number> {
  const [subcommand = 'help', ...rest] = subArgs;
  const { positional, flags } = parseFlags(rest);
  const asJson = flags.json === true;

  if (subcommand === 'help' || subcommand === '--help' || subcommand === '-h') {
    output.log(`Usage:
  mintcli thread configure [--url <url>] [--api-key <key>]
  mintcli thread list [--project <path>] [--json]
  mintcli thread start <projectPath> "<prompt>" [--provider claude] [--model <m>] [--wait] [--timeout <sec>] [--json]
  mintcli thread send <sessionId> "<prompt>" [--wait] [--timeout <sec>] [--json]
  mintcli thread status <sessionId> [--json]

Exit codes:
  0  Completed / OK
  1  Failed / Error
  2  Waiting for human input / approval
  3  Timed out while waiting`);
    return 0;
  }

  const cfg = readConfig(env);
  if (subcommand === 'configure') {
    const next: ThreadCliConfig = {
      url: typeof flags.url === 'string' ? flags.url.replace(/\/+$/, '') : cfg.url,
      apiKey: typeof flags['api-key'] === 'string' ? flags['api-key'] : cfg.apiKey,
    };
    writeConfig(next);
    output.log(asJson ? JSON.stringify({ ok: true, url: next.url }) : `Saved mintcli thread CLI config -> ${next.url}`);
    return 0;
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(cfg.apiKey ? { 'X-API-Key': cfg.apiKey } : {}),
  };

  const requestApi = async (method: string, routePath: string, body?: unknown) => {
    const res = await fetchImpl(`${cfg.url}/api/external-mcp${routePath}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const json = (await res.json().catch(() => ({}))) as {
      success?: boolean;
      data?: Record<string, unknown>;
      error?: { message?: string } | string;
    };
    if (!res.ok) {
      const msg = typeof json.error === 'string' ? json.error : json.error?.message || `HTTP ${res.status}`;
      throw new Error(msg);
    }
    return json.data ?? json;
  };

  try {
    if (subcommand === 'list') {
      const projectPath = typeof flags.project === 'string' ? path.resolve(flags.project) : undefined;
      const qs = projectPath ? `?projectPath=${encodeURIComponent(projectPath)}` : '';
      const data = await requestApi('GET', `/threads${qs}`);
      if (asJson) {
        output.log(JSON.stringify(data, null, 2));
      } else {
        const threads = Array.isArray((data as { threads?: unknown[] }).threads)
          ? ((data as { threads: Array<Record<string, unknown>> }).threads)
          : [];
        for (const t of threads) {
          output.log(`${t.sessionId}  [${t.provider}]  ${t.isProcessing ? 'RUNNING' : 'IDLE'}  ${t.title}`);
        }
      }
      return 0;
    }

    if (subcommand === 'start') {
      const projectPath = path.resolve(positional[0] || '.');
      const prompt = positional.slice(1).join(' ').trim();
      const data = await requestApi('POST', '/threads/start', {
        projectPath,
        prompt: prompt || undefined,
        provider: typeof flags.provider === 'string' ? flags.provider : 'claude',
        model: typeof flags.model === 'string' ? flags.model : undefined,
        wait: flags.wait === true,
        timeoutSec: typeof flags.timeout === 'string' ? Number(flags.timeout) : undefined,
      }) as Record<string, unknown>;
      output.log(asJson ? JSON.stringify(data, null, 2) : `Thread ${data.sessionId} (${data.state})\n${data.latestReply || ''}`.trim());
      if (data.state === 'waiting_for_input') return 2;
      if (data.state === 'timeout') return 3;
      return 0;
    }

    if (subcommand === 'send') {
      const sessionId = positional[0];
      const prompt = positional.slice(1).join(' ').trim();
      if (!sessionId || !prompt) {
        output.error('Usage: mintcli thread send <sessionId> "<prompt>" [--wait]');
        return 1;
      }
      const data = await requestApi('POST', `/threads/${encodeURIComponent(sessionId)}/send`, {
        prompt,
        wait: flags.wait === true,
        timeoutSec: typeof flags.timeout === 'string' ? Number(flags.timeout) : undefined,
      }) as Record<string, unknown>;
      output.log(asJson ? JSON.stringify(data, null, 2) : `Thread ${sessionId} (${data.state})\n${data.latestReply || ''}`.trim());
      if (data.state === 'waiting_for_input') return 2;
      if (data.state === 'timeout') return 3;
      return 0;
    }

    if (subcommand === 'status') {
      const sessionId = positional[0];
      if (!sessionId) {
        output.error('Usage: mintcli thread status <sessionId>');
        return 1;
      }
      const data = await requestApi('GET', `/threads/${encodeURIComponent(sessionId)}/status`) as Record<string, unknown>;
      output.log(asJson ? JSON.stringify(data, null, 2) : `${data.sessionId} [${data.provider}] state=${data.state} approvals=${data.pendingApprovalsCount}`);
      if (data.state === 'waiting_for_input') return 2;
      return 0;
    }

    output.error(`Unknown thread subcommand "${subcommand}". Run "mintcli thread help".`);
    return 1;
  } catch (error) {
    output.error(`mintcli thread error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
