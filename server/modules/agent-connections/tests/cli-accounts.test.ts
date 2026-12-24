import assert from 'node:assert/strict';
import test from 'node:test';
import { createCliAccountService } from '../cli-accounts.service.js';
import { formatCursorPlanTier, parseCursorUsageWindows, readCursorOfficialBilling } from '../cursor-quota.service.js';
import type { ProviderAuthStatus } from '@/shared/types.js';

const authorized = (provider: 'cursor' | 'opencode'): ProviderAuthStatus => ({ provider, installed: true, installedVersion: 'fixture', authenticated: true, email: `${provider}@example.test`, method: 'cli' });

test('Cursor and OpenCode expose CLI-owned accounts without returning credential data', async () => {
  const service = createCliAccountService(async provider => authorized(provider));
  const rows = await service.list();
  assert.deepEqual(rows.map(row => row.id), ['cursor:default', 'opencode:default']);
  assert.ok(rows.every(row => row.authorized && row.accountId === 'default'));
  assert.equal(JSON.stringify(rows).includes('token'), false);
});

test('catalog polling shares in-flight status checks, while manual quota refresh rechecks login', async () => {
  let calls = 0;
  const service = createCliAccountService(async provider => { calls++; await new Promise(resolve => setTimeout(resolve, 5)); return authorized(provider); });
  await Promise.all([service.list(), service.list()]);
  assert.equal(calls, 2);
  await service.list();
  assert.equal(calls, 2);
  await service.quota('cursor', true);
  assert.equal(calls, 3);
});

test('unavailable quota is distinct from a zero balance even for an authenticated account', async () => {
  const service = createCliAccountService(async provider => authorized(provider));
  const snapshot = await service.quota('opencode', false);
  assert.equal(snapshot.status, 'unavailable');
  assert.deepEqual(snapshot.windows, []);
  assert.equal(snapshot.dashboardUrl, 'https://opencode.ai/console');
  assert.match(snapshot.reason ?? '', /官方控制台/);
});

test('native accounts accept only the CLI-owned default identity', () => {
  const service = createCliAccountService();
  service.validate('cursor', 'default');
  assert.throws(() => service.validate('cursor', 'another-account'));
  assert.throws(() => service.validate('opencode', '../secrets'));
});

test('signed-out CLIs are not listed as placeholder accounts', async () => {
  const service = createCliAccountService(async provider => provider === 'cursor' ? authorized(provider) : { ...authorized(provider), authenticated: false, email: null });
  assert.deepEqual((await service.list()).map(row => row.id), ['cursor:default']);
});

test('Cursor official billing parses Premium plan tier and period remaining quota without leaking tokens', async () => {
  assert.equal(formatCursorPlanTier({
    membershipType: 'pro',
    individualMembershipType: 'free',
    planAccess: { primaryPlan: 'supergrok', cursorPlanId: 'premium' },
  }), 'Premium');
  assert.equal(formatCursorPlanTier({ membershipType: 'pro' }), 'Pro');
  assert.equal(formatCursorPlanTier({ isTeamMember: true, teamMembershipType: 'business' }), 'Business');

  const windows = parseCursorUsageWindows({
    billingCycleStart: '1798052464957',
    billingCycleEnd: '1798657264957',
    planUsage: { autoPercentUsed: 4.9837486457204765, totalPercentUsed: 4.9837486457204765 },
  });
  assert.equal(windows.length, 1);
  assert.equal(windows[0].bucket, '周期额度');
  assert.equal(windows[0].type, 'weekly');
  assert.equal(windows[0].minutes, 10080);
  assert.equal(windows[0].remainingPercent, 95);
  assert.equal(windows[0].resetsAt, 1798657265);

  const secretToken = 'cursor-secret-jwt-should-not-leak';
  const live = await readCursorOfficialBilling({
    token: secretToken,
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.includes('full_stripe_profile')) {
        return Response.json({ membershipType: 'pro', planAccess: { primaryPlan: 'supergrok', cursorPlanId: 'premium' } });
      }
      return Response.json({
        billingCycleStart: '1798052464957',
        billingCycleEnd: '1798657264957',
        planUsage: { totalPercentUsed: 4.9837486457204765 },
      });
    },
  });
  assert.equal(live.status, 'available');
  assert.equal(live.subscriptionTier, 'Premium');
  assert.equal(live.planType, 'Premium');
  assert.equal(live.windows[0].remainingPercent, 95);
  assert.equal(JSON.stringify(live).includes(secretToken), false);

  const expired = await readCursorOfficialBilling({
    token: secretToken,
    fetchImpl: async () => new Response(JSON.stringify({ error: 'not_authenticated', token: secretToken }), { status: 401 }),
  });
  assert.equal(expired.status, 'auth_expired');
  assert.equal(expired.authExpired, true);
  assert.equal(expired.reason, '授权已失效，请重新登录');
  assert.equal(JSON.stringify(expired).includes(secretToken), false);

  const service = createCliAccountService(async provider => authorized(provider), async () => live);
  const rows = await service.list();
  const cursorRow = rows.find(row => row.provider === 'cursor');
  assert.equal(cursorRow?.subscriptionTier, 'Premium');
  const quota = await service.quota('cursor', false);
  assert.equal(quota.status, 'available');
  assert.equal(quota.planType, 'Premium');
  assert.equal(quota.windows.length, 1);
});
