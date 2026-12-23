import { randomBytes, randomUUID } from 'node:crypto';

import type Database from 'better-sqlite3';

import { getConnection, sessionsDb } from '@/modules/database/index.js';
import { providerRuntimeService, sessionsService } from '@/modules/providers/index.js';
import {
  chatRunRegistry,
  connectedClients,
  lastTurnSettings,
  queueOrRunDetachedChatTurn,
  WS_OPEN_STATE,
} from '@/modules/websocket/index.js';
import { AppError } from '@/shared/utils.js';

export type GuestLinkRecord = {
  token: string;
  sessionId: string;
  allowProposals: boolean;
  expiresAt: string;
  revokedAt: string | null;
  createdAt: string;
};

export type GuestProposalRecord = {
  id: string;
  linkToken: string;
  sessionId: string;
  guestName: string;
  message: string;
  status: 'pending' | 'approved' | 'rejected';
  createdAt: string;
  resolvedAt: string | null;
};

const DEFAULT_TTL_HOURS = 24;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS guest_links (
  token TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  allow_proposals INTEGER NOT NULL DEFAULT 1,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_guest_links_session ON guest_links(session_id);

CREATE TABLE IF NOT EXISTS guest_proposals (
  id TEXT PRIMARY KEY,
  link_token TEXT NOT NULL,
  session_id TEXT NOT NULL,
  guest_name TEXT NOT NULL,
  message TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_guest_proposals_session ON guest_proposals(session_id, status);
`;

const initializedDbs = new WeakSet<Database.Database>();
const memoryLinks = new Map<string, GuestLinkRecord>();
const memoryProposals = new Map<string, GuestProposalRecord>();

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

function mapLink(row: Record<string, unknown>): GuestLinkRecord {
  return {
    token: String(row.token),
    sessionId: String(row.session_id),
    allowProposals: Number(row.allow_proposals) === 1,
    expiresAt: String(row.expires_at),
    revokedAt: row.revoked_at != null ? String(row.revoked_at) : null,
    createdAt: String(row.created_at),
  };
}

function mapProposal(row: Record<string, unknown>): GuestProposalRecord {
  return {
    id: String(row.id),
    linkToken: String(row.link_token),
    sessionId: String(row.session_id),
    guestName: String(row.guest_name),
    message: String(row.message),
    status: String(row.status) as GuestProposalRecord['status'],
    createdAt: String(row.created_at),
    resolvedAt: row.resolved_at != null ? String(row.resolved_at) : null,
  };
}

function validateActiveLink(token: string): GuestLinkRecord {
  const link = guestLinksService.getLinkByToken(token);
  if (!link) {
    throw new AppError('Guest link is invalid.', { code: 'GUEST_LINK_INVALID', statusCode: 404 });
  }
  if (link.revokedAt) {
    throw new AppError('Guest link has been revoked.', { code: 'GUEST_LINK_REVOKED', statusCode: 410 });
  }
  if (Date.parse(link.expiresAt) <= Date.now()) {
    throw new AppError('Guest link has expired.', { code: 'GUEST_LINK_EXPIRED', statusCode: 410 });
  }
  return link;
}

export const guestLinksService = {
  createLink(input: { sessionId: string; ttlHours?: number; allowProposals?: boolean }): GuestLinkRecord {
    const sessionId = String(input.sessionId || '').trim();
    if (!sessionId) {
      throw new AppError('sessionId is required.', { code: 'SESSION_ID_REQUIRED', statusCode: 400 });
    }
    const ttlHours = Number.isFinite(Number(input.ttlHours))
      ? Math.min(168, Math.max(1, Math.round(Number(input.ttlHours))))
      : DEFAULT_TTL_HOURS;
    const now = Date.now();
    const record: GuestLinkRecord = {
      token: randomBytes(24).toString('base64url'),
      sessionId,
      allowProposals: input.allowProposals !== false,
      expiresAt: new Date(now + ttlHours * 60 * 60 * 1000).toISOString(),
      revokedAt: null,
      createdAt: new Date(now).toISOString(),
    };
    const db = openDb();
    if (!db) {
      memoryLinks.set(record.token, record);
      return record;
    }
    db.prepare(`
      INSERT INTO guest_links (token, session_id, allow_proposals, expires_at, revoked_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      record.token,
      record.sessionId,
      record.allowProposals ? 1 : 0,
      record.expiresAt,
      record.revokedAt,
      record.createdAt,
    );
    return record;
  },

  getLinkByToken(token: string): GuestLinkRecord | null {
    const clean = token.trim();
    if (!clean) return null;
    const db = openDb();
    if (!db) return memoryLinks.get(clean) ?? null;
    const row = db
      .prepare('SELECT * FROM guest_links WHERE token = ? LIMIT 1')
      .get(clean) as Record<string, unknown> | undefined;
    return row ? mapLink(row) : null;
  },

  listLinksForSession(sessionId: string): GuestLinkRecord[] {
    const db = openDb();
    if (!db) {
      return Array.from(memoryLinks.values()).filter((l) => l.sessionId === sessionId);
    }
    const rows = db
      .prepare('SELECT * FROM guest_links WHERE session_id = ? ORDER BY created_at DESC LIMIT 20')
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map(mapLink);
  },

  revokeLink(token: string): boolean {
    const now = new Date().toISOString();
    const db = openDb();
    if (!db) {
      const existing = memoryLinks.get(token);
      if (!existing) return false;
      memoryLinks.set(token, { ...existing, revokedAt: now });
      return true;
    }
    const info = db.prepare('UPDATE guest_links SET revoked_at = ? WHERE token = ?').run(now, token);
    return Number(info.changes ?? 0) > 0;
  },

  async getGuestViewPayload(token: string) {
    const link = validateActiveLink(token);
    const session = sessionsDb.getSessionById(link.sessionId);
    const history = await sessionsService
      .fetchHistory(link.sessionId, { limit: 100, offset: 0 })
      .catch(() => ({ messages: [], total: 0 }));
    const proposals = this.listProposalsForSession(link.sessionId).filter((p) => p.linkToken === link.token);

    // Strip internal/tool secrets if any, keeping readable conversation turns
    const publicMessages = history.messages
      .filter((m) => m.kind === 'text' || m.kind === 'error' || m.kind === 'tool_use')
      .map((m) => ({
        id: m.id,
        kind: m.kind,
        role: m.role,
        content: m.kind === 'text' || m.kind === 'error' ? m.content : undefined,
        toolName: m.kind === 'tool_use' ? m.toolName : undefined,
        status: m.kind === 'tool_use' ? m.status : undefined,
        timestamp: m.timestamp,
      }));

    return {
      sessionId: link.sessionId,
      title: session?.custom_name || 'Shared Session',
      provider: session?.provider || 'claude',
      isProcessing: chatRunRegistry.isProcessing(link.sessionId),
      allowProposals: link.allowProposals,
      expiresAt: link.expiresAt,
      messages: publicMessages,
      proposals,
    };
  },

  submitProposal(token: string, input: { guestName?: string; message: string }): GuestProposalRecord {
    const link = validateActiveLink(token);
    if (!link.allowProposals) {
      throw new AppError('This guest link is read-only and does not accept message proposals.', {
        code: 'GUEST_PROPOSALS_DISABLED',
        statusCode: 403,
      });
    }
    const message = String(input.message || '').trim();
    if (!message) {
      throw new AppError('Message is required.', { code: 'MESSAGE_REQUIRED', statusCode: 400 });
    }
    const record: GuestProposalRecord = {
      id: randomUUID(),
      linkToken: link.token,
      sessionId: link.sessionId,
      guestName: (input.guestName || 'Guest').trim().slice(0, 60) || 'Guest',
      message: message.slice(0, 4000),
      status: 'pending',
      createdAt: new Date().toISOString(),
      resolvedAt: null,
    };
    const db = openDb();
    if (!db) {
      memoryProposals.set(record.id, record);
    } else {
      db.prepare(`
        INSERT INTO guest_proposals (id, link_token, session_id, guest_name, message, status, created_at, resolved_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        record.id,
        record.linkToken,
        record.sessionId,
        record.guestName,
        record.message,
        record.status,
        record.createdAt,
        record.resolvedAt,
      );
    }
    broadcast({
      kind: 'guest_proposal_updated',
      sessionId: record.sessionId,
      proposal: record,
    });
    return record;
  },

  listProposalsForSession(sessionId: string): GuestProposalRecord[] {
    const db = openDb();
    if (!db) {
      return Array.from(memoryProposals.values())
        .filter((p) => p.sessionId === sessionId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    }
    const rows = db
      .prepare('SELECT * FROM guest_proposals WHERE session_id = ? ORDER BY created_at DESC LIMIT 50')
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map(mapProposal);
  },

  /** Decides a pending proposal. One already decided is returned as it stands, so a double click cannot send it twice. */
  async resolveProposal(
    proposalId: string,
    decision: 'approved' | 'rejected',
    userId: string | number | null,
  ): Promise<GuestProposalRecord> {
    const db = openDb();
    const existing = db
      ? (() => {
          const row = db
            .prepare('SELECT * FROM guest_proposals WHERE id = ? LIMIT 1')
            .get(proposalId) as Record<string, unknown> | undefined;
          return row ? mapProposal(row) : null;
        })()
      : memoryProposals.get(proposalId) ?? null;

    if (!existing) {
      throw new AppError('Guest proposal not found.', { code: 'PROPOSAL_NOT_FOUND', statusCode: 404 });
    }
    if (existing.status !== 'pending') {
      return existing;
    }
    const now = new Date().toISOString();
    const updated: GuestProposalRecord = {
      ...existing,
      status: decision,
      resolvedAt: now,
    };
    if (!db) {
      memoryProposals.set(updated.id, updated);
    } else {
      db.prepare('UPDATE guest_proposals SET status = ?, resolved_at = ? WHERE id = ?').run(
        updated.status,
        updated.resolvedAt,
        updated.id,
      );
    }
    broadcast({
      kind: 'guest_proposal_updated',
      sessionId: updated.sessionId,
      proposal: updated,
    });

    if (decision === 'approved') {
      const session = sessionsDb.getSessionById(updated.sessionId);
      void queueOrRunDetachedChatTurn(
        {
          sessionId: updated.sessionId,
          userId,
          content: `[Guest Message Approved · ${updated.guestName}]\n${updated.message}`,
          options: {
            ...lastTurnSettings(updated.sessionId, { permissions: false }),
            ...(session?.project_path ? { cwd: session.project_path, projectPath: session.project_path } : {}),
          },
        },
        { runtime: providerRuntimeService },
      ).catch((error) => {
        console.warn('[GuestLinks] Failed to dispatch approved guest proposal:', error instanceof Error ? error.message : error);
      });
    }

    return updated;
  },

  _resetForTests(): void {
    memoryLinks.clear();
    memoryProposals.clear();
  },
};
