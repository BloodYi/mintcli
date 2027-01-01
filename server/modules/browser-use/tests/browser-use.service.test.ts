import assert from 'node:assert/strict';
import test from 'node:test';

import { appConfigDb } from '@/modules/database/index.js';
import { providerMcpService } from '@/modules/providers/index.js';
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

test('browser integration registers and removes only its own MCP entry', async t => {
  t.mock.method(appConfigDb, 'get', () => 'fixture-token');
  const added = t.mock.method(providerMcpService, 'addMcpServerToAllProviders', async () => []);
  const removed = t.mock.method(providerMcpService, 'removeMcpServerFromAllProviders', async () => []);

  const result = await browserUseService.registerAgentMcp();
  assert.equal(result.name, 'mintcli-browser');
  assert.equal(removed.mock.callCount(), 0);
  assert.equal(added.mock.callCount(), 1);
  const entry = added.mock.calls[0].arguments[0];
  assert.ok(entry);
  assert.equal(entry.name, 'mintcli-browser');
  assert.deepEqual(Object.keys(entry.env ?? {}).sort(), ['MINTCLI_BROWSER_USE_API_URL', 'MINTCLI_BROWSER_USE_MCP_TOKEN']);
  assert.equal(entry.env?.MINTCLI_BROWSER_USE_MCP_TOKEN, 'fixture-token');

  await browserUseService.unregisterAgentMcp();
  assert.deepEqual(removed.mock.calls.map(call => call.arguments[0]), [{ name: 'mintcli-browser', scope: 'user' }]);
});
