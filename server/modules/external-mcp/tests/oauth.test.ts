import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express from 'express';

import {
  closeConnection,
  initializeDatabase,
  userDb,
} from '@/modules/database/index.js';
import { AppError } from '@/shared/utils.js';

// Pin JWT_SECRET before auth.middleware evaluates its module-level secret.
const TEST_JWT_SECRET = process.env.JWT_SECRET || 'mintcli-oauth-test-jwt-secret';
process.env.JWT_SECRET = TEST_JWT_SECRET;

const {
  clampPermissionMode,
  createOAuthOwnerRouter,
  createOAuthPublicRouter,
  oauthStore,
} = await import('../index.js');
const { sha256Base64Url } = await import('../oauth/oauth.store.js');

function signTestJwt(payload: Record<string, unknown>, secret: string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const nowSec = Math.floor(Date.now() / 1000);
  const body = Buffer.from(JSON.stringify({ iat: nowSec, exp: nowSec + 3600, ...payload })).toString('base64url');
  const sig = createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${sig}`;
}

function createTestApp() {
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.use(createOAuthPublicRouter());
  app.use('/api/external-mcp/oauth', createOAuthOwnerRouter());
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

async function withServer(run: (baseUrl: string) => Promise<void>): Promise<void> {
  const app = createTestApp();
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address() as AddressInfo;
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('well-known OAuth Protected Resource & Authorization Server metadata respect proxy HTTPS headers and RFC 9207/CIMD', async () => {
  oauthStore._resetForTests();
  await withServer(async (baseUrl) => {
    const prmRes = await fetch(`${baseUrl}/.well-known/oauth-protected-resource/mcp`, {
      headers: {
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'mintcli.example.com',
      },
    });
    assert.equal(prmRes.status, 200);
    const prm = (await prmRes.json()) as Record<string, unknown>;
    assert.equal(prm.resource, 'https://mintcli.example.com/mcp');
    assert.deepEqual(prm.authorization_servers, ['https://mintcli.example.com']);
    assert.deepEqual(prm.scopes_supported, ['mintcli:read', 'mintcli:write', 'mintcli:approve']);

    const asRes = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`, {
      headers: {
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'mintcli.example.com',
      },
    });
    assert.equal(asRes.status, 200);
    const asMeta = (await asRes.json()) as Record<string, unknown>;
    assert.equal(asMeta.issuer, 'https://mintcli.example.com');
    assert.equal(asMeta.authorization_endpoint, 'https://mintcli.example.com/oauth/authorize');
    assert.equal(asMeta.token_endpoint, 'https://mintcli.example.com/oauth/token');
    assert.equal(asMeta.registration_endpoint, 'https://mintcli.example.com/oauth/register');
    assert.equal(asMeta.revocation_endpoint, 'https://mintcli.example.com/oauth/revoke');
    assert.deepEqual(asMeta.code_challenge_methods_supported, ['S256']);
    assert.equal(asMeta.authorization_response_iss_parameter_supported, true);
    assert.equal(asMeta.client_id_metadata_document_supported, true);

    const oidcRes = await fetch(`${baseUrl}/.well-known/openid-configuration`, {
      headers: { 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'mintcli.example.com' },
    });
    assert.equal(oidcRes.status, 200);
    const oidcMeta = (await oidcRes.json()) as Record<string, unknown>;
    assert.equal(oidcMeta.issuer, 'https://mintcli.example.com');
  });
});

test('DCR rejects untrusted redirect URIs and accepts ChatGPT redirect URIs', async () => {
  oauthStore._resetForTests();
  await withServer(async (baseUrl) => {
    const badRes = await fetch(`${baseUrl}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Evil Client',
        redirect_uris: ['https://evil.example.com/callback'],
      }),
    });
    assert.equal(badRes.status, 400);

    const goodRes = await fetch(`${baseUrl}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'ChatGPT Dots',
        redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'],
        token_endpoint_auth_method: 'none',
      }),
    });
    assert.equal(goodRes.status, 201);
    const created = (await goodRes.json()) as Record<string, unknown>;
    assert.match(String(created.client_id), /^mcp_client_/);
    assert.equal(created.token_endpoint_auth_method, 'none');
    assert.deepEqual(created.redirect_uris, ['https://chatgpt.com/connector_platform_oauth_redirect']);
  });
});

