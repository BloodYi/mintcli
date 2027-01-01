import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readAccountQuota } from '../quota.service.js';

const fake = `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path');
fs.appendFileSync(path.join(process.env.CODEX_HOME, 'spawns'), '1');
const fixture = JSON.parse(process.env.FAKE_QUOTA);
if (fixture.stderr) process.stderr.write(fixture.stderr + '\\n');
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const request = JSON.parse(line); if (request.id === undefined) return;
  const result = request.id === 0 ? {} : request.id === 1 ? { account: { type: 'chatgpt', planType: 'business' } } : fixture;
  const errorMessage = typeof fixture.failure === 'string' ? fixture.failure : 'secret-should-not-leak';
  console.log(JSON.stringify(fixture.failure ? {id:request.id,error:{message:errorMessage}} : {id:request.id,result}));
});
`;

test('real RPC transport isolates accounts, deduplicates probes, and preserves unknown/new limit fields', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mintcli-quota-'));
  const executable = path.join(directory, 'fake-codex'); fs.writeFileSync(executable, fake, {mode:0o700});
  try {
    const make = (name: string, fixture: unknown) => {
      const home = path.join(directory, name); fs.mkdirSync(home);
      return { PATH: process.env.PATH!, CODEX_HOME: home, CODEX_QUOTA_BIN: executable, FAKE_QUOTA: JSON.stringify(fixture) };
    };
    const first = make('a', {rateLimits:{primary:{usedPercent:99}},rateLimitsByLimitId:{codex:{limitName:'ChatGPT',primary:{usedPercent:25,windowDurationMins:300,resetsAt:1800000000}},future_lane:{primary:{usedPercent:null,windowDurationMins:75,resetsAt:null},secondary:{usedPercent:80,windowDurationMins:10080,resetsAt:1800000001}}}});
    const pending = readAccountQuota(first); assert.equal(readAccountQuota(first), pending);
    const a = await pending;
    assert.equal(a.status, 'available'); assert.equal(a.planType, 'business');
    assert.deepEqual(a.windows.map(window => window.remainingPercent), [75,null,20]);
    assert.equal(a.windows[0].limitId, 'codex'); assert.equal(a.windows[0].bucket, 'ChatGPT');
    assert.equal(a.windows[2].minutes, 10080); assert.equal(a.windows[0].resetsAt, 1800000000);
    assert.equal(fs.readFileSync(path.join(first.CODEX_HOME,'spawns'),'utf8'),'1');
    const b = await readAccountQuota(make('b',{rateLimits:{primary:{usedPercent:60,windowDurationMins:300}}}));
    assert.equal(b.windows[0].remainingPercent,40); assert.equal(a.windows[0].remainingPercent,75);
    const fractional = await readAccountQuota(make('fractional', {
      rateLimits: { primary: { usedPercent: 0.01 }, secondary: { usedPercent: -1 } },
    }));
    assert.deepEqual(fractional.windows.map(window => window.remainingPercent), [99.99, null]);
    const failed = await readAccountQuota(make('c',{failure:true}));
    assert.equal(failed.status,'unavailable'); assert.deepEqual(failed.windows,[]);
    assert.ok(!JSON.stringify(failed).includes('secret-should-not-leak'));
    const revoked = await readAccountQuota(make('d',{failure:'Your access token could not be refreshed because your refresh token was revoked. secret-token-xyz'}));
    assert.equal(revoked.status,'auth_expired');
    assert.equal(revoked.authExpired,true);
    assert.equal(revoked.reason,'授权已失效，请重新登录');
    assert.deepEqual(revoked.windows,[]);
    assert.ok(!JSON.stringify(revoked).includes('secret-token-xyz'));
    const stderrRevoked = await readAccountQuota(make('e',{failure:'generic rpc error',stderr:'ERROR auth error code: token_revoked refresh_token_invalidated secret-stderr'}));
    assert.equal(stderrRevoked.status,'auth_expired');
    assert.equal(stderrRevoked.authExpired,true);
    assert.equal(stderrRevoked.reason,'授权已失效，请重新登录');
    assert.ok(!JSON.stringify(stderrRevoked).includes('secret-stderr'));
  } finally { fs.rmSync(directory,{recursive:true,force:true}); }
});

test('adds the workspace balance that Codex leaves out, and does without it when it cannot be read', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mintcli-credits-'));
  const executable = path.join(directory, 'fake-codex'); fs.writeFileSync(executable, fake, { mode: 0o700 });
  const originalFetch = globalThis.fetch;
  const asked: { url: string; headers: Headers }[] = [];
  let reply = () => Response.json({
    balance: '2197.5375600000',
    expiring_balance_details: [
      { amount_granted: '1250', amount_remaining: '1250.0000000000', expiry_date: '2027-01-24T20:45:32.768474Z', grant_type: 'promotional_credit' },
      { amount_granted: '1250', amount_remaining: '947.5375600000', expiry_date: '2027-01-24T20:43:54.767148Z', grant_type: 'promotional_credit' },
      { amount_granted: '500', amount_remaining: '0', expiry_date: '2026-12-30T00:00:00Z' },
    ],
  });
  globalThis.fetch = (async (input, init) => {
    asked.push({ url: String(input), headers: new Headers(init?.headers) });
    return reply();
  }) as typeof fetch;
  try {
    const read = (name: string, credits: unknown, auth = true) => {
      const home = path.join(directory, name); fs.mkdirSync(home);
      if (auth) fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ tokens: { access_token: 'fixture-token', account_id: 'acc-1' } }));
      const fixture = { rateLimits: { primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1800000000 }, credits } };
      return readAccountQuota({ PATH: process.env.PATH!, CODEX_HOME: home, CODEX_QUOTA_BIN: executable, FAKE_QUOTA: JSON.stringify(fixture) });
    };
    const workspace = { hasCredits: true, unlimited: false, balance: null };
    const known = await read('workspace', workspace);
    assert.equal(known.credits?.balance, '2197.53756');
    assert.deepEqual(known.credits?.expiring, [
      { granted: 1250, remaining: 947.53756, expiresAt: 1800823434 },
      { granted: 1250, remaining: 1250, expiresAt: 1800823532 },
    ]);
    assert.equal(asked.length, 1);
    assert.equal(asked[0]?.url, 'https://chatgpt.com/backend-api/accounts/acc-1/remaining_balance');
    assert.equal(asked[0]?.headers.get('authorization'), 'Bearer fixture-token');

    // A member who may not see the workspace balance still gets the quota.
    reply = () => Response.json({ detail: 'Forbidden' }, { status: 403 });
    const hidden = await read('member', workspace);
    assert.equal(hidden.status, 'available');
    assert.deepEqual(hidden.credits, workspace);

    // Nothing to ask for: no credits, no limit to them, or no login to ask with.
    asked.length = 0;
    await read('empty', { hasCredits: false, unlimited: false, balance: '0' });
    await read('unlimited', { hasCredits: true, unlimited: true, balance: null });
    assert.deepEqual((await read('no-login', workspace, false)).credits, workspace);
    assert.equal(asked.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
