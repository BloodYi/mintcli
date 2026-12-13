import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { appConfigDb } from '@/modules/database/index.js';
import { AppError } from '@/shared/utils.js';

export type AcpAgentConfig = {
  id: string;
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  description?: string;
  builtin?: boolean;
  enabled: boolean;
};

const ACP_REGISTRY_KEY = 'acp_agents_registry_v1';

const BUILTIN_ACP_PRESETS: AcpAgentConfig[] = [
  {
    id: 'kiro',
    name: 'Kiro CLI (ACP)',
    command: 'kiro-cli',
    args: ['acp'],
    env: {},
    description: 'Amazon Kiro coding agent via Agent Client Protocol',
    builtin: true,
    enabled: true,
  },
  {
    id: 'gemini-cli',
    name: 'Gemini CLI (ACP)',
    command: 'gemini',
    args: ['--experimental-acp'],
    env: {},
    description: 'Google Gemini CLI via Agent Client Protocol',
    builtin: true,
    enabled: true,
  },
  {
    id: 'pi',
    name: 'Pi Agent (ACP)',
    command: 'pi',
    args: ['--acp'],
    env: {},
    description: 'Pi coding agent via Agent Client Protocol',
    builtin: true,
    enabled: true,
  },
  {
    id: 'devin',
    name: 'Devin CLI (ACP)',
    command: 'devin',
    args: ['acp'],
    env: {},
    description: 'Devin CLI via Agent Client Protocol',
    builtin: true,
    enabled: true,
  },
];

let memoryCustomAgents: AcpAgentConfig[] = [];

function shouldUseMemoryOnly(): boolean {
  const isNodeTest =
    process.env.NODE_ENV === 'test'
    || Boolean(process.env.NODE_TEST_CONTEXT)
    || process.execArgv.includes('--test')
    || process.argv.includes('--test');
  return isNodeTest && !process.env.DATABASE_PATH;
}

function readCustomAgents(): AcpAgentConfig[] {
  if (shouldUseMemoryOnly()) return [...memoryCustomAgents];
  try {
    const raw = appConfigDb.get(ACP_REGISTRY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as AcpAgentConfig[]) : [];
  } catch {
    return [];
  }
}

function writeCustomAgents(agents: AcpAgentConfig[]): void {
  if (shouldUseMemoryOnly()) {
    memoryCustomAgents = [...agents];
    return;
  }
  appConfigDb.set(ACP_REGISTRY_KEY, JSON.stringify(agents));
}

export function isCommandAvailableOnPath(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (path.isAbsolute(trimmed)) {
    return fs.existsSync(trimmed);
  }
  try {
    execFileSync(process.platform === 'win32' ? 'where' : 'which', [trimmed], {
      stdio: 'ignore',
      timeout: 2000,
    });
    return true;
  } catch {
    return false;
  }
}

export const acpRegistryService = {
  listAgents(options?: { probe?: boolean }): Array<AcpAgentConfig & { installed?: boolean }> {
    const custom = readCustomAgents();
    const byId = new Map<string, AcpAgentConfig>();
    for (const preset of BUILTIN_ACP_PRESETS) {
      byId.set(preset.id, { ...preset });
    }
    for (const entry of custom) {
      byId.set(entry.id, { ...entry });
    }
    const list = Array.from(byId.values());
    if (options?.probe) {
      return list.map((agent) => ({
        ...agent,
        installed: isCommandAvailableOnPath(agent.command),
      }));
    }
    return list;
  },

  getAgent(agentId: string): AcpAgentConfig | null {
    return this.listAgents().find((item) => item.id === agentId) ?? null;
  },

  upsertAgent(input: {
    id?: string;
    name: string;
    command: string;
    args?: string[];
    env?: Record<string, string>;
    description?: string;
    enabled?: boolean;
  }): AcpAgentConfig {
    const name = String(input.name || '').trim();
    const command = String(input.command || '').trim();
    if (!name || !command) {
      throw new AppError('ACP agent name and command are required.', {
        code: 'ACP_AGENT_INVALID',
        statusCode: 400,
      });
    }
    const id = (input.id?.trim() || name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 32) || randomUUID().slice(0, 8));
    const record: AcpAgentConfig = {
      id,
      name,
      command,
      args: Array.isArray(input.args) ? input.args.map(String) : [],
      env: input.env && typeof input.env === 'object' ? { ...input.env } : {},
      description: input.description?.trim() || undefined,
      builtin: BUILTIN_ACP_PRESETS.some((p) => p.id === id),
      enabled: input.enabled !== false,
    };
    const custom = readCustomAgents().filter((item) => item.id !== id);
    custom.push(record);
    writeCustomAgents(custom);
    return record;
  },

  removeAgent(agentId: string): boolean {
    const custom = readCustomAgents();
    const next = custom.filter((item) => item.id !== agentId);
    if (next.length === custom.length) return false;
    writeCustomAgents(next);
    return true;
  },

  _resetForTests(): void {
    memoryCustomAgents = [];
  },
};
