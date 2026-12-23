import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import express from 'express';

import { sessionsDb } from '@/modules/database/index.js';
import { providerRuntimeService, sessionsService } from '@/modules/providers/index.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';
import { AppError } from '@/shared/utils.js';

import {
  EXTERNAL_MCP_TOOLS,
  MCP_SERVER_INSTRUCTIONS,
  MCP_VPS_INSTRUCTIONS,
  VPS_MCP_TOOLS,
  createExternalMcpRouter,
  createOAuthPublicRouter,
  externalMcpRoutes,
  externalMcpService,
  oauthStore,
} from '../index.js';

function createMcpApp() {
  const app = express();
  app.use(express.json());
  app.use(createOAuthPublicRouter());
  app.use('/mcp/vps', createExternalMcpRouter({ surface: 'vps' }));
  app.use('/mcp', externalMcpRoutes);
  app.use('/api/external-mcp', externalMcpRoutes);
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err instanceof AppError) {
      res.status(err.statusCode).json({
        success: false,
        error: { code: err.code, message: err.message, details: err.details },
      });
      return;
    }
    res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR', message: String(err) } });
  });
  return app;
}

async function withMcpServer(run: (baseUrl: string) => Promise<void>): Promise<void> {
  const app = createMcpApp();
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address() as AddressInfo;
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('MCP_SERVER_INSTRUCTIONS and MCP_VPS_INSTRUCTIONS stay within 512 chars and all 32 tools declare annotations', () => {
  assert.ok(MCP_SERVER_INSTRUCTIONS.length <= 512, `Instructions too long: ${MCP_SERVER_INSTRUCTIONS.length}`);
  assert.ok(MCP_VPS_INSTRUCTIONS.length <= 512, `VPS instructions too long: ${MCP_VPS_INSTRUCTIONS.length}`);
  assert.equal(EXTERNAL_MCP_TOOLS.length, 32);
  assert.equal(VPS_MCP_TOOLS.length, 15);
  for (const tool of EXTERNAL_MCP_TOOLS) {
    assert.ok(tool.annotations, `Missing annotations on ${tool.name}`);
    assert.equal(typeof tool.annotations.readOnlyHint, 'boolean');
    assert.equal(typeof tool.annotations.destructiveHint, 'boolean');
    assert.equal(typeof tool.annotations.idempotentHint, 'boolean');
    assert.equal(typeof tool.annotations.openWorldHint, 'boolean');
  }
  const abortTool = EXTERNAL_MCP_TOOLS.find((t) => t.name === 'mintcli_abort_thread');
  const approveTool = EXTERNAL_MCP_TOOLS.find((t) => t.name === 'mintcli_resolve_approval');
  const listProjectsTool = EXTERNAL_MCP_TOOLS.find((t) => t.name === 'mintcli_list_projects');
  assert.equal(abortTool?.annotations.destructiveHint, true);
  assert.equal(approveTool?.annotations.destructiveHint, true);
  assert.equal(listProjectsTool?.annotations.readOnlyHint, true);
});

test('Streamable HTTP /mcp enforces RFC 9728 401 challenge, protocol negotiation, 202 notifications, SSE framing, and scope checks', async () => {
  oauthStore._resetForTests();
  externalMcpService._resetForTests();

  const readOnlyGrant = oauthStore.mintTokenPair({
    clientId: 'mcp_client_readonly',
    clientName: 'ChatGPT ReadOnly',
    userId: 1,
    scope: 'mintcli:read',
    resource: 'https://mintcli.example.com/mcp',
  });
  const fullGrant = oauthStore.mintTokenPair({
    clientId: 'mcp_client_full',
    clientName: 'ChatGPT Full',
    userId: 1,
    scope: 'mintcli:read mintcli:write mintcli:approve',
    resource: 'https://mintcli.example.com/mcp',
  });

  await withMcpServer(async (baseUrl) => {
    const proxyHeaders = {
      'X-Forwarded-Proto': 'https',
      'X-Forwarded-Host': 'mintcli.example.com',
    };

    // 1) Unauthenticated POST /mcp returns 401 + WWW-Authenticate with resource_metadata
    const unauthRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { ...proxyHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    assert.equal(unauthRes.status, 401);
    const wwwAuth = unauthRes.headers.get('www-authenticate') || '';
    assert.match(wwwAuth, /Bearer /);
    assert.match(wwwAuth, /resource_metadata="https:\/\/mintcli\.example\.com\/\.well-known\/oauth-protected-resource"/);

    // 2) OPTIONS /mcp exposes MCP CORS headers
    const optRes = await fetch(`${baseUrl}/mcp`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://chatgpt.com' },
    });
    assert.equal(optRes.status, 204);
    assert.match(optRes.headers.get('access-control-expose-headers') || '', /Mcp-Session-Id/);
    assert.match(optRes.headers.get('access-control-expose-headers') || '', /WWW-Authenticate/);

    // 3) Initialize negotiates protocolVersion, returns Mcp-Session-Id & instructions
    const initRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        ...proxyHeaders,
        Authorization: `Bearer ${readOnlyGrant.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25' },
      }),
    });
    assert.equal(initRes.status, 200);
    const sessionId = initRes.headers.get('mcp-session-id');
    assert.ok(sessionId);
    assert.equal(initRes.headers.get('mcp-protocol-version'), '2025-11-25');
    const initJson = (await initRes.json()) as {
      result: { protocolVersion: string; serverInfo: { name: string }; instructions: string };
    };
    assert.equal(initJson.result.protocolVersion, '2025-11-25');
    assert.equal(initJson.result.serverInfo.name, 'mintcli-external-mcp');
    assert.equal(initJson.result.instructions, MCP_SERVER_INSTRUCTIONS);

    // 4) Notification returns 202 Accepted with empty body
    const notifRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        ...proxyHeaders,
        Authorization: `Bearer ${readOnlyGrant.accessToken}`,
        'Mcp-Session-Id': sessionId,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    assert.equal(notifRes.status, 202);
    assert.equal(await notifRes.text(), '');

    // 5) ping with Accept: text/event-stream returns SSE-framed JSON-RPC response
    const ssePingRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        ...proxyHeaders,
        Authorization: `Bearer ${readOnlyGrant.accessToken}`,
        Accept: 'text/event-stream',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
    });
    assert.equal(ssePingRes.status, 200);
    assert.match(ssePingRes.headers.get('content-type') || '', /text\/event-stream/);
    const sseBody = await ssePingRes.text();
    assert.match(sseBody, /^event: message\ndata: \{"jsonrpc":"2\.0","id":2,"result":\{\}\}\n\n$/);

    // 6) Read-only token can call read tool (mintcli_list_webhooks) and receives structuredContent
    const readCallRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        ...proxyHeaders,
        Authorization: `Bearer ${readOnlyGrant.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'mintcli_list_webhooks', arguments: {} },
      }),
    });
    assert.equal(readCallRes.status, 200);
    const readCallJson = (await readCallRes.json()) as {
      result: { content: Array<{ type: string; text: string }>; structuredContent: { items: unknown[] } };
    };
    assert.ok(Array.isArray(readCallJson.result.structuredContent.items));

    // 7) Read-only token calling write tool receives 403 insufficient_scope + WWW-Authenticate
    const deniedWriteRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        ...proxyHeaders,
        Authorization: `Bearer ${readOnlyGrant.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'mintcli_register_webhook',
          arguments: { url: 'https://example.com/hook' },
        },
      }),
    });
    assert.equal(deniedWriteRes.status, 403);
    assert.match(deniedWriteRes.headers.get('www-authenticate') || '', /error="insufficient_scope"/);
    assert.match(deniedWriteRes.headers.get('www-authenticate') || '', /scope="mintcli:write"/);

    // 8) Full-scope token can register & delete webhooks
    const createHookRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        ...proxyHeaders,
        Authorization: `Bearer ${fullGrant.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'mintcli_register_webhook',
          arguments: { url: 'https://example.com/hook' },
        },
      }),
    });
    assert.equal(createHookRes.status, 200);
    const createHookJson = (await createHookRes.json()) as {
      result: { structuredContent: { id: string; url: string } };
    };
    assert.equal(createHookJson.result.structuredContent.url, 'https://example.com/hook');

    const delHookRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        ...proxyHeaders,
        Authorization: `Bearer ${fullGrant.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'mintcli_delete_webhook',
          arguments: { id: createHookJson.result.structuredContent.id },
        },
      }),
    });
    assert.equal(delHookRes.status, 200);
    const delHookJson = (await delHookRes.json()) as {
      result: { structuredContent: { deleted: boolean } };
    };
    assert.equal(delHookJson.result.structuredContent.deleted, true);

    // 9) DELETE /mcp ends session with 204
    const delSessionRes = await fetch(`${baseUrl}/mcp`, {
      method: 'DELETE',
      headers: {
        ...proxyHeaders,
        Authorization: `Bearer ${readOnlyGrant.accessToken}`,
        'Mcp-Session-Id': sessionId,
      },
    });
    assert.equal(delSessionRes.status, 204);

    // 10) Disabling Dots entry rejects OAuth token with 403
    oauthStore.updateConfig({ enabled: false });
    const disabledRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        ...proxyHeaders,
        Authorization: `Bearer ${fullGrant.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'ping' }),
    });
    assert.equal(disabledRes.status, 403);
  });
});

