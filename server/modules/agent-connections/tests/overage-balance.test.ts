import assert from 'node:assert/strict';
import test from 'node:test';

import { parseClaudeExtraUsage } from '@/modules/claude-accounts/index.js';
import { accountQuotasDb } from '@/modules/database/index.js';

import { parseCursorOnDemand, setCursorOnDemandSpend } from '../cursor-quota.service.js';
import {
  assertOverageAllowedForTurn,
  buildAntigravityOverageBalance,
  buildClaudeOverageBalance,
  buildCodexOverageBalance,
  buildCursorOverageBalance,
  clearMemoryOveragePreferences,
  isBaseQuotaExhausted,
  setOveragePreference,
} from '../overage-balance.service.js';

test('builds unified overage balance snapshots for agy, codex, claude and cursor', () => {
  clearMemoryOveragePreferences();

  const agyOff = buildAntigravityOverageBalance('antigravity:u1', {
    credits: 350,
    creditsReported: true,
    useG1Credits: false,
  });
  assert.equal(agyOff.enabled, false);
  assert.equal(agyOff.controlMode, 'native_local');
  assert.equal(agyOff.canToggleNative, true);
  assert.match(agyOff.balanceLabel, /350/);

  // 0 without a report means the CLI did not say, not that the balance is empty.
  const agyUnread = buildAntigravityOverageBalance('antigravity:u1', { credits: 0, creditsReported: false, useG1Credits: true });
  assert.equal(agyUnread.balanceAmount, null);
  assert.equal(agyUnread.balanceLabel, '已开启 AI Credits');

  const agyManaged = buildAntigravityOverageBalance('antigravity:ws', {
    status: 'managed',
    quotaMode: 'managed',
  });
  assert.equal(agyManaged.controlMode, 'managed');
  assert.equal(agyManaged.canToggleNative, false);

  const codexDefault = buildCodexOverageBalance('codex:c1', {
    ordinaryUsageAllowed: false,
    credits: { hasCredits: true, unlimited: false, balance: '42.5' },
  });
  assert.equal(codexDefault.enabled, true);
  assert.equal(codexDefault.controlMode, 'local_guard');
  assert.equal(codexDefault.balanceAmount, 42.5);
  assert.match(codexDefault.balanceLabel, /42\.5 Credits/);

  const expiring = [{ granted: 1250, remaining: 947.53756, expiresAt: 1800823434 }];
  const codexWorkspace = buildCodexOverageBalance('codex:c1', {
    credits: { hasCredits: true, unlimited: false, balance: '2197.53756', expiring },
  });
  assert.equal(codexWorkspace.balanceLabel, '剩余 2,197.5 Credits');
  assert.equal(codexWorkspace.balanceAmount, 2197.53756);
  assert.deepEqual(codexWorkspace.expiring, expiring);

  setOveragePreference('codex:c1', { guardEnabled: false });
  const codexOff = buildCodexOverageBalance('codex:c1', {
    ordinaryUsageAllowed: false,
    credits: { hasCredits: true, unlimited: false, balance: null },
  });
  assert.equal(codexOff.enabled, false);

  const claudeExtra = parseClaudeExtraUsage(
    {
      extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 1250, currency: 'USD', decimal_places: 2 },
      spend: {
        enabled: true,
        can_toggle: true,
        can_purchase_credits: true,
        used: { amount_minor: 1250, currency: 'USD', exponent: 2 },
        limit: { amount_minor: 5000, currency: 'USD', exponent: 2 },
      },
    },
    { amount: 2500 },
  );
  assert.equal(claudeExtra?.usedDollars, 12.5);
  assert.equal(claudeExtra?.limitDollars, 50);
  assert.equal(claudeExtra?.prepaidBalanceDollars, 25);

  const claudeBal = buildClaudeOverageBalance('claude:a1', { extraUsage: claudeExtra });
  assert.equal(claudeBal.enabled, true);
  assert.equal(claudeBal.controlMode, 'native_remote');
  assert.equal(claudeBal.canToggleNative, true);
  assert.match(claudeBal.balanceLabel, /\$12\.50 \/ \$50\.00/);

  const cursorOnDemand = parseCursorOnDemand(
    { spendLimitUsage: { individualUsed: 345, limitType: 'user' } },
    { hardLimit: 2147483647 },
  );
  assert.equal(cursorOnDemand?.enabled, true);
  assert.equal(cursorOnDemand?.kind, 'unlimited');
  assert.equal(cursorOnDemand?.usedDollars, 3.45);

  const cursorBal = buildCursorOverageBalance('cursor:default', { onDemand: cursorOnDemand });
  assert.equal(cursorBal.enabled, true);
  assert.equal(cursorBal.controlMode, 'native_remote');
  assert.equal(cursorBal.unlimited, true);
  assert.match(cursorBal.balanceLabel, /无上限/);
  assert.match(cursorBal.balanceLabel, /\$3\.45/);
});

