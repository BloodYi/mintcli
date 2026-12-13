import { randomUUID } from 'node:crypto';

import { getConnection } from '@/modules/database/connection.js';

export type ScheduledMessageStatus = 'pending' | 'processing' | 'sent' | 'failed' | 'cancelled';

export type ScheduledMessageRow = {
  id: string;
  user_id: number;
  session_id: string;
  content: string;
  options: string;
  scheduled_for: string;
  status: ScheduledMessageStatus;
  failure_reason: string | null;
  created_at: string;
  updated_at: string;
};

const COLUMNS =
  'id, user_id, session_id, content, options, scheduled_for, status, failure_reason, created_at, updated_at';

export const scheduledMessagesDb = {
  create(input: {
    userId: number;
    sessionId: string;
    content: string;
    options: unknown;
    scheduledFor: Date;
    processing?: boolean;
  }): ScheduledMessageRow {
    const db = getConnection();
    const id = randomUUID();

    db.prepare(
      `INSERT INTO scheduled_messages (id, user_id, session_id, content, options, scheduled_for, status)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.userId,
      input.sessionId,
      input.content,
      JSON.stringify(input.options ?? {}),
      input.scheduledFor.toISOString(),
      input.processing ? 'processing' : 'pending',
    );

    return db.prepare(`SELECT ${COLUMNS} FROM scheduled_messages WHERE id = ?`).get(id) as ScheduledMessageRow;
  },

  /** Everything still to come or recently resolved, newest schedule first. */
  listForSession(userId: number, sessionId: string): ScheduledMessageRow[] {
    return getConnection()
      .prepare(
        `SELECT ${COLUMNS} FROM scheduled_messages
         WHERE user_id = ? AND session_id = ?
         ORDER BY scheduled_for ASC`,
      )
      .all(userId, sessionId) as ScheduledMessageRow[];
  },

  listPendingForUser(userId: number): ScheduledMessageRow[] {
    return getConnection()
      .prepare(
        `SELECT ${COLUMNS} FROM scheduled_messages
         WHERE user_id = ? AND status = 'pending'
         ORDER BY scheduled_for ASC`,
      )
      .all(userId) as ScheduledMessageRow[];
  },

  history(userId: number): ScheduledMessageRow[] {
    return getConnection()
      .prepare(
        `SELECT ${COLUMNS} FROM scheduled_messages WHERE user_id = ?
      ORDER BY CASE status WHEN 'processing' THEN 0 WHEN 'pending' THEN 1 WHEN 'failed' THEN 2 ELSE 3 END,
      CASE WHEN status = 'pending' THEN scheduled_for END, updated_at DESC LIMIT 500`,
      )
      .all(userId) as ScheduledMessageRow[];
  },

  retry(userId: number, id: string, content?: string): string | undefined {
    const row = getConnection()
      .prepare(
        `UPDATE scheduled_messages SET status='pending',
      failure_reason=NULL, scheduled_for=?, updated_at=CURRENT_TIMESTAMP, content=COALESCE(?,content)
      WHERE id=? AND user_id=? AND status='failed' RETURNING session_id`,
      )
      .get(new Date().toISOString(), content ?? null, id, userId) as { session_id: string } | undefined;
    return row?.session_id;
  },

  // A crash leaves delivery ambiguous. Require explicit retry to avoid running a command twice.
  recoverInterrupted(): void {
    getConnection()
      .prepare(
        `UPDATE scheduled_messages SET status='failed', updated_at=CURRENT_TIMESTAMP,
      failure_reason='服务中断，执行结果未知，请核对会话后再重试' WHERE status='processing'`,
      )
      .run();
  },

  claimDue(now: Date, limit: number): ScheduledMessageRow[] {
    const db = getConnection();
    return db
      .transaction(() => {
        const due = db
          .prepare(
            `SELECT ${COLUMNS} FROM scheduled_messages
        WHERE status='pending' AND scheduled_for<=? AND session_id NOT IN
        (SELECT session_id FROM scheduled_messages WHERE status='processing')
        ORDER BY scheduled_for, rowid`,
          )
          .all(now.toISOString()) as ScheduledMessageRow[];
        const selected = new Set<string>();
        const claim = db.prepare(
          "UPDATE scheduled_messages SET status='processing', updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='pending'",
        );
        return due.filter((row) => {
          if (!selected.has(row.session_id) && selected.size >= limit) return false;
          selected.add(row.session_id);
          return claim.run(row.id).changes === 1;
        });
      })
      .immediate();
  },

  finish(id: string): void {
    getConnection()
      .prepare(
        "UPDATE scheduled_messages SET status='sent', updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='processing'",
      )
      .run(id);
  },

  postpone(id: string, until: Date): void {
    getConnection()
      .prepare(
        "UPDATE scheduled_messages SET status='pending', scheduled_for=?, updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='processing'",
      )
      .run(until.toISOString(), id);
  },

  discardClaim(id: string): void {
    getConnection().prepare("DELETE FROM scheduled_messages WHERE id=? AND status='processing'").run(id);
  },

  markFailed(id: string, reason: string): void {
    getConnection()
      .prepare(
        `UPDATE scheduled_messages
         SET status = 'failed', failure_reason = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
      )
      .run(reason.slice(0, 500), id);
  },

  /**
   * Cancels a pending message, or dismisses a failed one so its banner goes
   * away. Returns the session it belonged to, so that session's banner can be
   * refreshed everywhere it is open, or null when it had already fired
   * successfully (or is not this user's).
   */
  cancel(userId: number, id: string): string | null {
    const row = getConnection()
      .prepare(
        `UPDATE scheduled_messages
         SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND user_id = ? AND status IN ('pending', 'failed')
         RETURNING session_id`,
      )
      .get(id, userId) as { session_id: string } | undefined;

    return row?.session_id ?? null;
  },
};
