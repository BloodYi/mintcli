import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { accountQuotasDb as quotaStore } from '@/modules/database/index.js';
import { connectionService, formatCodexPlanTier, resolveCodexConnection } from '../connections.service.js';

test('account selection captures isolated environments and never exposes saved API secrets', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mintcli-connections-'));
  const previous = process.env.CODEX_CONNECTIONS_ROOT;
  process.env.CODEX_CONNECTIONS_ROOT = root;
  try {
    const store = { activeId: 'a', connections: [
      { id: 'a', name: 'A', kind: 'chatgpt', home: path.join(root, 'a') },
      { id: 'b', name: 'B', kind: 'chatgpt', home: path.join(root, 'b') },
      { id: 'api', name: 'API', kind: 'api', home: path.join(root, 'api'), apiKey: 'unit-test-private-key', baseUrl: 'https://example.com/v1', protocol: 'chat_completions' },
    ] };
    fs.writeFileSync(path.join(root, 'store.json'), JSON.stringify(store));
    const first = resolveCodexConnection();
    connectionService.select('b');
    const second = resolveCodexConnection();
    assert.equal(first.id, 'a'); assert.equal(second.id, 'b');
    assert.notEqual(first.env.CODEX_HOME, second.env.CODEX_HOME);
    assert.equal(first.env.CODEX_HOME, path.join(root, 'a'));
    assert.ok(!JSON.stringify(connectionService.list()).includes('unit-test-private-key'));
    assert.equal(resolveCodexConnection('api').apiKey, 'unit-test-private-key');
    const quota = await connectionService.quota('api');
    assert.equal(quota.status, 'unavailable'); assert.deepEqual(quota.windows, []);
    assert.ok(!JSON.stringify(quota).includes('unit-test-private-key'));
    assert.throws(() => connectionService.select('../../escape'));
    await assert.rejects(connectionService.save({ kind: 'chatgpt', name: 'x'.repeat(81) }));
    connectionService.remove('a');
    assert.equal(connectionService.list().connections.length, 2);
    assert.equal(connectionService.list().activeId, 'b');
  } finally {
    if (previous === undefined) delete process.env.CODEX_CONNECTIONS_ROOT; else process.env.CODEX_CONNECTIONS_ROOT = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('account storage accepts more than twenty identities without deleting prior entries', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'unlimited-accounts-'));
  const original = { HOME: process.env.HOME, CODEX_CONNECTIONS_ROOT: process.env.CODEX_CONNECTIONS_ROOT };
  process.env.HOME = root; process.env.CODEX_CONNECTIONS_ROOT = path.join(root, 'connections');
  try {
    for (let index = 0; index < 25; index++) await connectionService.save({ name: 'Account ' + index, kind: 'chatgpt' });
    assert.ok(connectionService.list().connections.length >= 25);
  } finally {
    for (const [key, value] of Object.entries(original)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Codex connections extract official ChatGPT planType from auth.json JWT', () => {
  assert.equal(formatCodexPlanTier('free'), 'Free');
  assert.equal(formatCodexPlanTier('go'), 'Go');
  assert.equal(formatCodexPlanTier('plus'), 'Plus');
  assert.equal(formatCodexPlanTier('pro'), 'Pro 20x');
  assert.equal(formatCodexPlanTier('prolite'), 'Pro 5x');
  assert.equal(formatCodexPlanTier('promax'), 'Pro Max');
  assert.equal(formatCodexPlanTier('team'), 'Team Standard');
  assert.equal(formatCodexPlanTier('business'), 'Business Standard');
  assert.equal(formatCodexPlanTier('self_serve_business_prolite'), 'Team Premium 5x');
  assert.equal(formatCodexPlanTier('self_serve_business_usage_based'), 'Business Usage');
  assert.equal(formatCodexPlanTier('enterprise'), 'Enterprise');
  assert.equal(formatCodexPlanTier('edu_pro'), 'Edu Pro');
  assert.equal(formatCodexPlanTier('unknown'), undefined);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-tier-'));
  const previous = process.env.CODEX_CONNECTIONS_ROOT;
  process.env.CODEX_CONNECTIONS_ROOT = root;
  try {
    const acctHome = path.join(root, 'acct-team');
    fs.mkdirSync(acctHome, { recursive: true });
    const jwtPayload = Buffer.from(JSON.stringify({
      email: 'team@example.com',
      'https://api.openai.com/auth': { chatgpt_plan_type: 'team' },
    })).toString('base64url');
    fs.writeFileSync(path.join(acctHome, 'auth.json'), JSON.stringify({
      tokens: { id_token: `hdr.${jwtPayload}.sig` },
    }));
    fs.writeFileSync(path.join(root, 'store.json'), JSON.stringify({
      activeId: 't1',
      connections: [{ id: 't1', name: 'Team Account', kind: 'chatgpt', home: acctHome }],
    }));
    const listed = connectionService.list().connections;
    assert.equal(listed[0].email, 'team@example.com');
    assert.equal(listed[0].subscriptionTier, 'Team Standard');
  } finally {
    if (previous === undefined) delete process.env.CODEX_CONNECTIONS_ROOT; else process.env.CODEX_CONNECTIONS_ROOT = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('revoked Codex token purges saved quota snapshot, flags authExpired, and clears after re-auth', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-revoked-'));
  const previousRoot = process.env.CODEX_CONNECTIONS_ROOT;
  const previousBin = process.env.CODEX_QUOTA_BIN;
  const acctHome = path.join(root, 'acct-revoked');
  fs.mkdirSync(acctHome, { recursive: true });
  const fakeBin = path.join(root, 'fake-codex-revoked');
  fs.writeFileSync(fakeBin, `#!/usr/bin/env node
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const req = JSON.parse(line); if (req.id === undefined) return;
  if (req.id === 0) console.log(JSON.stringify({id:0,result:{}}));
  else console.log(JSON.stringify({id:req.id,error:{code:-32603,message:'Your access token could not be refreshed because your refresh token was revoked.'}}));
});
`, { mode: 0o700 });
  const jwtPayload = Buffer.from(JSON.stringify({
    email: 'revoked@example.com',
    'https://api.openai.com/auth': { chatgpt_plan_type: 'team' },
  })).toString('base64url');
  const authPath = path.join(acctHome, 'auth.json');
  fs.writeFileSync(authPath, JSON.stringify({ tokens: { id_token: `hdr.${jwtPayload}.sig` } }));
  fs.writeFileSync(path.join(root, 'store.json'), JSON.stringify({
    activeId: 'revoked-1',
    connections: [{ id: 'revoked-1', name: 'Revoked Biz', kind: 'chatgpt', home: acctHome }],
  }));

  process.env.CODEX_CONNECTIONS_ROOT = root;
  process.env.CODEX_QUOTA_BIN = fakeBin;
  quotaStore.clearMemoryForTests();
  try {
    quotaStore.save('codex:revoked-1', 'codex', {
      status: 'available',
      planType: 'team',
      checkedAt: Date.now() - 86_400_000,
      windows: [{ bucket: 'codex', minutes: 300, remainingPercent: 0, resetsAt: 1700000000 }],
    });
    assert.ok(quotaStore.get('codex:revoked-1'));

    const result = await connectionService.quota('revoked-1', true);
    assert.equal(result.status, 'auth_expired');
    assert.equal(result.authExpired, true);
    assert.equal(result.reason, '授权已失效，请重新登录');
    assert.deepEqual(result.windows, []);
    // Saved stale snapshot must be purged so it can never mask the revoked session.
    assert.equal(quotaStore.get('codex:revoked-1'), null);
    assert.equal(connectionService.list().connections[0].authExpired, true);

    // Simulating re-login rewriting auth.json clears authExpired immediately.
    const future = new Date(Date.now() + 5_000);
    fs.utimesSync(authPath, future, future);
    assert.equal(connectionService.list().connections[0].authExpired, undefined);
  } finally {
    quotaStore.clearMemoryForTests();
    if (previousRoot === undefined) delete process.env.CODEX_CONNECTIONS_ROOT; else process.env.CODEX_CONNECTIONS_ROOT = previousRoot;
    if (previousBin === undefined) delete process.env.CODEX_QUOTA_BIN; else process.env.CODEX_QUOTA_BIN = previousBin;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
