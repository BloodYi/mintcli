import crypto from 'node:crypto';
import type Database from 'better-sqlite3';

import { getConnection, projectsDb, sessionsDb } from '@/modules/database/index.js';
import { providerRuntimeService } from '@/modules/providers/index.js';
import { queueOrRunDetachedChatTurn } from '@/modules/websocket/index.js';
import { worktreeServices } from '@/modules/worktrees/index.js';
import type { LLMProvider } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

export type WebhookFilterOperator = 'equals' | 'not_equals' | 'contains' | 'exists';

export type WebhookFilterRule = {
  path: string;
  operator: WebhookFilterOperator;
  value?: string;
};

export type InboundWebhookRecord = {
  id: string;
  userId: number;
  name: string;
  secret: string;
  signatureHeader: string;
  projectId: string;
  projectPath: string;
  provider: LLMProvider;
  model: string | null;
  connectionId: string | null;
  useWorktree: boolean;
  worktreePrefix: string;
  promptTemplate: string;
  dedupeKeyTemplate: string;
  dedupeWindowSec: number;
  filters: WebhookFilterRule[];
  enabled: boolean;
  triggerCount: number;
  lastTriggeredAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type InboundWebhookDelivery = {
  id: string;
  webhookId: string;
  deliveryKey: string | null;
  status: 'triggered' | 'filtered' | 'deduplicated' | 'rejected' | 'failed';
  sessionId: string | null;
  summary: string;
  payloadExcerpt: string;
  createdAt: string;
};

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS inbound_webhooks (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  secret TEXT NOT NULL,
  signature_header TEXT NOT NULL DEFAULT 'x-hub-signature-256',
  project_id TEXT NOT NULL,
  project_path TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT 'claude',
  model TEXT,
  connection_id TEXT,
  use_worktree INTEGER NOT NULL DEFAULT 0,
  worktree_prefix TEXT NOT NULL DEFAULT 'webhook',
  prompt_template TEXT NOT NULL,
  dedupe_key_template TEXT NOT NULL DEFAULT '{{delivery_id}}',
  dedupe_window_sec INTEGER NOT NULL DEFAULT 300,
  filters_json TEXT NOT NULL DEFAULT '[]',
  enabled INTEGER NOT NULL DEFAULT 1,
  trigger_count INTEGER NOT NULL DEFAULT 0,
  last_triggered_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS inbound_webhook_deliveries (
  id TEXT PRIMARY KEY,
  webhook_id TEXT NOT NULL,
  delivery_key TEXT,
  status TEXT NOT NULL,
  session_id TEXT,
  summary TEXT NOT NULL DEFAULT '',
  payload_excerpt TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_inbound_deliveries_webhook ON inbound_webhook_deliveries(webhook_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_inbound_deliveries_dedupe ON inbound_webhook_deliveries(webhook_id, delivery_key, created_at DESC);
`;

const initializedDbs = new WeakSet<Database.Database>();
const memoryWebhooks = new Map<string, InboundWebhookRecord>();
const memoryDeliveries: InboundWebhookDelivery[] = [];

function shouldUseMemoryOnly(): boolean {
  const isNodeTest =
    process.env.NODE_ENV === 'test'
    || Boolean(process.env.NODE_TEST_CONTEXT)
    || process.execArgv.includes('--test')
    || process.argv.includes('--test');
  return isNodeTest && !process.env.DATABASE_PATH;
}

function openDb(): Database.Database | null {
  if (shouldUseMemoryOnly()) return null;
  try {
    const db = getConnection();
    if (!db.open) return null;
    if (!initializedDbs.has(db)) {
      db.exec(SCHEMA_SQL);
      initializedDbs.add(db);
    }
    return db;
  } catch {
    return null;
  }
}

type WebhookRow = {
  id: string;
  user_id: number;
  name: string;
  secret: string;
  signature_header: string;
  project_id: string;
  project_path: string;
  provider: string;
  model: string | null;
  connection_id: string | null;
  use_worktree: number;
  worktree_prefix: string;
  prompt_template: string;
  dedupe_key_template: string;
  dedupe_window_sec: number;
  filters_json: string;
  enabled: number;
  trigger_count: number;
  last_triggered_at: string | null;
  created_at: string;
  updated_at: string;
};

function rowToWebhook(row: WebhookRow): InboundWebhookRecord {
  let filters: WebhookFilterRule[] = [];
  try {
    const parsed = JSON.parse(row.filters_json || '[]') as unknown;
    if (Array.isArray(parsed)) {
      filters = parsed.filter((f): f is WebhookFilterRule => Boolean(f && typeof f === 'object' && typeof (f as WebhookFilterRule).path === 'string'));
    }
  } catch {
    filters = [];
  }
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    secret: row.secret,
    signatureHeader: row.signature_header || 'x-hub-signature-256',
    projectId: row.project_id,
    projectPath: row.project_path,
    provider: (row.provider as LLMProvider) || 'claude',
    model: row.model ?? null,
    connectionId: row.connection_id ?? null,
    useWorktree: Boolean(row.use_worktree),
    worktreePrefix: row.worktree_prefix || 'webhook',
    promptTemplate: row.prompt_template,
    dedupeKeyTemplate: row.dedupe_key_template || '{{delivery_id}}',
    dedupeWindowSec: Number(row.dedupe_window_sec) || 300,
    filters,
    enabled: Boolean(row.enabled),
    triggerCount: Number(row.trigger_count) || 0,
    lastTriggeredAt: row.last_triggered_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const BLOCKED_DOT_PATH_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function readDotPath(obj: unknown, dotPath: string): unknown {
  if (!dotPath.trim()) return undefined;
  const parts = dotPath.trim().split('.').filter(Boolean);
  let cur: unknown = obj;
  for (const part of parts) {
    if (BLOCKED_DOT_PATH_KEYS.has(part)) {
      return undefined;
    }
    if (cur === null || cur === undefined || typeof cur !== 'object') {
      return undefined;
    }
    if (!Object.prototype.hasOwnProperty.call(cur, part)) {
      return undefined;
    }
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

export function verifyWebhookSignature(
  rawBody: string | Buffer,
  secret: string,
  headers: Record<string, string | string[] | undefined>,
  preferredHeader = 'x-hub-signature-256',
): boolean {
  if (!secret) return false;
  const readHeader = (name: string): string => {
    const val = headers[name.toLowerCase()];
    if (Array.isArray(val)) return val[0] || '';
    return typeof val === 'string' ? val : '';
  };

  // Support Authorization: Bearer <secret> as a simple fallback for custom scripts
  const authHeader = readHeader('authorization').trim();
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    const token = authHeader.slice(7).trim();
    const a = Buffer.from(token);
    const b = Buffer.from(secret);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      return true;
    }
  }

  const candidateHeaders = [
    preferredHeader,
    'x-hub-signature-256',
    'x-mintcli-signature',
    'sentry-hook-signature',
    'linear-signature',
  ];

  const expectedHex = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const expectedBuf = Buffer.from(expectedHex, 'utf8');

  for (const name of candidateHeaders) {
    const rawSig = readHeader(name).trim();
    if (!rawSig) continue;
    const normalized = rawSig.replace(/^sha256=/i, '').trim().toLowerCase();
    const actualBuf = Buffer.from(normalized, 'utf8');
    if (actualBuf.length === expectedBuf.length && crypto.timingSafeEqual(actualBuf, expectedBuf)) {
      return true;
    }
  }
  return false;
}

export function evaluateWebhookFilters(payload: unknown, filters: readonly WebhookFilterRule[]): {
  matched: boolean;
  failedRule?: WebhookFilterRule;
} {
  for (const rule of filters) {
    if (!rule.path.trim()) continue;
    const val = readDotPath(payload, rule.path);
    const str = val === undefined || val === null ? '' : String(val);
    const expected = rule.value ?? '';
    switch (rule.operator) {
      case 'exists':
        if (val === undefined || val === null || str === '') return { matched: false, failedRule: rule };
        break;
      case 'equals':
        if (str !== expected) return { matched: false, failedRule: rule };
        break;
      case 'not_equals':
        if (str === expected) return { matched: false, failedRule: rule };
        break;
      case 'contains':
        if (!str.toLowerCase().includes(expected.toLowerCase())) return { matched: false, failedRule: rule };
        break;
    }
  }
  return { matched: true };
}

export function renderWebhookTemplate(
  template: string,
  context: {
    payload: unknown;
    event: string;
    deliveryId: string;
    webhookName: string;
  },
): string {
  const payloadJson = (() => {
    try {
      return JSON.stringify(context.payload, null, 2).slice(0, 8000);
    } catch {
      return String(context.payload ?? '');
    }
  })();

  return template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_match, expr: string) => {
    if (expr === 'event') return context.event;
    if (expr === 'delivery_id') return context.deliveryId;
    if (expr === 'webhook_name') return context.webhookName;
    if (expr === 'payload_json' || expr === 'payloadJson') return payloadJson;
    const stripped = expr.startsWith('payload.') ? expr.slice(8) : expr;
    const val = readDotPath(context.payload, stripped);
    if (val === undefined || val === null) return '';
    return typeof val === 'object' ? JSON.stringify(val).slice(0, 1200) : String(val);
  });
}

function recordDelivery(delivery: InboundWebhookDelivery): void {
  const db = openDb();
  if (!db) {
    memoryDeliveries.unshift(delivery);
    if (memoryDeliveries.length > 200) memoryDeliveries.length = 200;
    return;
  }
  db.prepare(`
    INSERT INTO inbound_webhook_deliveries (
      id, webhook_id, delivery_key, status, session_id, summary, payload_excerpt, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    delivery.id,
    delivery.webhookId,
    delivery.deliveryKey,
    delivery.status,
    delivery.sessionId,
    delivery.summary,
    delivery.payloadExcerpt,
    delivery.createdAt,
  );
}

function isDuplicateDelivery(webhookId: string, deliveryKey: string, windowSec: number): boolean {
  if (!deliveryKey || windowSec <= 0) return false;
  const cutoffIso = new Date(Date.now() - windowSec * 1000).toISOString();
  const db = openDb();
  if (!db) {
    return memoryDeliveries.some(
      (d) => d.webhookId === webhookId && d.deliveryKey === deliveryKey && d.status === 'triggered' && d.createdAt >= cutoffIso,
    );
  }
  const row = db
    .prepare(
      `SELECT id FROM inbound_webhook_deliveries
       WHERE webhook_id = ? AND delivery_key = ? AND status = 'triggered' AND created_at >= ?
       LIMIT 1`,
    )
    .get(webhookId, deliveryKey, cutoffIso);
  return Boolean(row);
}

export const webhooksService = {
  list(userId: number): InboundWebhookRecord[] {
    const db = openDb();
    if (!db) {
      return Array.from(memoryWebhooks.values())
        .filter((item) => item.userId === userId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    }
    const rows = db
      .prepare('SELECT * FROM inbound_webhooks WHERE user_id = ? ORDER BY created_at DESC')
      .all(userId) as WebhookRow[];
    return rows.map(rowToWebhook);
  },

  getById(id: string): InboundWebhookRecord | null {
    const db = openDb();
    if (!db) return memoryWebhooks.get(id) ?? null;
    const row = db.prepare('SELECT * FROM inbound_webhooks WHERE id = ?').get(id) as WebhookRow | undefined;
    return row ? rowToWebhook(row) : null;
  },

  create(input: {
    userId: number;
    name: string;
    projectId: string;
    projectPath?: string;
    provider?: LLMProvider;
    model?: string | null;
    connectionId?: string | null;
    useWorktree?: boolean;
    worktreePrefix?: string;
    promptTemplate: string;
    dedupeKeyTemplate?: string;
    dedupeWindowSec?: number;
    signatureHeader?: string;
    filters?: WebhookFilterRule[];
    enabled?: boolean;
  }): InboundWebhookRecord {
    const name = input.name.trim();
    const projectId = input.projectId.trim();
    const promptTemplate = input.promptTemplate.trim();
    if (!name || !projectId || !promptTemplate) {
      throw new AppError('name, projectId, and promptTemplate are required.', {
        code: 'WEBHOOK_FIELDS_REQUIRED',
        statusCode: 400,
      });
    }
    const resolvedProjectPath = input.projectPath?.trim() || projectsDb.getProjectPathById(projectId) || '';
    if (!resolvedProjectPath) {
      throw new AppError(`Project not found: ${projectId}`, { code: 'PROJECT_NOT_FOUND', statusCode: 404 });
    }
    const now = new Date().toISOString();
    const record: InboundWebhookRecord = {
      id: `wh_${crypto.randomBytes(10).toString('hex')}`,
      userId: input.userId,
      name,
      secret: `whsec_${crypto.randomBytes(20).toString('hex')}`,
      signatureHeader: (input.signatureHeader || 'x-hub-signature-256').trim().toLowerCase(),
      projectId,
      projectPath: resolvedProjectPath,
      provider: input.provider || 'claude',
      model: input.model?.trim() || null,
      connectionId: input.connectionId?.trim() || null,
      useWorktree: Boolean(input.useWorktree),
      worktreePrefix: (input.worktreePrefix || 'webhook').trim().replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 24) || 'webhook',
      promptTemplate,
      dedupeKeyTemplate: (input.dedupeKeyTemplate || '{{delivery_id}}').trim(),
      dedupeWindowSec: Math.min(86_400, Math.max(0, Number(input.dedupeWindowSec ?? 300))),
      filters: Array.isArray(input.filters) ? input.filters.slice(0, 20) : [],
      enabled: input.enabled !== false,
      triggerCount: 0,
      lastTriggeredAt: null,
      createdAt: now,
      updatedAt: now,
    };

    const db = openDb();
    if (!db) {
      memoryWebhooks.set(record.id, record);
      return record;
    }
    db.prepare(`
      INSERT INTO inbound_webhooks (
        id, user_id, name, secret, signature_header, project_id, project_path,
        provider, model, connection_id, use_worktree, worktree_prefix,
        prompt_template, dedupe_key_template, dedupe_window_sec, filters_json,
        enabled, trigger_count, last_triggered_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.id,
      record.userId,
      record.name,
      record.secret,
      record.signatureHeader,
      record.projectId,
      record.projectPath,
      record.provider,
      record.model,
      record.connectionId,
      record.useWorktree ? 1 : 0,
      record.worktreePrefix,
      record.promptTemplate,
      record.dedupeKeyTemplate,
      record.dedupeWindowSec,
      JSON.stringify(record.filters),
      record.enabled ? 1 : 0,
      record.triggerCount,
      record.lastTriggeredAt,
      record.createdAt,
      record.updatedAt,
    );
    return record;
  },

  update(userId: number, id: string, patch: Record<string, unknown>): InboundWebhookRecord {
    const existing = this.getById(id);
    if (!existing || existing.userId !== userId) {
      throw new AppError('Webhook not found.', { code: 'WEBHOOK_NOT_FOUND', statusCode: 404 });
    }
    const next: InboundWebhookRecord = {
      ...existing,
      name: typeof patch.name === 'string' && patch.name.trim() ? patch.name.trim() : existing.name,
      provider: typeof patch.provider === 'string' ? (patch.provider as LLMProvider) : existing.provider,
      model: patch.model === null ? null : typeof patch.model === 'string' ? (patch.model.trim() || null) : existing.model,
      connectionId: patch.connectionId === null ? null : typeof patch.connectionId === 'string' ? (patch.connectionId.trim() || null) : existing.connectionId,
      useWorktree: typeof patch.useWorktree === 'boolean' ? patch.useWorktree : existing.useWorktree,
      promptTemplate: typeof patch.promptTemplate === 'string' && patch.promptTemplate.trim() ? patch.promptTemplate.trim() : existing.promptTemplate,
      dedupeKeyTemplate: typeof patch.dedupeKeyTemplate === 'string' ? patch.dedupeKeyTemplate.trim() : existing.dedupeKeyTemplate,
      dedupeWindowSec: patch.dedupeWindowSec !== undefined ? Math.min(86_400, Math.max(0, Number(patch.dedupeWindowSec) || 0)) : existing.dedupeWindowSec,
      filters: Array.isArray(patch.filters) ? (patch.filters as WebhookFilterRule[]).slice(0, 20) : existing.filters,
      enabled: typeof patch.enabled === 'boolean' ? patch.enabled : existing.enabled,
      updatedAt: new Date().toISOString(),
    };
    const db = openDb();
    if (!db) {
      memoryWebhooks.set(next.id, next);
      return next;
    }
    db.prepare(`
      UPDATE inbound_webhooks SET
        name = ?, provider = ?, model = ?, connection_id = ?, use_worktree = ?,
        prompt_template = ?, dedupe_key_template = ?, dedupe_window_sec = ?,
        filters_json = ?, enabled = ?, updated_at = ?
      WHERE id = ?
    `).run(
      next.name,
      next.provider,
      next.model,
      next.connectionId,
      next.useWorktree ? 1 : 0,
      next.promptTemplate,
      next.dedupeKeyTemplate,
      next.dedupeWindowSec,
      JSON.stringify(next.filters),
      next.enabled ? 1 : 0,
      next.updatedAt,
      next.id,
    );
    return next;
  },

  delete(userId: number, id: string): boolean {
    const existing = this.getById(id);
    if (!existing || existing.userId !== userId) return false;
    const db = openDb();
    if (!db) {
      memoryWebhooks.delete(id);
      return true;
    }
    db.prepare('DELETE FROM inbound_webhooks WHERE id = ? AND user_id = ?').run(id, userId);
    db.prepare('DELETE FROM inbound_webhook_deliveries WHERE webhook_id = ?').run(id);
    return true;
  },

  listDeliveries(userId: number, webhookId?: string, limit = 30): InboundWebhookDelivery[] {
    const owned = new Set(this.list(userId).map((w) => w.id));
    if (webhookId && !owned.has(webhookId)) return [];
    const db = openDb();
    if (!db) {
      return memoryDeliveries
        .filter((d) => (webhookId ? d.webhookId === webhookId : owned.has(d.webhookId)))
        .slice(0, limit);
    }
    const rows = webhookId
      ? (db.prepare('SELECT * FROM inbound_webhook_deliveries WHERE webhook_id = ? ORDER BY created_at DESC LIMIT ?').all(webhookId, limit) as Array<Record<string, unknown>>)
      : (db.prepare('SELECT * FROM inbound_webhook_deliveries ORDER BY created_at DESC LIMIT ?').all(limit * 2) as Array<Record<string, unknown>>);
    return rows
      .filter((r) => owned.has(String(r.webhook_id)))
      .slice(0, limit)
      .map((r) => ({
        id: String(r.id),
        webhookId: String(r.webhook_id),
        deliveryKey: r.delivery_key ? String(r.delivery_key) : null,
        status: String(r.status) as InboundWebhookDelivery['status'],
        sessionId: r.session_id ? String(r.session_id) : null,
        summary: String(r.summary || ''),
        payloadExcerpt: String(r.payload_excerpt || ''),
        createdAt: String(r.created_at),
      }));
  },

  async ingest(input: {
    webhookId: string;
    rawBody: string | Buffer;
    payload: unknown;
    headers: Record<string, string | string[] | undefined>;
    skipSignatureCheck?: boolean;
  }): Promise<InboundWebhookDelivery> {
    const webhook = this.getById(input.webhookId);
    if (!webhook) {
      throw new AppError('Webhook not found.', { code: 'WEBHOOK_NOT_FOUND', statusCode: 404 });
    }
    if (!webhook.enabled) {
      throw new AppError('Webhook is disabled.', { code: 'WEBHOOK_DISABLED', statusCode: 403 });
    }

    const now = new Date().toISOString();
    const deliveryId = String(
      input.headers['x-github-delivery']
      || input.headers['x-mintcli-delivery']
      || input.headers['x-request-id']
      || crypto.randomUUID(),
    );
    const event = String(
      input.headers['x-github-event']
      || input.headers['x-mintcli-event']
      || input.headers['sentry-hook-resource']
      || 'webhook',
    );
    const excerpt = (() => {
      try {
        return JSON.stringify(input.payload).slice(0, 400);
      } catch {
        return '';
      }
    })();

    if (!input.skipSignatureCheck) {
      const valid = verifyWebhookSignature(input.rawBody, webhook.secret, input.headers, webhook.signatureHeader);
      if (!valid) {
        const rejected: InboundWebhookDelivery = {
          id: crypto.randomUUID(),
          webhookId: webhook.id,
          deliveryKey: deliveryId,
          status: 'rejected',
          sessionId: null,
          summary: 'Invalid HMAC signature or Bearer token.',
          payloadExcerpt: excerpt,
          createdAt: now,
        };
        recordDelivery(rejected);
        throw new AppError('Invalid webhook signature.', { code: 'WEBHOOK_SIGNATURE_INVALID', statusCode: 401 });
      }
    }

    const filterOutcome = evaluateWebhookFilters(input.payload, webhook.filters);
    if (!filterOutcome.matched) {
      const filtered: InboundWebhookDelivery = {
        id: crypto.randomUUID(),
        webhookId: webhook.id,
        deliveryKey: deliveryId,
        status: 'filtered',
        sessionId: null,
        summary: `Filtered out by rule: ${filterOutcome.failedRule?.path} ${filterOutcome.failedRule?.operator} ${filterOutcome.failedRule?.value ?? ''}`.trim(),
        payloadExcerpt: excerpt,
        createdAt: now,
      };
      recordDelivery(filtered);
      return filtered;
    }

    const dedupeKey = renderWebhookTemplate(webhook.dedupeKeyTemplate || '{{delivery_id}}', {
      payload: input.payload,
      event,
      deliveryId,
      webhookName: webhook.name,
    }).trim() || deliveryId;

    if (isDuplicateDelivery(webhook.id, dedupeKey, webhook.dedupeWindowSec)) {
      const deduped: InboundWebhookDelivery = {
        id: crypto.randomUUID(),
        webhookId: webhook.id,
        deliveryKey: dedupeKey,
        status: 'deduplicated',
        sessionId: null,
        summary: `Duplicate delivery skipped (${dedupeKey}).`,
        payloadExcerpt: excerpt,
        createdAt: now,
      };
      recordDelivery(deduped);
      return deduped;
    }

    const prompt = renderWebhookTemplate(webhook.promptTemplate, {
      payload: input.payload,
      event,
      deliveryId,
      webhookName: webhook.name,
    });

    let targetPath = webhook.projectPath;
    if (webhook.useWorktree) {
      const branch = `${webhook.worktreePrefix}/${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
      try {
        const wt = await worktreeServices.createAndOpen({
          projectPath: webhook.projectPath,
          branch,
          baseBranch: null,
        });
        targetPath = wt.worktreePath;
      } catch {
        // Fall back to projectPath if repository cannot create worktree (e.g. non-git dir).
      }
    }

    const sessionId = crypto.randomUUID();
    try {
      sessionsDb.createAppSession(
        sessionId,
        webhook.provider,
        targetPath,
        `[Webhook] ${webhook.name} · ${event}`,
      );
    } catch {
      // Allow test runs without full DB.
    }

    const delivery: InboundWebhookDelivery = {
      id: crypto.randomUUID(),
      webhookId: webhook.id,
      deliveryKey: dedupeKey,
      status: 'triggered',
      sessionId,
      summary: `Triggered ${webhook.provider} session on ${targetPath}`,
      payloadExcerpt: excerpt,
      createdAt: now,
    };
    recordDelivery(delivery);

    const db = openDb();
    if (db) {
      db.prepare('UPDATE inbound_webhooks SET trigger_count = trigger_count + 1, last_triggered_at = ?, updated_at = ? WHERE id = ?')
        .run(now, now, webhook.id);
    } else {
      const mem = memoryWebhooks.get(webhook.id);
      if (mem) {
        mem.triggerCount += 1;
        mem.lastTriggeredAt = now;
        mem.updatedAt = now;
      }
    }

    if (!shouldUseMemoryOnly()) {
      void queueOrRunDetachedChatTurn(
        {
          sessionId,
          userId: webhook.userId,
          content: prompt,
          options: {
            ...(webhook.model ? { model: webhook.model } : {}),
            ...(webhook.connectionId ? { connectionId: webhook.connectionId } : {}),
          },
        },
        { runtime: providerRuntimeService },
      ).catch((error) => {
        console.warn('[Webhooks] Detached turn dispatch failed:', error);
      });
    }

    return delivery;
  },

  resetForTests(): void {
    memoryWebhooks.clear();
    memoryDeliveries.length = 0;
  },
};
