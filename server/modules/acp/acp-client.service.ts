import { randomUUID } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';

import spawn from 'cross-spawn';

import { connectedClients, WS_OPEN_STATE } from '@/modules/websocket/index.js';
import { AppError } from '@/shared/utils.js';

import { acpRegistryService, type AcpAgentConfig } from './acp-registry.service.js';

export type AcpRunRecord = {
  runId: string;
  agentId: string;
  agentName: string;
  cwd: string;
  prompt: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  output: string;
  error: string | null;
  startedAt: string;
  completedAt: string | null;
};

type PendingAcpPermission = {
  requestId: string;
  runId: string;
  agentId: string;
  toolName: string;
  input: unknown;
  resolve: (decision: { allow: boolean; optionId?: string }) => void;
};

const activeRuns = new Map<string, { record: AcpRunRecord; proc: ChildProcess; sessionId?: string }>();
const recentRuns: AcpRunRecord[] = [];
const pendingPermissions = new Map<string, PendingAcpPermission>();

function broadcast(payload: Record<string, unknown>): void {
  const serialized = JSON.stringify(payload);
  connectedClients.forEach((client) => {
    if (client.readyState === WS_OPEN_STATE) {
      try {
        client.send(serialized);
      } catch {
        // ignore broken socket
      }
    }
  });
}

function recordRunHistory(record: AcpRunRecord): void {
  const idx = recentRuns.findIndex((r) => r.runId === record.runId);
  if (idx === -1) {
    recentRuns.unshift(record);
    if (recentRuns.length > 30) recentRuns.length = 30;
  } else {
    recentRuns[idx] = record;
  }
}

/**
 * Universal ACP (Agent Client Protocol v1/v2) JSON-RPC 2.0 stdio client.
 * Supports `initialize`, `session/new`, `session/prompt`, `session/update`
 * streaming, `session/request_permission` unified approval bridging, and cancellation.
 */
