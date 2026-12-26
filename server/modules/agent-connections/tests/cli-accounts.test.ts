import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { ProviderAuthStatus } from '@/shared/types.js';

import { createCliAccountService, type Freshness } from '../cli-accounts.service.js';
import { formatCursorPlanTier, parseCursorUsageWindows, readCursorLoginKey, readCursorOfficialBilling } from '../cursor-quota.service.js';

const authorized = (provider: 'cursor' | 'opencode'): ProviderAuthStatus => ({ provider, installed: true, installedVersion: 'fixture', authenticated: true, email: `${provider}@example.test`, method: 'cli' });

test('Cursor and OpenCode expose CLI-owned accounts without returning credential data', async () => {
  const service = createCliAccountService(async provider => authorized(provider));
  const { accounts: rows } = await service.list();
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

test('an outdated account list comes at once and says so, and the current one waits for the check under way', async context => {
  context.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  let signedIn = true, calls = 0;
  let release: () => void = () => undefined;
  let gate: Promise<void> = Promise.resolve();
  const service = createCliAccountService(async provider => {
    calls++;
    const answer = { ...authorized(provider), authenticated: provider === 'cursor' && signedIn };
    await gate;
    return answer;
  });
  const list = async (freshness?: Freshness) => {
    const { accounts, isOutdated } = await service.list(freshness);
    return [accounts.map(row => row.id).join(), isOutdated];
  };
  assert.deepEqual(await list('known'), ['cursor:default', false], 'the first list waits');
  assert.equal(calls, 2);

  // Signed out in a terminal, half a minute ago.
  signedIn = false;
  context.mock.timers.tick(30_000);
  gate = new Promise(resolve => { release = resolve; });
  assert.deepEqual(await list('known'), ['cursor:default', true]);
  assert.deepEqual(await list('known'), ['cursor:default', true]);
  const current = list();
  assert.equal(calls, 4, 'all of them share one check');
  release();
  assert.deepEqual(await current, ['', false]);
  assert.deepEqual(await list('known'), ['', false]);
  assert.equal(calls, 4);
});

/** Checks that are answered one by one, each with the state from when it began. */
function heldChecks() {
  const state = { signedIn: true };
  const held: Array<() => void> = [];
  const service = createCliAccountService(async provider => {
    const answer = { ...authorized(provider), authenticated: provider === 'cursor' && state.signedIn };
    await new Promise<void>(resolve => held.push(resolve));
    return answer;
  });
  const list = async (freshness?: Freshness) => {
    const { accounts, isOutdated } = await service.list(freshness);
    return [accounts.map(row => row.id).join(), isOutdated];
  };
  return { state, held, service, list, release: () => { for (const answer of held.splice(0)) answer(); } };
}

test('while a check is forced, the answer before it is an outdated one, however recent', async () => {
  const { state, held, service, list, release } = heldChecks();
  const first = list();
  release();
  assert.deepEqual(await first, ['cursor:default', false]);

  state.signedIn = false;
  const forced = list('new');
  assert.deepEqual(await list('known'), ['cursor:default', true]);
  const current = list();
  const quota = service.quota('cursor', false);
  assert.equal(held.length, 2, 'whoever needs a current answer waits for the forced check');
  release();
  assert.deepEqual(await forced, ['', false]);
  assert.deepEqual(await current, ['', false]);
  assert.equal((await quota).reason, '请先在账号管理中完成官方登录');
});

test('whoever waits for a check that is overtaken gets the answer of the later one', async () => {
  for (const overtake of ['a finished sign-in', 'a forced check'] as const) {
    const { state, held, service, list } = heldChecks();
    state.signedIn = false;
    const waiting = list();
    const [oldCursor, oldOpenCode] = held.splice(0);
    state.signedIn = true;
    if (overtake === 'a finished sign-in') service.loginChanged('cursor');
    const later = list(overtake === 'a forced check' ? 'new' : 'current');
    const [newCursor, newOpenCode = oldOpenCode] = held.splice(0);
    newCursor(); newOpenCode();
    assert.deepEqual(await later, ['cursor:default', false], overtake);
    oldCursor(); oldOpenCode();
    assert.deepEqual(await waiting, ['cursor:default', false], overtake);
    assert.equal(held.length, 0, 'without asking a third time');
  }
});

test('a check that fails is reported to whoever waits for it, and leaves the last answer in place', async () => {
  let online = true;
  const service = createCliAccountService(async provider => {
    if (!online) throw new Error('spawn failed');
    return authorized(provider);
  });
  await service.list();
  online = false;
  await assert.rejects(service.quota('cursor', true), /spawn failed/);
  const { accounts, isOutdated } = await service.list('known');
  assert.deepEqual([accounts.length, isOutdated], [2, true]);
  assert.deepEqual((await service.list()).accounts.map(row => row.id), ['opencode:default']);
  online = true;
  assert.equal((await service.list()).accounts.length, 2);
});

test('a list with an old plan label counts as outdated too', async context => {
  context.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  let planType = 'Pro';
  const service = createCliAccountService(async provider => ({ ...authorized(provider), authenticated: provider === 'cursor' }),
    async () => ({ status: 'available', planType, windows: [], checkedAt: 0, source: 'test', dashboardUrl: '' }));
  const plan = async (freshness?: Freshness) => {
    const { accounts: [cursor], isOutdated } = await service.list(freshness);
    return [cursor.subscriptionTier, isOutdated];
  };
  assert.deepEqual(await plan(), ['Pro', false]);
  planType = 'Ultra';
  context.mock.timers.tick(5 * 60_000);
  assert.deepEqual(await plan('known'), ['Pro', true]);
  assert.deepEqual(await plan(), ['Ultra', false]);
});

test('a forced list does not settle for a check that began before the sign-in', async () => {
  const { state, held, list } = heldChecks();
  state.signedIn = false;
  const poll = list();
  state.signedIn = true;
  const afterSignIn = list('new');
  assert.equal(held.length, 4);
  held[2](); held[3]();
  assert.deepEqual(await afterSignIn, ['cursor:default', false]);
  // The older check finishes last and must not bring the signed-out state back.
  held[0](); held[1]();
  await poll;
  assert.deepEqual(await list('known'), ['cursor:default', false]);
});

test('a sign-in made here discards the checks that began before it, forced ones too', async () => {
  let user = 'old';
  const gates: Array<() => void> = [];
  const open = () => { for (const release of gates.splice(0)) release(); };
  const service = createCliAccountService(async provider => {
    const answer = { ...authorized(provider), authenticated: provider === 'cursor', email: `${user}@example.test` };
    await new Promise<void>(resolve => gates.push(resolve));
    return answer;
  }, async () => ({ status: 'available', planType: `plan of ${user}`, windows: [], checkedAt: 0, source: 'test', dashboardUrl: '' }));
  const before = service.list('new');
  user = 'new';
  service.loginChanged('cursor');
  const after = service.list('new');
  open();
  assert.equal((await before).accounts[0]?.email, 'new@example.test');
  const { accounts: rows } = await after;
  assert.equal(rows[0]?.email, 'new@example.test');
  assert.equal(rows[0]?.subscriptionTier, 'plan of new');
  assert.equal((await service.list()).accounts[0]?.email, 'new@example.test', 'the late answer of the first check is not kept');
});

test('a billing read that fails keeps the plan shown, but only for the same login', async context => {
  context.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  let online = false, signedOut = false, email = 'first@example.test';
  // The real reader: it never throws, a failure is an answer without a plan.
  const readBilling = () => readCursorOfficialBilling({
    token: 'fixture',
    fetchImpl: async input => {
      if (signedOut) return new Response('{"error":"not_authenticated"}', { status: 401 });
      if (!online) throw new TypeError('fetch failed');
      return new Response(JSON.stringify(String(input).includes('full_stripe_profile') ? { membershipType: 'pro' } : {}));
    },
  });
  const service = createCliAccountService(async provider => ({ ...authorized(provider), email, authenticated: provider === 'cursor' }), readBilling);
  const tier = async (freshness?: Freshness) => {
    context.mock.timers.tick(5 * 60_000);
    await service.list(freshness);
    await new Promise(resolve => setImmediate(resolve));
    return (await service.list()).accounts[0].subscriptionTier;
  };
  assert.equal(await tier(), undefined);
  online = true;
  assert.equal(await tier(), 'Pro');
  online = false;
  assert.equal(await tier(), 'Pro');
  assert.equal(await tier('new'), 'Pro');
  assert.equal((await service.quota('cursor', false)).status, 'unavailable', 'a quota is never an old one');

  email = 'second@example.test';
  assert.equal(await tier('new'), undefined);
  email = 'first@example.test';
  assert.equal(await tier('new'), 'Pro');
  signedOut = true;
  assert.equal(await tier('new'), undefined);
});

/** One Cursor login whose status and billing are answered one by one, each with the user from when it was asked. */
function cursorLogin(options: { hasAddress?: boolean; tellsLogin?: boolean } = {}) {
  const state = { user: 'a', online: true, held: false };
  const waiting: Array<() => void> = [];
  const held = async <T>(answer: T): Promise<T> => {
    if (state.held) await new Promise<void>(resolve => waiting.push(resolve));
    return answer;
  };
  const service = createCliAccountService(
    provider => held({ ...authorized(provider), authenticated: provider === 'cursor', email: options.hasAddress === false ? null : `${state.user}@example.test` }),
    () => held({ status: 'available', ...(state.online ? { planType: `plan of ${state.user}` } : {}), windows: [], checkedAt: 0, source: state.user, dashboardUrl: '' }),
    options.tellsLogin ? () => state.user : undefined,
  );
  const settle = () => new Promise(resolve => setImmediate(resolve));
  return {
    state, service, waiting,
    release: async () => { for (const answer of waiting.splice(0)) answer(); await settle(); },
    shown: async (freshness?: Freshness) => {
      const { accounts: [row], isOutdated } = await service.list(freshness);
      return [row.email, row.subscriptionTier, isOutdated];
    },
  };
}

test('the plan of one Cursor login is never shown for another', async context => {
  context.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const { state, service, shown } = cursorLogin();
  assert.deepEqual(await shown(), ['a@example.test', 'plan of a', false]);
  // The status is asked for again long before the billing is.
  state.user = 'b';
  context.mock.timers.tick(30_000);
  assert.deepEqual(await shown(), ['b@example.test', 'plan of b', false]);
  assert.equal((await service.quota('cursor', false)).source, 'b');

  Object.assign(state, { user: 'c', online: false });
  context.mock.timers.tick(30_000);
  assert.deepEqual(await shown(), ['c@example.test', undefined, false]);
});

test('signing in as someone else in a terminal is noticed at once, without waiting for a check', async () => {
  const { state, service, shown } = cursorLogin({ tellsLogin: true });
  assert.deepEqual(await shown(), ['a@example.test', 'plan of a', false]);
  state.user = 'b';
  assert.deepEqual(await shown('known'), ['b@example.test', 'plan of b', false]);
  state.user = 'c';
  assert.equal((await service.quota('cursor', false)).source, 'c');
});

test('a Cursor login that changes between the status and the billing is read again', async () => {
  for (const how of ['here', 'in a terminal'] as const) {
    for (const hasAddress of [true, false]) {
      const { state, service, shown, waiting, release } = cursorLogin({ hasAddress, tellsLogin: how === 'in a terminal' });
      const expected = [hasAddress ? 'b@example.test' : undefined, 'plan of b', false];
      state.held = true;
      const list = shown();
      await release();
      assert.equal(waiting.length, 1, 'only the billing is missing');
      state.user = 'b';
      if (how === 'here') service.loginChanged('cursor');
      const quota = service.quota('cursor', false);
      state.held = false;
      await release();
      assert.deepEqual(await list, expected, how);
      assert.equal((await quota).source, 'b', how);
      state.online = false;
      service.loginChanged('cursor');
      assert.deepEqual(await shown(), hasAddress ? expected : [undefined, undefined, false], 'kept only for an address');
    }
  }
});

test('the key of a Cursor login stays the same when its token is renewed, and tells nothing', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-login-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const key = (accessToken?: string) => {
    fs.mkdirSync(path.join(root, 'cursor'), { recursive: true });
    fs.writeFileSync(path.join(root, 'cursor/auth.json'), JSON.stringify({ accessToken }));
    return readCursorLoginKey(root);
  };
  const token = (claims: object) => `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
  assert.equal(readCursorLoginKey(root), null);
  assert.equal(key(), null);
  const first = key(token({ sub: 'user_1', exp: 1 }));
  assert.match(first ?? '', /^[0-9a-f]{64}$/);
  assert.equal(key(token({ sub: 'user_1', exp: 2 })), first);
  assert.notEqual(key(token({ sub: 'user_2', exp: 2 })), first);
  assert.notEqual(key('opaque-1'), key('opaque-2'));
  assert.match(key(token({ exp: 1 })) ?? '', /^[0-9a-f]{64}$/);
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
  assert.deepEqual((await service.list()).accounts.map(row => row.id), ['cursor:default']);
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
  const { accounts: rows } = await service.list();
  const cursorRow = rows.find(row => row.provider === 'cursor');
  assert.equal(cursorRow?.subscriptionTier, 'Premium');
  const quota = await service.quota('cursor', false);
  assert.equal(quota.status, 'available');
  assert.equal(quota.planType, 'Premium');
  assert.equal(quota.windows.length, 1);
});
