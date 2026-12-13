import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { connectedClients, WS_OPEN_STATE } from '@/modules/websocket/index.js';
import { AppError, getAppDataDir } from '@/shared/utils.js';

export type SecretDeliveryMode = 'direct' | 'file';

export type PublicSecretRequest = {
  requestId: string;
  sessionId: string;
  label: string;
  description: string | null;
  deliveryMode: SecretDeliveryMode;
  envVarName: string | null;
  createdAt: string;
  expiresAt: string;
};

export type SecretRequestOutcome =
  | {
      delivered: true;
      deliveryMode: 'direct';
      value: string;
      envVarName: string | null;
    }
  | {
      delivered: true;
      deliveryMode: 'file';
      filePath: string;
      envVarName: string | null;
      expiresAt: string;
    }
  | {
      delivered: false;
      cancelled: boolean;
      reason: string;
    };

type InternalPendingRequest = PublicSecretRequest & {
  resolve: (outcome: SecretRequestOutcome) => void;
  timer: ReturnType<typeof setTimeout>;
};

const SECRET_FILE_TTL_MS = 24 * 60 * 60 * 1000;
const pendingRequests = new Map<string, InternalPendingRequest>();
let cleanupInterval: ReturnType<typeof setInterval> | null = null;

function secretsDir(): string {
  return path.join(getAppDataDir(), 'secrets');
}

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

function toPublic(req: InternalPendingRequest): PublicSecretRequest {
  return {
    requestId: req.requestId,
    sessionId: req.sessionId,
    label: req.label,
    description: req.description,
    deliveryMode: req.deliveryMode,
    envVarName: req.envVarName,
    createdAt: req.createdAt,
    expiresAt: req.expiresAt,
  };
}

export function writeExpiringSecretFile(secretValue: string): { filePath: string; expiresAt: string } {
  const dir = secretsDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filename = `secret-${Date.now()}-${randomBytes(12).toString('hex')}.tmp`;
  const filePath = path.join(dir, filename);
  fs.writeFileSync(filePath, secretValue, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // ignore on platforms without POSIX chmod
  }
  const expiresAt = new Date(Date.now() + SECRET_FILE_TTL_MS).toISOString();
  const unlinkTimer = setTimeout(() => {
    try {
      fs.unlinkSync(filePath);
    } catch {
      // already deleted
    }
  }, SECRET_FILE_TTL_MS);
  unlinkTimer.unref?.();
  return { filePath, expiresAt };
}

export function cleanupExpiredSecretFiles(maxAgeMs = SECRET_FILE_TTL_MS): number {
  const dir = secretsDir();
  if (!fs.existsSync(dir)) return 0;
  let removed = 0;
  const now = Date.now();
  try {
    for (const name of fs.readdirSync(dir)) {
      const fullPath = path.join(dir, name);
      try {
        const stat = fs.statSync(fullPath);
        if (stat.isFile() && now - stat.mtimeMs > maxAgeMs) {
          fs.unlinkSync(fullPath);
          removed += 1;
        }
      } catch {
        // ignore individual file errors
      }
    }
  } catch {
    // ignore directory read errors
  }
  return removed;
}

