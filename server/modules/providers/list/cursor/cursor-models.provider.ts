import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { access, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { egressEnvironment } from '@/modules/egress/index.js';
import type { IProviderModels } from '@/shared/interfaces.js';
import type {
  ProviderCurrentActiveModel,
  ProviderModelsDefinition,
} from '@/shared/types.js';
import {
  buildDefaultProviderCurrentActiveModel,
  sanitizeLeafDirectoryName,
  stripAnsiSequences,
} from '@/shared/utils.js';

/** Fallback for the Cursor adapter and provider capability tests. */
export const CURSOR_PREDEFINED_MODELS: ProviderModelsDefinition = {
  ACCOUNT_SCOPED: true,
  OPTIONS: [
    { value: 'grok-4.7-high', label: 'Grok 4.7 High' },
    { value: 'cursor-grok-4.6-high', label: 'Grok 4.6' },
    { value: 'cursor-grok-4.5-high', label: 'Grok 4.5' },
    { value: 'composer-2.5', label: 'Composer 2.5' },
    { value: 'composer-2.5-fast', label: 'Composer 2.5 Fast' },
  ],
  DEFAULT: 'grok-4.7-high',
};

const CURSOR_CHATS_ROOT = path.join(os.homedir(), '.cursor', 'chats');

const resolveCursorSessionStorePath = async (sessionId: string): Promise<string | null> => {
  const safeSessionId = sanitizeLeafDirectoryName(sessionId, 'cursor session id');

  try {
    const workspaceEntries = await readdir(CURSOR_CHATS_ROOT, { withFileTypes: true });
    for (const workspaceEntry of workspaceEntries) {
      if (!workspaceEntry.isDirectory()) {
        continue;
      }

      const storeDbPath = path.join(CURSOR_CHATS_ROOT, workspaceEntry.name, safeSessionId, 'store.db');
      try {
        await access(storeDbPath);
        return storeDbPath;
      } catch {
        // Keep scanning sibling workspaces until the matching session directory is found.
      }
    }
  } catch {
    return null;
  }

  return null;
};

const runFile = promisify(execFile);

async function listCursorModels(): Promise<string> {
  const { stdout } = await runFile('cursor-agent', ['models'], {
    env: egressEnvironment('cursor'),
    timeout: 8000,
    windowsHide: true,
  });
  return stdout;
}

function premiumCatalog(output: string): ProviderModelsDefinition {
  // The CLI lists separately billed models too. Only admit documented weekly-pool IDs.
  // https://docs.grok.com/build/agents-window/models-and-pricing
  const included = /^(?:(?:cursor-)?grok-4\.[567]-(?:low|medium|high|xhigh)|composer-2\.5)(?:-fast)?$/;
  const models = new Map<string, string>();
  for (const line of stripAnsiSequences(output).split(/\r?\n/)) {
    const match = line.trim().match(/^(\S+)\s+-\s+(.+)$/);
    if (!match || !included.test(match[1])) continue;
    const label = match[2].replace(/[\u200b-\u200d\ufeff]/g, '').replace(/\s*\((?:default|current)\)$/i, '').trim();
    models.set(match[1], label);
  }
  if (!models.size) throw new Error('No Premium models in Cursor CLI output');

  // Group versions together, with the standard High variant first.
  const live = Array.from(models, ([value, label]) => ({ value, label }));
  const version = (id: string) => id.match(/grok-([\d.]+)/i)?.[1] ?? '';
  live.sort((a, b) => version(b.value).localeCompare(version(a.value), 'en', { numeric: true })
    || Number(b.value.endsWith('-high')) - Number(a.value.endsWith('-high')));
  return {
    ACCOUNT_SCOPED: true,
    OPTIONS: live,
    DEFAULT: models.has(CURSOR_PREDEFINED_MODELS.DEFAULT) ? CURSOR_PREDEFINED_MODELS.DEFAULT : live[0].value,
  };
}

/** Provider registry model adapter for Cursor predefined models and session metadata. */
export class CursorProviderModels implements IProviderModels {
  private catalog = CURSOR_PREDEFINED_MODELS;
  private loadedAt = 0;
  private retryAt = 0;
  private pending?: Promise<ProviderModelsDefinition>;

  constructor(private readonly listModels = listCursorModels) {}

  async getSupportedModels(maxAgeMs = 300_000): Promise<ProviderModelsDefinition> {
    const now = Date.now();
    if (now < this.retryAt || now - this.loadedAt < maxAgeMs) return this.catalog;
    this.pending ??= this.listModels().then(premiumCatalog).then(catalog => {
      this.loadedAt = Date.now();
      this.catalog = catalog;
      return catalog;
    }).catch(() => {
      this.retryAt = Date.now() + 30_000;
      return this.catalog;
    }).finally(() => { this.pending = undefined; });
    return this.pending;
  }

  async getCurrentActiveModel(sessionId?: string): Promise<ProviderCurrentActiveModel> {
    if (!sessionId?.trim()) {
      return buildDefaultProviderCurrentActiveModel(CURSOR_PREDEFINED_MODELS);
    }

    try {
      const storeDbPath = await resolveCursorSessionStorePath(sessionId);
      if (!storeDbPath) {
        return buildDefaultProviderCurrentActiveModel(CURSOR_PREDEFINED_MODELS);
      }

      const { default: Database } = await import('better-sqlite3');
      const db = new Database(storeDbPath, { readonly: true, fileMustExist: true });

      try {
        const row = db.prepare(`SELECT value FROM meta WHERE key='0' LIMIT 1;`).get() as {
          value?: Buffer | string;
        } | undefined;
        const metadataText = Buffer.isBuffer(row?.value)
          ? row.value.toString('utf8')
          : typeof row?.value === 'string' && row.value.trim()
            ? Buffer.from(row.value.trim(), 'hex').toString('utf8')
            : '';
        if (!metadataText) {
          return buildDefaultProviderCurrentActiveModel(CURSOR_PREDEFINED_MODELS);
        }

        const metadata = JSON.parse(metadataText) as { lastUsedModel?: string };
        if (typeof metadata.lastUsedModel === 'string' && metadata.lastUsedModel.trim()) {
          return {
            model: metadata.lastUsedModel.trim(),
          };
        }
      } finally {
        db.close();
      }
    } catch {
      // Fall through to the curated default when Cursor metadata cannot be read.
    }

    return buildDefaultProviderCurrentActiveModel(CURSOR_PREDEFINED_MODELS);
  }
}
