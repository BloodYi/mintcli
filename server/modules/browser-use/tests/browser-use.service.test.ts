import assert from 'node:assert/strict';
import test from 'node:test';

import { browserUseService } from '@/modules/browser-use/browser-use.service.js';

test('browser monitor list starts empty without agent sessions', async () => {
  const sessions = await browserUseService.listSessions();

  assert.deepEqual(sessions, []);
});

test('getSession returns null for unknown session ids and prepareRunForSession respects enabled setting', async () => {
  const missing = await browserUseService.getSession('does-not-exist');
  assert.equal(missing, null);

  const original = await browserUseService.getSettings();
  try {
    const injection = browserUseService.prepareRunForSession({
      sessionId: 'chat-session-42',
      provider: 'antigravity',
    });
    if (original.enabled) {
      assert.ok(injection?.extraMcpServers?.['mintcli-browser']);
      assert.equal(
        injection?.extraMcpServers?.['mintcli-browser']?.env?.MINTCLI_BROWSER_USE_CHAT_SESSION_ID,
        'chat-session-42',
      );
      assert.equal(injection?.browserUseAutoAllow, true);
    } else {
      assert.equal(injection, null);
    }
  } finally {
    // No settings mutation performed.
  }
});