test('setCursorOnDemandSpend preserves previous hardLimit when disabling and restores it when re-enabling', async () => {
  const sentPayloads: Record<string, unknown>[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes('GetHardLimit')) {
      return Response.json({ hardLimit: 100 });
    }
    if (url.includes('SetHardLimit')) {
      sentPayloads.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({});
    }
    return new Response('{}', { status: 404 });
  };

  const disabled = await setCursorOnDemandSpend(false, { token: 'fixture-token', fetchImpl: fetcher });
  assert.equal(disabled.ok, true);
  assert.equal(disabled.previousHardLimit, 100);
  assert.deepEqual(sentPayloads[0], { hardLimit: 0, noUsageBasedAllowed: true, preserveHardLimitPerUser: true });

  const reenabled = await setCursorOnDemandSpend(true, {
    token: 'fixture-token',
    previousHardLimit: 100,
    fetchImpl: async (input, init) => {
      if (String(input).includes('GetHardLimit')) return Response.json({ hardLimit: 0, noUsageBasedAllowed: true });
      sentPayloads.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({});
    },
  });
  assert.equal(reenabled.ok, true);
  assert.equal(reenabled.appliedHardLimit, 100);
  assert.deepEqual(sentPayloads[1], { hardLimit: 100, noUsageBasedAllowed: false, preserveHardLimitPerUser: true });
});

test('pre-turn overage guard blocks only when explicitly disabled and active base quota is exhausted', () => {
  clearMemoryOveragePreferences();
  const now = Date.now();
  const futureReset = Math.floor(now / 1000) + 3600;
  const pastReset = Math.floor(now / 1000) - 60;

  assert.equal(isBaseQuotaExhausted('codex', {
    checkedAt: now,
    ordinaryUsageAllowed: false,
    windows: [{ bucket: 'codex', remainingPercent: 0, resetsAt: futureReset }],
  }, now), true);

  // Past reset time means window already recovered -> do not falsely block.
  assert.equal(isBaseQuotaExhausted('codex', {
    checkedAt: now,
    ordinaryUsageAllowed: false,
    windows: [{ bucket: 'codex', remainingPercent: 0, resetsAt: pastReset }],
  }, now), false);

  accountQuotasDb.save('codex:guard-test', 'codex', {
    status: 'available',
    ordinaryUsageAllowed: false,
    checkedAt: now,
    windows: [{ bucket: 'codex', remainingPercent: 0, resetsAt: futureReset }],
  });

  // Default (not turned off) -> allowed.
  assert.doesNotThrow(() => assertOverageAllowedForTurn('codex', 'codex:guard-test'));

  // Explicitly turned off -> blocked.
  setOveragePreference('codex:guard-test', { guardEnabled: false });
  assert.throws(
    () => assertOverageAllowedForTurn('codex', 'codex:guard-test'),
    /OVERAGE_DISABLED_BY_USER|已关闭「使用账号余额跑任务」/,
  );

  // Third-party API connections are never blocked by native overage guard.
  assert.doesNotThrow(() => assertOverageAllowedForTurn('codex', 'api:custom-1'));

  // Turned back on -> allowed.
  setOveragePreference('codex:guard-test', { guardEnabled: true });
  assert.doesNotThrow(() => assertOverageAllowedForTurn('codex', 'codex:guard-test'));

  accountQuotasDb.remove('codex:guard-test');
});
