import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { query } from '@anthropic-ai/claude-agent-sdk';

import { claudeAccounts } from '@/modules/claude-accounts/index.js';
import { connectionService, validateConnectionEndpoint, startApiRelay } from '@/modules/codex-connections/index.js';
import { claudeRuntime } from '@/modules/providers/list/claude/claude-runtime.provider.js';
import type { IProviderRuntime } from '@/shared/interfaces.js';
import type { AnyRecord } from '@/shared/types.js';

const AUTH_ENV_KEY = /^(?:ANTHROPIC_(?:API_KEY|AUTH_TOKEN|BASE_URL|BEDROCK_BASE_URL|VERTEX_BASE_URL|FOUNDRY_[A-Z_]+)|CLAUDE_CODE_OAUTH_TOKEN|CLAUDE_CODE_USE_(?:BEDROCK|VERTEX|FOUNDRY))$/;
const AUTH_SETTING_KEYS = ['apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport', 'gcpAuthRefresh'];
type SettingSource = 'user' | 'project' | 'local';

/** True when a settings file could replace the identity this run was bound to. Never writes the file. */
export function settingsOverrideAuthorization(filePath: string) {
  let parsed: unknown;
  try { parsed = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')); } catch { return false; }
  if (!parsed || typeof parsed !== 'object') return false;
  const settings = parsed as AnyRecord;
  if (AUTH_SETTING_KEYS.some(key => settings[key] !== undefined && settings[key] !== null && settings[key] !== '')) return true;
  const env = settings.env && typeof settings.env === 'object' ? settings.env as AnyRecord : {};
  return Object.keys(env).some(key => AUTH_ENV_KEY.test(key));
}

/**
 * Loads user, project and local settings (CLAUDE.md, permissions, hooks, skills) like the CLI does,
 * except a source whose settings would swap the bound subscription or API credential for another.
 */
export function safeSettingSources(configDir: string, cwd: string | undefined): SettingSource[] {
  const files: [SettingSource, string | null][] = [
    ['user', path.join(configDir, 'settings.json')],
    ['project', cwd ? path.join(cwd, '.claude', 'settings.json') : null],
    ['local', cwd ? path.join(cwd, '.claude', 'settings.local.json') : null],
  ];
  return files.flatMap(([source, file]) => {
    if (file && settingsOverrideAuthorization(file)) {
      console.warn(`[Claude] Skipping ${source} settings (${file}): it sets authorization that would replace the selected account.`);
      return [];
    }
    return [source];
  });
}

// Buffers messages sent during the brief async API setup (endpoint validation
// and relay startup) before `claudeRuntime.run` installs its own startup injector.
const pendingAccountSetupInjectors = new Map<string, Array<{ command: string; options: AnyRecord }>>();

/** Used by the Claude provider to bind either one native identity or one API credential for the entire run. */
export const claudeAccountRuntime: IProviderRuntime = {
  ...claudeRuntime,
  async injectMessage(sessionId, command, options = {}) {
    const buffered = pendingAccountSetupInjectors.get(sessionId);
    if (buffered) {
      buffered.push({ command, options });
      return true;
    }
    return claudeRuntime.injectMessage(sessionId, command, options);
  },
  async run(command, options, writer, context) {
    const api = connectionService.apiForAgent('claude', options.connectionId);
    if (api) {
      const appSessionId = typeof options.sessionId === 'string' && options.sessionId ? options.sessionId : null;
      const bufferedInjections: Array<{ command: string; options: AnyRecord }> = [];
      if (appSessionId) {
        pendingAccountSetupInjectors.set(appSessionId, bufferedInjections);
      }
      let relay: Awaited<ReturnType<typeof startApiRelay>> | null = null;
      try {
        await validateConnectionEndpoint(api.baseUrl!);
        const profile = path.join(api.home, 'claude');
        const projects = path.join(os.homedir(), '.claude', 'projects');
        fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
        fs.mkdirSync(projects, { recursive: true, mode: 0o700 });
        if (!fs.existsSync(path.join(profile, 'projects'))) fs.symlinkSync(projects, path.join(profile, 'projects'), 'dir');
        const factory = context.createQuery || query;
        const model = options.model || api.model;
        relay = api.protocol === 'chat_completions' ? await startApiRelay('claude', { ...api, model }) : null;
        if (appSessionId && pendingAccountSetupInjectors.get(appSessionId) === bufferedInjections) {
          pendingAccountSetupInjectors.delete(appSessionId);
        }
        const runPromise = claudeRuntime.run(command, { ...options, model }, writer, {
          ...context,
          // Pin this turn's catalog/default even if another device switches accounts mid-run.
          resolveResumeModel: async (_session, requested) => requested || model,
          getProviderModels: () => connectionService.apiModelCatalog(api.id),
          createQuery: ((input: AnyRecord) => factory({ ...input, options: { ...input.options,
            model: input.options.model || model, settingSources: safeSettingSources(profile, input.options.cwd),
            env: { ...api.env, CLAUDE_CODE_ARTIFACT: '1', CLAUDE_CONFIG_DIR: profile,
              ANTHROPIC_BASE_URL: relay?.baseUrl || api.baseUrl!.replace(/\/v1$/, ''), ANTHROPIC_API_KEY: relay?.apiKey || api.apiKey!,
              CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1' },
          } } as never)) as NonNullable<typeof context.createQuery>,
        });
        if (appSessionId && bufferedInjections.length > 0) {
          for (const pending of bufferedInjections.splice(0)) {
            await claudeRuntime.injectMessage(appSessionId, pending.command, pending.options);
          }
        }
        return await runPromise;
      } finally {
        if (appSessionId && pendingAccountSetupInjectors.get(appSessionId) === bufferedInjections) {
          pendingAccountSetupInjectors.delete(appSessionId);
        }
        await relay?.close();
      }
    }
    const selected = claudeAccounts.begin(options.connectionId);
    try {
      const factory = context.createQuery || query;
      return await claudeRuntime.run(command, options, writer, {
        ...context,
        createQuery: ((input: AnyRecord) => {
          const native = factory({ ...input, options: { ...input.options, env: selected.env,
            // Authorization-bearing user/project settings cannot override the chosen subscription.
            settingSources: safeSettingSources(selected.env.CLAUDE_CONFIG_DIR, input.options.cwd),
          } } as never);
          return new Proxy(native, { get(target, key) {
            if (key === Symbol.asyncIterator) return async function* () {
              for await (const event of target) { claudeAccounts.recordQuota(selected.account.id, event as AnyRecord); yield event; }
            };
            const value = Reflect.get(target, key);
            return typeof value === 'function' ? value.bind(target) : value;
          } });
        }) as NonNullable<typeof context.createQuery>,
      });
    } finally { selected.end(); }
  },
};
