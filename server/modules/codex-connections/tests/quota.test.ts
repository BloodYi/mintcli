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
    const first = make('a', {rateLimits:{primary:{usedPercent:99}},rateLimitsByLimitId:{codex:{primary:{usedPercent:25,windowDurationMins:300,resetsAt:1800000000}},future_lane:{primary:{usedPercent:null,windowDurationMins:75,resetsAt:null},secondary:{usedPercent:80,windowDurationMins:10080,resetsAt:1800000001}}}});
    const pending = readAccountQuota(first); assert.equal(readAccountQuota(first), pending);
    const a = await pending;
    assert.equal(a.status, 'available'); assert.equal(a.planType, 'business');
    assert.deepEqual(a.windows.map(window => window.remainingPercent), [75,null,20]);
    assert.equal(a.windows[2].minutes, 10080); assert.equal(a.windows[0].resetsAt, 1800000000);
    assert.equal(fs.readFileSync(path.join(first.CODEX_HOME,'spawns'),'utf8'),'1');
    const b = await readAccountQuota(make('b',{rateLimits:{primary:{usedPercent:60,windowDurationMins:300}}}));
    assert.equal(b.windows[0].remainingPercent,40); assert.equal(a.windows[0].remainingPercent,75);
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