test('new control tools (messages, pending approvals, resolve approval, abort) work accurately', async (t) => {
  const resolvedCalls: Array<{ requestId: string; decision: unknown }> = [];
  const abortCalls: Array<{ provider: string; sessionId: string }> = [];

  t.mock.method(sessionsDb, 'getSessionById', (sid: string) =>
    sid === 'sess-demo'
      ? ({
          session_id: 'sess-demo',
          provider: 'claude',
          project_path: '/home/ubuntu/demo',
          custom_name: 'Demo Thread',
          model: 'claude-sonnet-5-5',
          updated_at: '2026-12-13T12:00:00.000Z',
        } as never)
      : null,
  );
  t.mock.method(sessionsService, 'fetchHistory', async () => ({
    messages: [
      {
        id: 'm1',
        sessionId: 'sess-demo',
        timestamp: '2026-12-13T12:00:00.000Z',
        provider: 'claude' as const,
        kind: 'text' as const,
        role: 'user' as const,
        content: 'Run tests',
      },
      {
        id: 'm2',
        sessionId: 'sess-demo',
        timestamp: '2026-12-13T12:00:05.000Z',
        provider: 'claude' as const,
        kind: 'text' as const,
        role: 'assistant' as const,
        content: 'All 12 tests passed.',
      },
    ],
    total: 2,
    hasMore: false,
  }));
  t.mock.method(providerRuntimeService, 'getPendingApprovalsForSession', (sid: string) =>
    sid === 'sess-demo'
      ? [
          {
            requestId: 'req-bash-1',
            sessionId: 'sess-demo',
            toolName: 'Bash',
            input: { command: 'npm test' },
            receivedAt: new Date('2026-12-13T12:01:00.000Z'),
          },
          {
            requestId: 'req-ask-2',
            sessionId: 'sess-demo',
            toolName: 'AskUserQuestion',
            input: { questions: [{ question: 'Deploy to staging?' }] },
            receivedAt: new Date('2026-12-13T12:01:05.000Z'),
          },
        ]
      : [],
  );
  t.mock.method(providerRuntimeService, 'resolveToolApproval', (requestId: string, decision: unknown) => {
    resolvedCalls.push({ requestId, decision });
  });
  t.mock.method(providerRuntimeService, 'abort', async (provider: string, sessionId: string) => {
    abortCalls.push({ provider, sessionId });
    return true;
  });

  const messages = await externalMcpService.getThreadMessages('sess-demo', { limit: 10 });
  assert.equal(messages.messages.length, 2);
  assert.equal(messages.messages[1].content, 'All 12 tests passed.');

  const pending = await externalMcpService.listPendingApprovals('sess-demo');
  assert.equal(pending.approvals.length, 2);
  assert.equal(pending.approvals[0].isQuestion, false);
  assert.equal(pending.approvals[1].isQuestion, true);

  // Approve Bash tool
  const approveRes = await externalMcpService.resolveApproval({
    sessionId: 'sess-demo',
    requestId: 'req-bash-1',
    allow: true,
  });
  assert.equal(approveRes.resolved, true);
  assert.equal(approveRes.allow, true);

  // Answer interactive AskUserQuestion prompt
  const answerRes = await externalMcpService.resolveApproval({
    sessionId: 'sess-demo',
    requestId: 'req-ask-2',
    allow: true,
    answerText: 'Yes, deploy now',
  });
  assert.equal(answerRes.resolved, true);
  assert.equal(resolvedCalls.length, 2);
  assert.deepEqual(resolvedCalls[1].decision, {
    allow: true,
    updatedInput: {
      questions: [{ question: 'Deploy to staging?' }],
      answers: { 'Deploy to staging?': 'Yes, deploy now' },
    },
  });

  // Abort thread
  const abortRes = await externalMcpService.abortThread('sess-demo');
  assert.equal(abortRes.aborted, true);
  assert.deepEqual(abortCalls, [{ provider: 'claude', sessionId: 'sess-demo' }]);

  // An active turn ends as a stopped one, not as a failure.
  const run = chatRunRegistry.startRun({
    appSessionId: 'sess-demo', provider: 'claude', providerSessionId: null, connection: null, userId: 1,
  });
  t.after(() => chatRunRegistry.clearAll());
  const abortRunning = await externalMcpService.abortThread('sess-demo');
  assert.deepEqual([abortRunning.aborted, abortRunning.wasRunning, abortRunning.isProcessing], [true, true, false]);
  assert.equal(run?.events.at(-1)?.kind, 'complete');
  assert.equal(run?.events.at(-1)?.aborted, true);
});