test('CIMD resolves ChatGPT client metadata document and blocks untrusted CIMD hosts', async () => {
  oauthStore._resetForTests();
  oauthStore._setCimdFetchForTests(async (url) => {
    assert.equal(String(url), 'https://chatgpt.com/oauth/client.json');
    return new Response(
      JSON.stringify({
        client_id: 'https://chatgpt.com/oauth/client.json',
        client_name: 'ChatGPT',
        redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'],
        token_endpoint_auth_method: 'none',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  });

  try {
    const resolved = await oauthStore.resolveClient('https://chatgpt.com/oauth/client.json');
    assert.equal(resolved.clientName, 'ChatGPT');
    assert.equal(resolved.registrationSource, 'cimd');
    assert.deepEqual(resolved.redirectUris, ['https://chatgpt.com/connector_platform_oauth_redirect']);

    await assert.rejects(
      () => oauthStore.resolveClient('https://evil.example.com/client.json'),
      /trusted ChatGPT\/OpenAI allowlist/,
    );
  } finally {
    oauthStore._setCimdFetchForTests(null);
  }
});

test('full OAuth 2.1 PKCE S256 + RFC 9207 iss + RFC 8707 resource + refresh rotation + revocation flow on SQLite', async () => {
  const prevDb = process.env.DATABASE_PATH;
  const tempDir = await mkdtemp(path.join(tmpdir(), 'mintcli-oauth-test-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDir, 'auth.db');
  await initializeDatabase();
  oauthStore._resetForTests();

  try {
    const createdUser = userDb.createUser('owner', 'hash');
    const ownerJwt = signTestJwt(
      { userId: Number(createdUser.id), username: 'owner', sid: 'oauth-test-sid' },
      TEST_JWT_SECRET,
    );
    const ownerHeaders = {
      Authorization: `Bearer ${ownerJwt}`,
      'Content-Type': 'application/json',
      'X-Forwarded-Proto': 'https',
      'X-Forwarded-Host': 'mintcli.example.com',
    };

    await withServer(async (baseUrl) => {
      // 1) Dynamic client registration
      const dcrRes = await fetch(`${baseUrl}/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'ChatGPT Dots Test',
          redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'],
        }),
      });
      assert.equal(dcrRes.status, 201);
      const dcr = (await dcrRes.json()) as { client_id: string };

      const codeVerifier = 'a'.repeat(64);
      const codeChallenge = sha256Base64Url(codeVerifier);
      const authorizeParams = new URLSearchParams({
        response_type: 'code',
        client_id: dcr.client_id,
        redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect',
        state: 'xyz-state-123',
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        resource: 'https://mintcli.example.com/mcp',
        scope: 'mintcli:read mintcli:write',
      });

      // 2) Authorize preview requires owner JWT
      const unauthPreview = await fetch(`${baseUrl}/api/external-mcp/oauth/authorize-preview?${authorizeParams}`);
      assert.equal(unauthPreview.status, 401);

      const previewRes = await fetch(`${baseUrl}/api/external-mcp/oauth/authorize-preview?${authorizeParams}`, {
        headers: ownerHeaders,
      });
      assert.equal(previewRes.status, 200);
      const previewJson = (await previewRes.json()) as {
        data: { client: { clientName: string }; scopes: string[]; resource: string };
      };
      assert.equal(previewJson.data.client.clientName, 'ChatGPT Dots Test');
      assert.deepEqual(previewJson.data.scopes, ['mintcli:read', 'mintcli:write']);
      assert.equal(previewJson.data.resource, 'https://mintcli.example.com/mcp');

      // 3) Deny flow returns access_denied + iss
      const denyRes = await fetch(`${baseUrl}/api/external-mcp/oauth/authorize-decision`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({
          ...Object.fromEntries(authorizeParams.entries()),
          decision: 'deny',
        }),
      });
      assert.equal(denyRes.status, 200);
      const denyJson = (await denyRes.json()) as { data: { redirectUrl: string } };
      const denyRedirect = new URL(denyJson.data.redirectUrl);
      assert.equal(denyRedirect.searchParams.get('error'), 'access_denied');
      assert.equal(denyRedirect.searchParams.get('state'), 'xyz-state-123');
      assert.equal(denyRedirect.searchParams.get('iss'), 'https://mintcli.example.com');

      // 4) Approve flow returns code + state + RFC 9207 iss
      const approveRes = await fetch(`${baseUrl}/api/external-mcp/oauth/authorize-decision`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({
          ...Object.fromEntries(authorizeParams.entries()),
          decision: 'approve',
          scopes: ['mintcli:read', 'mintcli:write'],
        }),
      });
      assert.equal(approveRes.status, 200);
      const approveJson = (await approveRes.json()) as { data: { redirectUrl: string } };
      const approveRedirect = new URL(approveJson.data.redirectUrl);
      const authCode = approveRedirect.searchParams.get('code');
      assert.ok(authCode && authCode.startsWith('mcpa_'));
      assert.equal(approveRedirect.searchParams.get('state'), 'xyz-state-123');
      assert.equal(approveRedirect.searchParams.get('iss'), 'https://mintcli.example.com');

      // 5) Wrong PKCE code_verifier fails
      const wrongPkceRes = await fetch(`${baseUrl}/oauth/token`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Forwarded-Proto': 'https',
          'X-Forwarded-Host': 'mintcli.example.com',
        },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: authCode,
          client_id: dcr.client_id,
          redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect',
          code_verifier: 'b'.repeat(64),
          resource: 'https://mintcli.example.com/mcp',
        }),
      });
      assert.equal(wrongPkceRes.status, 400);

      // 6) Mismatched resource fails with invalid_target
      const wrongResourceRes = await fetch(`${baseUrl}/oauth/token`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Forwarded-Proto': 'https',
          'X-Forwarded-Host': 'mintcli.example.com',
        },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: authCode,
          client_id: dcr.client_id,
          redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect',
          code_verifier: codeVerifier,
          resource: 'https://evil.example.com/mcp',
        }),
      });
      assert.equal(wrongResourceRes.status, 400);
      const wrongResourceJson = (await wrongResourceRes.json()) as { error: string };
      assert.equal(wrongResourceJson.error, 'invalid_target');

      // 7) Valid token exchange succeeds
      const tokenRes = await fetch(`${baseUrl}/oauth/token`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Forwarded-Proto': 'https',
          'X-Forwarded-Host': 'mintcli.example.com',
        },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: authCode,
          client_id: dcr.client_id,
          redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect',
          code_verifier: codeVerifier,
          resource: 'https://mintcli.example.com/mcp',
        }),
      });
      assert.equal(tokenRes.status, 200);
      const tokenPair = (await tokenRes.json()) as {
        access_token: string;
        refresh_token: string;
        token_type: string;
        scope: string;
      };
      assert.equal(tokenPair.token_type, 'Bearer');
      assert.match(tokenPair.access_token, /^mcpoa_/);
      assert.match(tokenPair.refresh_token, /^mcpor_/);
      assert.equal(tokenPair.scope, 'mintcli:read mintcli:write');

      // 8) Replaying the same authorization code fails
      const replayRes = await fetch(`${baseUrl}/oauth/token`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Forwarded-Proto': 'https',
          'X-Forwarded-Host': 'mintcli.example.com',
        },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: authCode,
          client_id: dcr.client_id,
          redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect',
          code_verifier: codeVerifier,
        }),
      });
      assert.equal(replayRes.status, 400);

      // 9) Refresh token rotates tokens and invalidates the old refresh token
      const refreshRes = await fetch(`${baseUrl}/oauth/token`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Forwarded-Proto': 'https',
          'X-Forwarded-Host': 'mintcli.example.com',
        },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: tokenPair.refresh_token,
          client_id: dcr.client_id,
        }),
      });
      assert.equal(refreshRes.status, 200);
      const rotated = (await refreshRes.json()) as { access_token: string; refresh_token: string };
      assert.notEqual(rotated.access_token, tokenPair.access_token);
      assert.notEqual(rotated.refresh_token, tokenPair.refresh_token);

      const oldRefreshAgain = await fetch(`${baseUrl}/oauth/token`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Forwarded-Proto': 'https',
          'X-Forwarded-Host': 'mintcli.example.com',
        },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: tokenPair.refresh_token,
          client_id: dcr.client_id,
        }),
      });
      assert.equal(oldRefreshAgain.status, 400);

      // 10) Owner status lists active token & self-check passes
      const statusRes = await fetch(`${baseUrl}/api/external-mcp/oauth/status`, { headers: ownerHeaders });
      assert.equal(statusRes.status, 200);
      const statusJson = (await statusRes.json()) as {
        data: { tokens: Array<{ id: string; active: boolean }> };
      };
      assert.equal(statusJson.data.tokens.filter((t) => t.active).length, 1);

      const checkRes = await fetch(`${baseUrl}/api/external-mcp/oauth/self-check`, {
        method: 'POST',
        headers: ownerHeaders,
      });
      assert.equal(checkRes.status, 200);
      const checkJson = (await checkRes.json()) as {
        data: { checks: Array<{ id: string; ok: boolean }> };
      };
      assert.ok(checkJson.data.checks.find((c) => c.id === 'oauth_as_metadata')?.ok);

      // 11) Revocation invalidates access token immediately
      const revokeRes = await fetch(`${baseUrl}/oauth/revoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: rotated.access_token }),
      });
      assert.equal(revokeRes.status, 200);
      assert.equal(oauthStore.validateAccessToken(rotated.access_token, 'https://mintcli.example.com'), null);
    });
  } finally {
    closeConnection();
    if (prevDb === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDb;
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('clampPermissionMode prevents OAuth callers from escalating beyond configured ceiling', () => {
  assert.equal(clampPermissionMode('bypassPermissions', 'default'), 'default');
  assert.equal(clampPermissionMode('acceptEdits', 'plan'), 'plan');
  assert.equal(clampPermissionMode('plan', 'acceptEdits'), 'plan');
  assert.equal(clampPermissionMode(undefined, 'default'), 'default');
  assert.equal(clampPermissionMode('acceptEdits', 'bypassPermissions'), 'acceptEdits');
});

test('CIMD client using private_key_jwt completes authorize + RFC 7523 client_assertion token exchange', async () => {
  oauthStore._resetForTests();
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' }) as Record<string, unknown>;
  jwk.kid = 'chatgpt-key-1';
  jwk.use = 'sig';
  jwk.alg = 'RS256';

  const cimdClientId = 'https://chatgpt.com/oauth/test-connector/client.json';
  const jwksUri = 'https://chatgpt.com/oauth/jwks.json';
  const redirectUri = 'https://chatgpt.com/connector/oauth/test-connector';

  oauthStore._setCimdFetchForTests((async (input) => {
    const url = String(input);
    if (url === cimdClientId) {
      return new Response(
        JSON.stringify({
          client_id: cimdClientId,
          client_name: 'ChatGPT',
          redirect_uris: [redirectUri],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'private_key_jwt',
          token_endpoint_auth_signing_alg: 'RS256',
          jwks_uri: jwksUri,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url === jwksUri) {
      return new Response(JSON.stringify({ keys: [jwk] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch);

  const signJwt = (payloadObj: Record<string, unknown>, tamper = false): string => {
    const headerB64 = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'chatgpt-key-1' })).toString('base64url');
    const payloadB64 = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
    const sig = cryptoSign('sha256', Buffer.from(`${headerB64}.${payloadB64}`), privateKey).toString('base64url');
    return tamper ? `${headerB64}.${payloadB64}.${sig.slice(0, -4)}AAAA` : `${headerB64}.${payloadB64}.${sig}`;
  };

  try {
    const resolved = await oauthStore.resolveClient(cimdClientId);
    assert.equal(resolved.tokenEndpointAuthMethod, 'private_key_jwt');
    assert.equal(resolved.clientName, 'ChatGPT');

    const nowSec = Math.floor(Date.now() / 1000);
    const validAssertion = signJwt({
      iss: cimdClientId,
      sub: cimdClientId,
      aud: 'https://mintcli.example.com/oauth/token',
      exp: nowSec + 300,
      iat: nowSec,
      jti: 'jti-1',
    });
    const ok = await oauthStore.verifyClientAuthentication({
      client: resolved,
      providedSecret: null,
      clientAssertionType: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
      clientAssertion: validAssertion,
      canonicalOrigin: 'https://mintcli.example.com',
    });
    assert.equal(ok, true);

    const badSig = signJwt(
      {
        iss: cimdClientId,
        sub: cimdClientId,
        aud: 'https://mintcli.example.com/oauth/token',
        exp: nowSec + 300,
      },
      true,
    );
    const rejected = await oauthStore.verifyClientAuthentication({
      client: resolved,
      providedSecret: null,
      clientAssertionType: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
      clientAssertion: badSig,
      canonicalOrigin: 'https://mintcli.example.com',
    });
    assert.equal(rejected, false);
  } finally {
    oauthStore._resetForTests();
  }
});
