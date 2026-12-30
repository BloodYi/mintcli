import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import {
  evaluateIdleCompaction,
  IDLE_COMPACTION_LEAD_MS,
  idleCompactionService,
  type ClaudeCacheObservation,
  type IdleCompactionConfig,
} from '../services/idle-compaction.service.js';
import {
  parseUsageLimitReset,
  usageLimitRecoveryService,
  validateRecoveryResetTime,
} from '../services/usage-limit-recovery.service.js';

describe('parseUsageLimitReset & validateRecoveryResetTime', () => {
  it('parses Claude pipe unix seconds format accurately', () => {
    const res = parseUsageLimitReset('Claude AI usage limit reached|1765612800');
    assert.equal(res.isUsageLimit, true);
    assert.equal(res.resetAtIso, new Date(1765612800 * 1000).toISOString());
  });

  it('parses relative duration strings against nowMs', () => {
    const nowMs = Date.parse('2026-12-13T10:00:00.000Z');
    const res = parseUsageLimitReset('Rate limit exceeded. Try again in 1h 30m.', nowMs);
    assert.equal(res.isUsageLimit, true);
    assert.equal(res.resetAtIso, '2026-12-13T11:30:00.000Z');
  });

  it('keeps every unit in a reset duration and skips unrelated wait instructions', () => {
    const nowMs = Date.parse('2026-12-13T10:00:00.000Z');
    for (const [retry, expected] of [
      ['Try again in 2 hours 15 minutes', '2026-12-13T12:15:00.000Z'],
      ['Retry after 1 day 2 hrs 3 mins 4 secs', '2026-12-14T12:03:04.000Z'],
      ['Please wait until later. Retry in 1 minute 45 seconds', '2026-12-13T10:01:45.000Z'],
      ['Resets in 1h30m', '2026-12-13T11:30:00.000Z'],
    ]) {
      assert.equal(parseUsageLimitReset(`Rate limit exceeded. ${retry}`, nowMs).resetAtIso, expected, retry);
    }
  });

  it('returns isUsageLimit=false for unrelated errors', () => {
    const res = parseUsageLimitReset('SyntaxError: Unexpected token } in JSON');
    assert.equal(res.isUsageLimit, false);
    assert.equal(res.resetAtIso, null);
  });

  it('rejects reset timestamps earlier than failure time to avoid retry loops', () => {
    const failedAtMs = Date.parse('2026-12-13T10:00:00.000Z');
    assert.throws(
      () => validateRecoveryResetTime('2026-12-13T09:55:00.000Z', { failedAtMs, nowMs: failedAtMs }),
      /早于出错时间/,
    );
  });

  it('accepts future reset timestamps within 7 days', () => {
    const nowMs = Date.parse('2026-12-13T10:00:00.000Z');
    const resetMs = validateRecoveryResetTime('2026-12-13T15:00:00.000Z', { failedAtMs: nowMs - 1000, nowMs });
    assert.equal(resetMs, Date.parse('2026-12-13T15:00:00.000Z'));
  });
});

describe('evaluateIdleCompaction', () => {
  afterEach(() => {
    idleCompactionService.resetForTests();
    usageLimitRecoveryService.resetForTests();
  });

  const baseConfig: IdleCompactionConfig = {
    autoCompactEnabled: true,
    minContextTokens: 200_000,
    subscriptionTtlMinutes: 60,
    apiTtlMinutes: 5,
  };

  const baseObs: ClaudeCacheObservation = {
    sessionId: 'sess-1',
    userId: 1,
    usedTokens: 240_000,
    cacheCreationTokens: 50_000,
    cacheReadTokens: 180_000,
    isApiKey: false,
    lastCommand: 'refactor module',
    lastTurnWasCompact: false,
    lastObservedAt: Date.parse('2026-12-13T10:00:00.000Z'),
    completedAt: Date.parse('2026-12-13T10:00:10.000Z'),
    cacheExpiresAt: Date.parse('2026-12-13T11:00:00.000Z'),
    lastCompactedCompletedAt: null,
  };

  const idleGuards = (nowMs: number) => ({
    nowMs,
    isProcessing: false,
    hasPendingApprovals: false,
    hasBackgroundWork: false,
    isArchived: false,
    isSnoozed: false,
  });

  it('triggers compact_now inside the 2-minute lead window before cache expiry', () => {
    const nowMs = baseObs.cacheExpiresAt! - IDLE_COMPACTION_LEAD_MS + 10_000;
    const res = evaluateIdleCompaction(baseObs, baseConfig, idleGuards(nowMs));
    assert.equal(res.action, 'compact_now');
  });

  it('returns waiting_window instead of compact_now when autoCompactEnabled is false', () => {
    const nowMs = baseObs.cacheExpiresAt! - 60_000;
    const res = evaluateIdleCompaction(baseObs, { ...baseConfig, autoCompactEnabled: false }, idleGuards(nowMs));
    assert.equal(res.action, 'waiting_window');
  });

  it('recommends manual compact on return once prompt cache has expired', () => {
    const nowMs = baseObs.cacheExpiresAt! + 5_000;
    const res = evaluateIdleCompaction(baseObs, { ...baseConfig, autoCompactEnabled: false }, idleGuards(nowMs));
    assert.equal(res.action, 'expired_recommend_compact');
  });

  it('skips when context is under threshold, last turn was /compact, or background/approval/snooze is active', () => {
    const nearExpiry = baseObs.cacheExpiresAt! - 30_000;
    assert.equal(
      evaluateIdleCompaction({ ...baseObs, usedTokens: 150_000 }, baseConfig, idleGuards(nearExpiry)).action,
      'none',
    );
    assert.equal(
      evaluateIdleCompaction({ ...baseObs, lastTurnWasCompact: true }, baseConfig, idleGuards(nearExpiry)).action,
      'none',
    );
    assert.equal(
      evaluateIdleCompaction(baseObs, baseConfig, { ...idleGuards(nearExpiry), hasPendingApprovals: true }).action,
      'none',
    );
    assert.equal(
      evaluateIdleCompaction(baseObs, baseConfig, { ...idleGuards(nearExpiry), hasBackgroundWork: true }).action,
      'none',
    );
    assert.equal(
      evaluateIdleCompaction(baseObs, baseConfig, { ...idleGuards(nearExpiry), isSnoozed: true }).action,
      'none',
    );
  });
});