export async function executeAcpPrompt(input: {
  agent: AcpAgentConfig;
  cwd: string;
  prompt: string;
  autoApprovePermissions?: boolean;
  timeoutSec?: number;
}): Promise<AcpRunRecord> {
  const runId = randomUUID();
  const record: AcpRunRecord = {
    runId,
    agentId: input.agent.id,
    agentName: input.agent.name,
    cwd: input.cwd,
    prompt: input.prompt,
    status: 'running',
    output: '',
    error: null,
    startedAt: new Date().toISOString(),
    completedAt: null,
  };
  recordRunHistory(record);

  const proc = spawn(input.agent.command, input.agent.args, {
    cwd: input.cwd,
    env: { ...process.env, ...input.agent.env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const runEntry: { record: AcpRunRecord; proc: ChildProcess; sessionId?: string } = {
    record,
    proc,
  };
  activeRuns.set(runId, runEntry);

  let nextRpcId = 1;
  const rpcWaiters = new Map<number, { resolve: (val: unknown) => void; reject: (err: Error) => void }>();

  const sendRpc = (payload: Record<string, unknown>) => {
    if (!proc.stdin || proc.stdin.destroyed) return;
    proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n`);
  };

  const callRpc = (method: string, params: Record<string, unknown>): Promise<any> => {
    const id = nextRpcId++;
    return new Promise((resolve, reject) => {
      rpcWaiters.set(id, { resolve, reject });
      sendRpc({ id, method, params });
    });
  };

  let stdoutBuffer = '';
  const stderrChunks: string[] = [];

  proc.stderr?.on('data', (chunk: Buffer | string) => {
    stderrChunks.push(chunk.toString('utf8'));
  });

  proc.stdout?.on('data', (chunk: Buffer | string) => {
    stdoutBuffer += chunk.toString('utf8');
    let newlineIdx: number;
    while ((newlineIdx = stdoutBuffer.indexOf('\n')) !== -1) {
      const line = stdoutBuffer.slice(0, newlineIdx).trim();
      stdoutBuffer = stdoutBuffer.slice(newlineIdx + 1);
      if (!line) continue;
      let msg: Record<string, any>;
      try {
        msg = JSON.parse(line) as Record<string, any>;
      } catch {
        continue;
      }

      // Response to our outgoing JSON-RPC call
      if (msg.id !== undefined && !msg.method) {
        const waiter = rpcWaiters.get(Number(msg.id));
        if (waiter) {
          rpcWaiters.delete(Number(msg.id));
          if (msg.error) {
            waiter.reject(new Error(msg.error.message || 'ACP RPC error'));
          } else {
            waiter.resolve(msg.result);
          }
        }
        continue;
      }

      // Streaming notification: session/update
      if (msg.method === 'session/update') {
        const update = msg.params?.update ?? msg.params;
        const text =
          update?.content?.text
          ?? update?.delta
          ?? (typeof update?.text === 'string' ? update.text : '');
        if (text) {
          record.output += text;
          broadcast({
            kind: 'acp_run_delta',
            runId,
            agentId: input.agent.id,
            delta: text,
          });
        }
        continue;
      }

      // Incoming permission request from ACP agent -> bridge to user or auto-approve
      if (msg.method === 'session/request_permission' && msg.id !== undefined) {
        const rpcId = msg.id;
        const options = Array.isArray(msg.params?.options) ? msg.params.options : [];
        const allowOpt = options.find((o: any) => /allow|approve|once/i.test(String(o?.kind || o?.optionId || '')));
        const denyOpt = options.find((o: any) => /reject|deny|cancel/i.test(String(o?.kind || o?.optionId || '')));

        if (input.autoApprovePermissions) {
          sendRpc({
            id: rpcId,
            result: { outcome: { outcome: 'selected', optionId: allowOpt?.optionId || 'allow_once' } },
          });
          continue;
        }

        const reqId = randomUUID();
        const toolName = String(msg.params?.toolCall?.title || msg.params?.toolCall?.kind || 'ACP Tool');
        broadcast({
          kind: 'acp_permission_request',
          requestId: reqId,
          runId,
          agentId: input.agent.id,
          toolName,
          input: msg.params?.toolCall ?? msg.params,
        });
        pendingPermissions.set(reqId, {
          requestId: reqId,
          runId,
          agentId: input.agent.id,
          toolName,
          input: msg.params?.toolCall ?? msg.params,
          resolve: (decision) => {
            sendRpc({
              id: rpcId,
              result: {
                outcome: decision.allow
                  ? { outcome: 'selected', optionId: decision.optionId || allowOpt?.optionId || 'allow_once' }
                  : { outcome: 'cancelled', optionId: denyOpt?.optionId || 'reject_once' },
              },
            });
          },
        });
      }
    }
  });

  const timeoutSec = Math.min(600, Math.max(15, Math.round(input.timeoutSec ?? 300)));
  const timeoutTimer = setTimeout(() => {
    try {
      proc.kill('SIGTERM');
    } catch {
      // ignore
    }
    record.status = 'failed';
    record.error = `ACP agent timed out after ${timeoutSec}s.`;
  }, timeoutSec * 1000);
  timeoutTimer.unref?.();

  try {
    await callRpc('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'mintcli', version: '1.0.0' },
      clientCapabilities: {},
    });

    const sessionResult = await callRpc('session/new', {
      cwd: input.cwd,
      mcpServers: [],
    });
    const acpSessionId = String(sessionResult?.sessionId || sessionResult?.id || 'default');
    runEntry.sessionId = acpSessionId;

    const promptResult = await callRpc('session/prompt', {
      sessionId: acpSessionId,
      prompt: [{ type: 'text', text: input.prompt }],
    });

    if (!record.output && typeof promptResult?.text === 'string') {
      record.output = promptResult.text;
    }
    if (record.status === 'running') {
      record.status = 'completed';
    }
  } catch (error) {
    if (record.status === 'running') {
      record.status = 'failed';
      record.error =
        error instanceof Error
          ? error.message
          : stderrChunks.join('').trim() || String(error);
    }
  } finally {
    clearTimeout(timeoutTimer);
    record.completedAt = new Date().toISOString();
    activeRuns.delete(runId);
    try {
      proc.kill('SIGTERM');
    } catch {
      // already exited
    }
    for (const [reqId, perm] of pendingPermissions.entries()) {
      if (perm.runId === runId) {
        pendingPermissions.delete(reqId);
      }
    }
    broadcast({
      kind: 'acp_run_completed',
      run: record,
    });
  }

  return record;
}

export const acpClientService = {
  listRuns(): AcpRunRecord[] {
    return [...recentRuns];
  },

  listPendingPermissions() {
    return Array.from(pendingPermissions.values()).map(({ resolve: _r, ...rest }) => rest);
  },

  resolvePermission(requestId: string, decision: { allow: boolean; optionId?: string }): boolean {
    const entry = pendingPermissions.get(requestId);
    if (!entry) return false;
    pendingPermissions.delete(requestId);
    entry.resolve(decision);
    return true;
  },

  cancelRun(runId: string): boolean {
    const active = activeRuns.get(runId);
    if (!active) return false;
    active.record.status = 'cancelled';
    active.record.error = 'Cancelled by user.';
    try {
      if (active.sessionId && active.proc.stdin && !active.proc.stdin.destroyed) {
        active.proc.stdin.write(
          `${JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: active.sessionId } })}\n`,
        );
      }
      active.proc.kill('SIGTERM');
    } catch {
      // ignore
    }
    return true;
  },

  async runAgent(input: {
    agentId: string;
    cwd: string;
    prompt: string;
    autoApprovePermissions?: boolean;
    timeoutSec?: number;
  }): Promise<AcpRunRecord> {
    const agent = acpRegistryService.getAgent(input.agentId);
    if (!agent || !agent.enabled) {
      throw new AppError(`ACP agent "${input.agentId}" is not registered or disabled.`, {
        code: 'ACP_AGENT_NOT_FOUND',
        statusCode: 404,
      });
    }
    return executeAcpPrompt({
      agent,
      cwd: input.cwd,
      prompt: input.prompt,
      autoApprovePermissions: input.autoApprovePermissions,
      timeoutSec: input.timeoutSec,
    });
  },
};
