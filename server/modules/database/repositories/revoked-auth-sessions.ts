/**
 * Revoked auth sessions repository.
 *
 * Remembers sign-ins that were explicitly logged out so every JWT carrying
 * that session id is refused, including tokens copied before the logout.
 */

import { getConnection } from '@/modules/database/connection.js';

export const revokedAuthSessionsDb = {
  /** Marks a session id revoked until `expiresAtSeconds`, pruning rows that no longer matter. */
  revoke(sessionId: string, expiresAtSeconds: number): void {
    const db = getConnection();
    const nowSeconds = Math.floor(Date.now() / 1000);
    db.prepare('DELETE FROM revoked_auth_sessions WHERE expires_at < ?').run(nowSeconds);
    db.prepare(
      'INSERT INTO revoked_auth_sessions (session_id, expires_at) VALUES (?, ?) '
      + 'ON CONFLICT(session_id) DO UPDATE SET expires_at = MAX(expires_at, excluded.expires_at)'
    ).run(sessionId, expiresAtSeconds);
  },

  /** True when the session id was logged out. Checked on every authenticated request. */
  isRevoked(sessionId: string): boolean {
    const db = getConnection();
    return db
      .prepare('SELECT 1 FROM revoked_auth_sessions WHERE session_id = ?')
      .get(sessionId) !== undefined;
  },
};