export const secretRequestsService = {
  /**
   * Opens an interactive secret-input card in the user's session and waits
   * for them to enter the credential out-of-band (NEVER persisted in chat history).
   */
  requestSecret(input: {
    sessionId: string;
    label: string;
    description?: string;
    deliveryMode?: SecretDeliveryMode;
    envVarName?: string;
    timeoutSec?: number;
  }): Promise<SecretRequestOutcome> {
    const label = String(input.label || '').trim();
    if (!label) {
      throw new AppError('label is required for request_secret.', {
        code: 'SECRET_LABEL_REQUIRED',
        statusCode: 400,
      });
    }
    const deliveryMode: SecretDeliveryMode = input.deliveryMode === 'direct' ? 'direct' : 'file';
    const timeoutSec = Number.isFinite(Number(input.timeoutSec))
      ? Math.min(600, Math.max(15, Math.round(Number(input.timeoutSec))))
      : 300;
    const requestId = randomUUID();
    const now = Date.now();

    return new Promise<SecretRequestOutcome>((resolve) => {
      const timer = setTimeout(() => {
        const entry = pendingRequests.get(requestId);
        if (!entry) return;
        pendingRequests.delete(requestId);
        broadcast({
          kind: 'secret_request_resolved',
          sessionId: entry.sessionId,
          requestId,
          status: 'expired',
        });
        resolve({
          delivered: false,
          cancelled: false,
          reason: `Timed out after ${timeoutSec}s waiting for user secret input.`,
        });
      }, timeoutSec * 1000);
      timer.unref?.();

      const entry: InternalPendingRequest = {
        requestId,
        sessionId: input.sessionId,
        label: label.slice(0, 120),
        description: input.description?.trim().slice(0, 500) || null,
        deliveryMode,
        envVarName: input.envVarName?.trim().replace(/[^A-Za-z0-9_]/g, '').slice(0, 64) || null,
        createdAt: new Date(now).toISOString(),
        expiresAt: new Date(now + timeoutSec * 1000).toISOString(),
        resolve,
        timer,
      };
      pendingRequests.set(requestId, entry);
      broadcast({
        kind: 'secret_request_created',
        sessionId: entry.sessionId,
        request: toPublic(entry),
      });
    });
  },

  listPendingForSession(sessionId: string): PublicSecretRequest[] {
    return Array.from(pendingRequests.values())
      .filter((item) => item.sessionId === sessionId)
      .map(toPublic);
  },

  submitSecret(requestId: string, secretValue: string): { ok: boolean; deliveryMode: SecretDeliveryMode } {
    const entry = pendingRequests.get(requestId);
    if (!entry) {
      throw new AppError('Secret request not found or already resolved.', {
        code: 'SECRET_REQUEST_NOT_FOUND',
        statusCode: 404,
      });
    }
    if (typeof secretValue !== 'string' || secretValue.length === 0) {
      throw new AppError('Secret value cannot be empty.', {
        code: 'SECRET_VALUE_REQUIRED',
        statusCode: 400,
      });
    }

    clearTimeout(entry.timer);
    pendingRequests.delete(requestId);

    if (entry.deliveryMode === 'file') {
      const { filePath, expiresAt } = writeExpiringSecretFile(secretValue);
      entry.resolve({
        delivered: true,
        deliveryMode: 'file',
        filePath,
        envVarName: entry.envVarName,
        expiresAt,
      });
    } else {
      entry.resolve({
        delivered: true,
        deliveryMode: 'direct',
        value: secretValue,
        envVarName: entry.envVarName,
      });
    }

    broadcast({
      kind: 'secret_request_resolved',
      sessionId: entry.sessionId,
      requestId,
      status: 'submitted',
    });

    return { ok: true, deliveryMode: entry.deliveryMode };
  },

  cancelSecret(requestId: string, reason = 'Cancelled by user.'): boolean {
    const entry = pendingRequests.get(requestId);
    if (!entry) return false;
    clearTimeout(entry.timer);
    pendingRequests.delete(requestId);
    entry.resolve({
      delivered: false,
      cancelled: true,
      reason,
    });
    broadcast({
      kind: 'secret_request_resolved',
      sessionId: entry.sessionId,
      requestId,
      status: 'cancelled',
    });
    return true;
  },

  startCleanupTimer(): void {
    cleanupExpiredSecretFiles();
    if (cleanupInterval) return;
    cleanupInterval = setInterval(() => {
      cleanupExpiredSecretFiles();
    }, 60 * 60 * 1000);
    cleanupInterval.unref?.();
  },

  stopCleanupTimer(): void {
    if (!cleanupInterval) return;
    clearInterval(cleanupInterval);
    cleanupInterval = null;
  },

  _resetForTests(): void {
    for (const entry of pendingRequests.values()) {
      clearTimeout(entry.timer);
    }
    pendingRequests.clear();
  },
};
