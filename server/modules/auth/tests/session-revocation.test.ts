import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, userDb } from '@/modules/database/index.js';

/**
 * Logging out used to be purely client-side: a copied token kept working for
 * its full lifetime and auto-refresh could extend it indefinitely. A logout
 * now revokes the sign-in id that the token and all its refreshes share.
 */
test('a logged-out sign-in is refused over HTTP and WebSocket, other sign-ins keep working', async () => {
  const previous = { DATABASE_PATH: process.env.DATABASE_PATH, JWT_SECRET: process.env.JWT_SECRET };
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'auth-session-revocation-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  process.env.JWT_SECRET = 'test-secret-for-session-revocation';
  await initializeDatabase();
  try {
    const { authenticateToken, authenticateWebSocket, generateToken, revokeAuthSession } = await import('../auth.middleware.js');
    const created = userDb.createUser('alice', 'hash');
    const user = { id: Number(created.id), username: 'alice' };

    const runHttp = async (token: string) => {
      let status = 200;
      let passed = false;
      const req = { headers: { authorization: `Bearer ${token}` }, query: {} } as never;
      const res = {
        setHeader: () => undefined,
        status(code: number) { status = code; return this; },
        json: () => undefined,
      } as never;
      await authenticateToken(req, res, () => { passed = true; });
      return passed ? 200 : status;
    };

    const loggedOut = generateToken(user, 'sign-in-a');
    const refreshedBeforeLogout = generateToken(user, 'sign-in-a');
    const otherDevice = generateToken(user, 'sign-in-b');
    assert.equal(await runHttp(loggedOut), 200);

    revokeAuthSession('sign-in-a');

    assert.equal(await runHttp(loggedOut), 401);
    assert.equal(await runHttp(refreshedBeforeLogout), 401, 'refreshed tokens share the revoked sign-in');
    assert.equal(authenticateWebSocket(loggedOut), null);
    assert.equal(await runHttp(otherDevice), 200, 'logging out one device leaves other sign-ins alone');
    assert.ok(authenticateWebSocket(otherDevice));
  } finally {
    closeConnection();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
});