test('Dedicated /mcp/vps endpoint advertises RFC 9728 metadata, isolates VPS control tools, and exposes REST /vps/hosts', async () => {
  oauthStore._resetForTests();
  externalMcpService._resetForTests();

  const vpsGrant = oauthStore.mintTokenPair({
    clientId: 'mcp_client_vps',
    clientName: 'ChatGPT VPS Dot',
    userId: 1,
    scope: 'mintcli:read mintcli:write',
    resource: 'https://mintcli.example.com/mcp/vps',
  });

  await withMcpServer(async (baseUrl) => {
    const proxyHeaders = {
      'X-Forwarded-Proto': 'https',
      'X-Forwarded-Host': 'mintcli.example.com',
    };

    // 1) Unauthenticated POST /mcp/vps points WWW-Authenticate to /mcp/vps metadata
    const unauthRes = await fetch(`${baseUrl}/mcp/vps`, {
      method: 'POST',
      headers: { ...proxyHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    assert.equal(unauthRes.status, 401);
    const wwwAuth = unauthRes.headers.get('www-authenticate') || '';
    assert.match(wwwAuth, /resource_metadata="https:\/\/mintcli\.example\.com\/\.well-known\/oauth-protected-resource\/mcp\/vps"/);

    // 2) Well-known metadata for /mcp/vps returns exact resource
    const metaRes = await fetch(`${baseUrl}/.well-known/oauth-protected-resource/mcp/vps`, {
      headers: proxyHeaders,
    });
    assert.equal(metaRes.status, 200);
    const metaJson = (await metaRes.json()) as { resource: string; resource_name: string };
    assert.equal(metaJson.resource, 'https://mintcli.example.com/mcp/vps');
    assert.equal(metaJson.resource_name, 'mintcli-vps-control');

    // 3) Initialize & tools/list on /mcp/vps return only the 15 focused VPS tools
    const initRes = await fetch(`${baseUrl}/mcp/vps`, {
      method: 'POST',
      headers: {
        ...proxyHeaders,
        Authorization: `Bearer ${vpsGrant.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    assert.equal(initRes.status, 200);
    const initJson = (await initRes.json()) as { result: { serverInfo: { name: string }; instructions: string } };
    assert.equal(initJson.result.serverInfo.name, 'mintcli-vps-control-mcp');
    assert.equal(initJson.result.instructions, MCP_VPS_INSTRUCTIONS);

    const listRes = await fetch(`${baseUrl}/mcp/vps`, {
      method: 'POST',
      headers: {
        ...proxyHeaders,
        Authorization: `Bearer ${vpsGrant.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    });
    const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
    assert.equal(listJson.result.tools.length, 15);
    assert.ok(listJson.result.tools.some((t) => t.name === 'mintcli_vps_batch_exec'));
    assert.ok(!listJson.result.tools.some((t) => t.name === 'mintcli_list_projects'));

    // 4) Non-VPS workspace tool is rejected on /mcp/vps
    const blockedRes = await fetch(`${baseUrl}/mcp/vps`, {
      method: 'POST',
      headers: {
        ...proxyHeaders,
        Authorization: `Bearer ${vpsGrant.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'mintcli_list_projects', arguments: {} },
      }),
    });
    const blockedJson = (await blockedRes.json()) as { error?: { message?: string } };
    assert.match(blockedJson.error?.message || '', /not exposed on the \/mcp\/vps/i);

    // 5) REST /mcp/vps/api/hosts & /api/external-mcp/vps/hosts return local + remote VPS inventory
    const restRes = await fetch(`${baseUrl}/mcp/vps/api/hosts`, {
      headers: {
        ...proxyHeaders,
        Authorization: `Bearer ${vpsGrant.accessToken}`,
      },
    });
    assert.equal(restRes.status, 200);
    const restJson = (await restRes.json()) as { data: { local: { alias: string }; activeFleetTotal: number } };
    assert.equal(restJson.data.local.alias, 'local');
    assert.ok(restJson.data.activeFleetTotal >= 1);
  });
});
