import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import type { AnyRecord, NormalizedMessage } from '@/shared/types.js';

import {
  buildAutoContinuePrompt,
  computeQuotaRetryDelayMs,
  evaluateTurnOutcomeForAutoContinue,
  inspectQuotaSnapshotForAutoContinue,
  quotaAutoContinueService,
} from '../services/quota-auto-continue.service.js';

const BASE_NOW = Date.parse('2026-12-29T10:00:00.000Z');
const sec = (iso: string) => Math.round(Date.parse(iso) / 1000);
let msgSeq = 0;
function msg(fields: Partial<NormalizedMessage> & Pick<NormalizedMessage, 'kind' | 'provider' | 'sessionId'>): NormalizedMessage {
  return {
    id: `msg-${++msgSeq}`,
    timestamp: new Date(BASE_NOW).toISOString(),
    ...fields,
  };
}

describe('inspectQuotaSnapshotForAutoContinue', () => {
  it('identifies 5h exhaustion on Antigravity Gemini while weekly remains available', () => {
    const inspection = inspectQuotaSnapshotForAutoContinue(
      'antigravity',
      {
        status: 'available',
        checkedAt: BASE_NOW,
        windows: [
          { model: 'Gemini 3.1 Pro', type: 'five_hour', bucket: '5 小时', remainingPercent: 0, resetsAt: sec('2026-12-29T12:30:00.000Z') },
          { model: 'Gemini 3.1 Pro', type: 'weekly', bucket: '每周', remainingPercent: 64, resetsAt: sec('2027-01-03T00:00:00.000Z') },
          { model: 'Claude Sonnet', type: 'five_hour', bucket: '5 小时', remainingPercent: 100, resetsAt: sec('2026-12-29T15:00:00.000Z') },
        ],
      },
      { model: 'gemini-3.1-pro', nowMs: BASE_NOW },
    );

    assert.equal(inspection.known, true);
    assert.equal(inspection.exhausted, true);
    assert.equal(inspection.blockingWindow, '5h');
    assert.equal(inspection.nextResetAtMs, Date.parse('2026-12-29T12:30:00.000Z'));
    assert.equal(inspection.fiveHour?.remainingPercent, 0);
    assert.equal(inspection.weekly?.remainingPercent, 64);
  });

  it('waits for weekly reset when both 5h and weekly are exhausted', () => {
    const inspection = inspectQuotaSnapshotForAutoContinue(
      'antigravity',
      {
        status: 'available',
        checkedAt: BASE_NOW,
        windows: [
          { model: 'Gemini 3.1 Pro', type: 'five_hour', bucket: '5 小时', remainingPercent: 0, resetsAt: sec('2026-12-29T12:30:00.000Z') },
          { model: 'Gemini 3.1 Pro', type: 'weekly', bucket: '每周', remainingPercent: 0, resetsAt: sec('2027-01-01T08:00:00.000Z') },
        ],
      },
      { model: 'gemini-3.1-pro', nowMs: BASE_NOW },
    );

    assert.equal(inspection.exhausted, true);
    assert.equal(inspection.blockingWindow, 'weekly');
    assert.equal(inspection.nextResetAtMs, Date.parse('2027-01-01T08:00:00.000Z'));
  });

  it('marks stale 0% snapshots whose reset already passed as needing refresh rather than exhausted', () => {
    const inspection = inspectQuotaSnapshotForAutoContinue(
      'claude',
      {
        status: 'available',
        checkedAt: BASE_NOW - 60 * 60_000,
        windows: [
          { bucket: '5 小时', remainingPercent: 0, resetsAt: sec('2026-12-29T09:50:00.000Z') },
          { bucket: '7 天 (all models)', remainingPercent: 45, resetsAt: sec('2027-01-02T00:00:00.000Z') },
        ],
      },
      { nowMs: BASE_NOW },
    );

    assert.equal(inspection.exhausted, false);
    assert.equal(inspection.needsRefresh, true);
  });

  it('handles Codex ordinaryUsageAllowed=false and model-scoped Claude weekly windows', () => {
    const codex = inspectQuotaSnapshotForAutoContinue(
      'codex',
      {
        status: 'available',
        checkedAt: BASE_NOW,
        ordinaryUsageAllowed: false,
        windows: [
          { bucket: 'codex', minutes: 300, remainingPercent: 1, resetsAt: sec('2026-12-29T11:00:00.000Z') },
          { bucket: 'codex', minutes: 10080, remainingPercent: 50, resetsAt: sec('2027-01-03T00:00:00.000Z') },
        ],
      },
      { nowMs: BASE_NOW },
    );
    assert.equal(codex.exhausted, true);
    assert.equal(codex.blockingWindow, '5h');
    assert.equal(codex.nextResetAtMs, Date.parse('2026-12-29T11:00:00.000Z'));

    const claudeOpus = inspectQuotaSnapshotForAutoContinue(
      'claude',
      {
        status: 'available',
        checkedAt: BASE_NOW,
        windows: [
          { bucket: '5 小时', remainingPercent: 40, resetsAt: sec('2026-12-29T13:00:00.000Z') },
          { bucket: '7 天 (all models)', remainingPercent: 40, resetsAt: sec('2027-01-03T00:00:00.000Z') },
          { bucket: '7 天 (Opus only)', remainingPercent: 0, resetsAt: sec('2027-01-02T06:00:00.000Z') },
        ],
      },
      { model: 'claude-opus-4-6', nowMs: BASE_NOW },
    );
    assert.equal(claudeOpus.exhausted, true);
    assert.equal(claudeOpus.blockingWindow, 'weekly');
    assert.equal(claudeOpus.nextResetAtMs, Date.parse('2027-01-02T06:00:00.000Z'));
  });
});

describe('evaluateTurnOutcomeForAutoContinue & helpers', () => {
  it('detects provider quota errors, MintCLI overage guard blocks, and task status markers', () => {
    const overageEvents: NormalizedMessage[] = [
      msg({ kind: 'error', provider: 'antigravity', sessionId: 's1', content: 'Antigravity (agy) 当前账号基础配额已用尽，且已关闭「使用账号余额跑任务」开关。' }),
      msg({ kind: 'complete', provider: 'antigravity', sessionId: 's1', exitCode: 1, success: false }),
    ];
    const overageOutcome = evaluateTurnOutcomeForAutoContinue(overageEvents, BASE_NOW);
    assert.equal(overageOutcome.hitUsageLimit, true);
    assert.equal(overageOutcome.hasNonZeroExit, true);

    const agyTextEvents: NormalizedMessage[] = [
      msg({ kind: 'error', provider: 'antigravity', sessionId: 's1', content: '5小时额度已用尽（0%，重置时间 2026-12-29T14:00:00Z）' }),
      msg({ kind: 'complete', provider: 'antigravity', sessionId: 's1', exitCode: 1, success: false }),
    ];
    const agyOutcome = evaluateTurnOutcomeForAutoContinue(agyTextEvents, BASE_NOW);
    assert.equal(agyOutcome.hitUsageLimit, true);
    assert.equal(agyOutcome.parsedResetAtIso, '2026-12-29T14:00:00.000Z');

    const completedEvents: NormalizedMessage[] = [
      msg({ kind: 'text', role: 'assistant', provider: 'claude', sessionId: 's1', content: '全部修复完毕。\n[TASK_COMPLETED]' }),
      msg({ kind: 'complete', provider: 'claude', sessionId: 's1', exitCode: 0, success: true }),
    ];
    const completed = evaluateTurnOutcomeForAutoContinue(completedEvents, BASE_NOW);
    assert.equal(completed.hitUsageLimit, false);
    assert.equal(completed.taskCompletedMarker, true);

    assert.ok(buildAutoContinuePrompt(null, 2).includes('第 2 次续跑'));
    assert.equal(computeQuotaRetryDelayMs(0, true), 15_000);
    assert.equal(computeQuotaRetryDelayMs(1, true), 30_000);
    assert.equal(computeQuotaRetryDelayMs(0, false), 5 * 60_000);
  });
});

describe('quotaAutoContinueService multi-cycle lifecycle', () => {
  afterEach(() => {
    quotaAutoContinueService._resetForTests();
  });

  it('loops across 5h reset -> weekly reset -> rollover lag -> task completion without switching accounts', async () => {
    let nowMs = BASE_NOW;
    let processing = true;
    let liveQuota: AnyRecord = {
      status: 'available',
      checkedAt: BASE_NOW,
      windows: [
        { model: 'Gemini 3.1 Pro', type: 'five_hour', bucket: '5 小时', remainingPercent: 8, resetsAt: sec('2026-12-29T12:00:00.000Z') },
        { model: 'Gemini 3.1 Pro', type: 'weekly', bucket: '每周', remainingPercent: 30, resetsAt: sec('2027-01-01T08:00:00.000Z') },
      ],
    };
    const dispatched: { sessionId: string; content: string; options: AnyRecord }[] = [];

    quotaAutoContinueService._setDependenciesForTests({
      now: () => nowMs,
      getSession: (sessionId) => ({ session_id: sessionId, provider: 'antigravity', model: 'gemini-3.1-pro', isArchived: 0 }),
      getLastTurnSettings: () => ({ connectionId: 'acct-locked', model: 'gemini-3.1-pro', permissionMode: 'bypassPermissions' }),
      resolveConnectionId: async () => 'antigravity:acct-locked',
      fetchQuota: async () => liveQuota,
      getCachedQuota: () => liveQuota,
      fetchHistory: async () => ({ messages: [] }),
      isProcessing: () => processing,
      hasBackgroundWork: () => false,
      hasPendingApprovals: () => false,
      dispatchTurn: async (input) => {
        dispatched.push({ sessionId: input.sessionId, content: input.content, options: input.options });
        return { started: true, error: null };
      },
    });

    // 1. User enables auto-continue while task is actively running and 5h quota is low (8%).
    const armed = await quotaAutoContinueService.enable({
      sessionId: 'sess-loop',
      userId: 1,
      connectionId: 'antigravity:acct-locked',
    });
    assert.equal(armed.enabled, true);
    assert.equal(armed.status, 'armed');
    assert.equal(armed.connectionId, 'antigravity:acct-locked');
    assert.equal(dispatched.length, 0);

    // 2. Turn 1 hits 5h quota exhaustion (5h=0%, weekly=25%).
    processing = false;
    liveQuota = {
      status: 'available',
      checkedAt: nowMs,
      windows: [
        { model: 'Gemini 3.1 Pro', type: 'five_hour', bucket: '5 小时', remainingPercent: 0, resetsAt: sec('2026-12-29T12:00:00.000Z') },
        { model: 'Gemini 3.1 Pro', type: 'weekly', bucket: '每周', remainingPercent: 25, resetsAt: sec('2027-01-01T08:00:00.000Z') },
      ],
    };
    const caught5h = await quotaAutoContinueService.handleQuotaExhaustionOnTurnEnd({
      sessionId: 'sess-loop',
      provider: 'antigravity',
      finishedRun: {
        events: [
          msg({ kind: 'error', provider: 'antigravity', sessionId: 'sess-loop', content: 'RESOURCE_EXHAUSTED: 5h quota exceeded' }),
          msg({ kind: 'complete', provider: 'antigravity', sessionId: 'sess-loop', exitCode: 1, success: false }),
        ],
      },
    });
    assert.equal(caught5h, true);
    const waiting5h = quotaAutoContinueService.getState('sess-loop')!;
    assert.equal(waiting5h.status, 'waiting_reset');
    assert.equal(waiting5h.blockingWindow, '5h');
    assert.equal(waiting5h.nextResumeAt, '2026-12-29T12:00:05.000Z');

    // 3. 5h quota refreshes! Wakeup fires immediately and dispatches Turn 2 on the SAME locked account.
    nowMs = Date.parse('2026-12-29T12:00:05.000Z');
    liveQuota = {
      status: 'available',
      checkedAt: nowMs,
      windows: [
        { model: 'Gemini 3.1 Pro', type: 'five_hour', bucket: '5 小时', remainingPercent: 100, resetsAt: sec('2026-12-29T17:00:00.000Z') },
        { model: 'Gemini 3.1 Pro', type: 'weekly', bucket: '每周', remainingPercent: 25, resetsAt: sec('2027-01-01T08:00:00.000Z') },
      ],
    };
    const resumed1 = await quotaAutoContinueService.handleScheduledWakeup('sess-loop');
    assert.equal(resumed1?.status, 'armed');
    assert.equal(resumed1?.resumeCount, 1);
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].options.connectionId, 'acct-locked');
    assert.equal(dispatched[0].options.permissionMode, 'bypassPermissions');

    // 4. Turn 2 runs until WEEKLY quota hits 0% (while 5h resets earlier at 17:00).
    nowMs = Date.parse('2026-12-29T13:30:00.000Z');
    liveQuota = {
      status: 'available',
      checkedAt: nowMs,
      windows: [
        { model: 'Gemini 3.1 Pro', type: 'five_hour', bucket: '5 小时', remainingPercent: 40, resetsAt: sec('2026-12-29T17:00:00.000Z') },
        { model: 'Gemini 3.1 Pro', type: 'weekly', bucket: '每周', remainingPercent: 0, resetsAt: sec('2027-01-01T08:00:00.000Z') },
      ],
    };
    const caughtWeekly = await quotaAutoContinueService.handleQuotaExhaustionOnTurnEnd({
      sessionId: 'sess-loop',
      provider: 'antigravity',
      finishedRun: {
        events: [
          msg({ kind: 'error', provider: 'antigravity', sessionId: 'sess-loop', content: 'Antigravity (agy) 当前账号基础配额已用尽' }),
          msg({ kind: 'complete', provider: 'antigravity', sessionId: 'sess-loop', exitCode: 1, success: false }),
        ],
      },
    });
    assert.equal(caughtWeekly, true);
    const waitingWeekly = quotaAutoContinueService.getState('sess-loop')!;
    assert.equal(waitingWeekly.enabled, true);
    assert.equal(waitingWeekly.status, 'waiting_reset');
    assert.equal(waitingWeekly.blockingWindow, 'weekly');
    assert.equal(waitingWeekly.nextResumeAt, '2027-01-01T08:00:05.000Z');

    // 5. Weekly reset instant arrives, but provider lags 15s (still 0% with untimed exhausted).
    nowMs = Date.parse('2027-01-01T08:00:05.000Z');
    liveQuota = {
      status: 'available',
      checkedAt: nowMs,
      windows: [
        { model: 'Gemini 3.1 Pro', type: 'weekly', bucket: '每周', remainingPercent: 0, resetsAt: null },
      ],
    };
    const lagged = await quotaAutoContinueService.handleScheduledWakeup('sess-loop');
    assert.equal(lagged?.status, 'waiting_reset');
    assert.equal(lagged?.consecutiveCheckRetries, 1);
    assert.equal(lagged?.nextResumeAt, '2027-01-01T08:00:20.000Z');
    assert.equal(dispatched.length, 1);

    // 6. 15 seconds later weekly quota recovers -> immediately dispatches Turn 3!
    nowMs = Date.parse('2027-01-01T08:00:20.000Z');
    liveQuota = {
      status: 'available',
      checkedAt: nowMs,
      windows: [
        { model: 'Gemini 3.1 Pro', type: 'five_hour', bucket: '5 小时', remainingPercent: 100, resetsAt: sec('2027-01-01T13:00:00.000Z') },
        { model: 'Gemini 3.1 Pro', type: 'weekly', bucket: '每周', remainingPercent: 100, resetsAt: sec('2027-01-08T08:00:00.000Z') },
      ],
    };
    const resumed2 = await quotaAutoContinueService.handleScheduledWakeup('sess-loop');
    assert.equal(resumed2?.status, 'armed');
    assert.equal(resumed2?.resumeCount, 2);
    assert.equal(dispatched.length, 2);
    assert.equal(dispatched[1].options.connectionId, 'acct-locked');

    // 7. Turn 3 completes the task cleanly -> auto-continue marks completed and stops!
    const finalRun = {
      events: [
        msg({ kind: 'text', role: 'assistant', provider: 'antigravity', sessionId: 'sess-loop', content: '所有迁移和测试都已完成。\n[TASK_COMPLETED]' }),
        msg({ kind: 'complete', provider: 'antigravity', sessionId: 'sess-loop', exitCode: 0, success: true }),
      ],
    };
    const quotaHandled = await quotaAutoContinueService.handleQuotaExhaustionOnTurnEnd({
      sessionId: 'sess-loop',
      provider: 'antigravity',
      finishedRun: finalRun,
    });
    assert.equal(quotaHandled, false);
    const normalAction = await quotaAutoContinueService.handleNormalTurnEnd({
      sessionId: 'sess-loop',
      provider: 'antigravity',
      finishedRun: finalRun,
    });
    assert.equal(normalAction, 'completed');

    const doneState = quotaAutoContinueService.getState('sess-loop')!;
    assert.equal(doneState.enabled, false);
    assert.equal(doneState.status, 'completed');
    assert.equal(doneState.resumeCount, 2);
  });

  it('immediately enters waiting_reset when enabled while idle with 0% quota or waitForNextReset=true', async () => {
    const nowMs = BASE_NOW;
    let liveQuota: AnyRecord = {
      status: 'available',
      checkedAt: nowMs,
      windows: [
        { model: 'Gemini 3.1 Pro', type: 'five_hour', bucket: '5 小时', remainingPercent: 0, resetsAt: sec('2026-12-29T11:30:00.000Z') },
        { model: 'Gemini 3.1 Pro', type: 'weekly', bucket: '每周', remainingPercent: 80, resetsAt: sec('2027-01-03T00:00:00.000Z') },
      ],
    };

    quotaAutoContinueService._setDependenciesForTests({
      now: () => nowMs,
      getSession: (sessionId) => ({ session_id: sessionId, provider: 'antigravity', model: 'gemini-3.1-pro', isArchived: 0 }),
      getLastTurnSettings: () => ({ connectionId: 'acct-1' }),
      resolveConnectionId: async () => 'antigravity:acct-1',
      fetchQuota: async () => liveQuota,
      getCachedQuota: () => liveQuota,
      fetchHistory: async () => ({ messages: [] }),
      isProcessing: () => false,
      hasBackgroundWork: () => false,
      hasPendingApprovals: () => false,
    });

    const waitingFromZero = await quotaAutoContinueService.enable({
      sessionId: 'sess-zero',
      userId: 1,
    });
    assert.equal(waitingFromZero.status, 'waiting_reset');
    assert.equal(waitingFromZero.blockingWindow, '5h');
    assert.equal(waitingFromZero.nextResumeAt, '2026-12-29T11:30:05.000Z');

    // Now test low-but-nonzero 5h quota with explicit waitForNextReset: true
    liveQuota = {
      status: 'available',
      checkedAt: nowMs,
      windows: [
        { model: 'Gemini 3.1 Pro', type: 'five_hour', bucket: '5 小时', remainingPercent: 4, resetsAt: sec('2026-12-29T10:25:00.000Z') },
        { model: 'Gemini 3.1 Pro', type: 'weekly', bucket: '每周', remainingPercent: 80, resetsAt: sec('2027-01-03T00:00:00.000Z') },
      ],
    };
    const waitingUpcoming = await quotaAutoContinueService.enable({
      sessionId: 'sess-low',
      userId: 1,
      waitForNextReset: true,
    });
    assert.equal(waitingUpcoming.status, 'waiting_reset');
    assert.equal(waitingUpcoming.blockingWindow, '5h');
    assert.equal(waitingUpcoming.nextResumeAt, '2026-12-29T10:25:05.000Z');

    // Disabling cancels waiting cleanly
    const disabled = quotaAutoContinueService.disable('sess-low');
    assert.equal(disabled?.enabled, false);
    assert.equal(disabled?.status, 'disabled');
    assert.equal(disabled?.nextResumeAt, null);
  });

  it('pauses safely on user abort, [TASK_BLOCKED], and auth expiration', async () => {
    const nowMs = BASE_NOW;
    let liveQuota: AnyRecord = {
      status: 'available',
      checkedAt: nowMs,
      windows: [{ bucket: '5 小时', remainingPercent: 50, resetsAt: sec('2026-12-29T14:00:00.000Z') }],
    };

    quotaAutoContinueService._setDependenciesForTests({
      now: () => nowMs,
      getSession: (sessionId) => ({ session_id: sessionId, provider: 'claude', model: 'claude-sonnet', isArchived: 0 }),
      getLastTurnSettings: () => ({ connectionId: 'c1' }),
      resolveConnectionId: async () => 'claude:c1',
      fetchQuota: async () => liveQuota,
      getCachedQuota: () => liveQuota,
      fetchHistory: async () => ({ messages: [] }),
      isProcessing: () => false,
      hasBackgroundWork: () => false,
      hasPendingApprovals: () => false,
    });

    await quotaAutoContinueService.enable({ sessionId: 'sess-abort', userId: 1 });
    quotaAutoContinueService.onUserAbort('sess-abort');
    assert.equal(quotaAutoContinueService.getState('sess-abort')?.status, 'paused');
    assert.equal(quotaAutoContinueService.getState('sess-abort')?.enabled, false);

    await quotaAutoContinueService.enable({ sessionId: 'sess-blocked', userId: 1 });
    const blockedRes = await quotaAutoContinueService.handleNormalTurnEnd({
      sessionId: 'sess-blocked',
      provider: 'claude',
      finishedRun: {
        events: [
          msg({ kind: 'text', role: 'assistant', provider: 'claude', sessionId: 'sess-blocked', content: '需要你提供部署密码。\n[TASK_BLOCKED]' }),
          msg({ kind: 'complete', provider: 'claude', sessionId: 'sess-blocked', exitCode: 0, success: true }),
        ],
      },
    });
    assert.equal(blockedRes, 'paused');

    liveQuota = { status: 'auth_expired', authExpired: true, windows: [], checkedAt: nowMs };
    const authPaused = await quotaAutoContinueService.enable({ sessionId: 'sess-auth', userId: 1 });
    assert.equal(authPaused.status, 'paused');
    assert.equal(authPaused.enabled, false);
  });
});

describe('quota auto-continue races and terminal events', () => {
  const sessionId = 'same-millisecond';
  const provider = 'claude';
  const request = { sessionId, userId: 1, connectionId: 'account-a' };
  const enabled = { ...request, waitForNextReset: true };
  const healthy = {
    status: 'available', checkedAt: BASE_NOW,
    windows: [{ type: 'five_hour', remainingPercent: 70, resetsAt: BASE_NOW + 60_000 }],
  };
  const service = quotaAutoContinueService;
  afterEach(() => service._resetForTests());

  function setup(messages: NormalizedMessage[] = []) {
    const sent: string[] = [];
    const options: AnyRecord[] = [];
    let snapshot = Promise.resolve<AnyRecord | null>(healthy);
    let accepted = true;
    let dispatchError = false;
    let archived = false;
    let approvals = false;
    service._setDependenciesForTests({
      now: () => BASE_NOW,
      getSession: () => ({ session_id: sessionId, provider, isArchived: Number(archived) }),
      getLastTurnSettings: () => ({}),
      fetchQuota: () => snapshot,
      getCachedQuota: () => healthy,
      fetchHistory: async () => ({ messages }),
      isProcessing: () => false,
      hasBackgroundWork: () => false,
      hasPendingApprovals: () => approvals,
      dispatchTurn: async ({ content, options: turnOptions }) => {
        if (dispatchError) throw new Error('admission result unavailable');
        if (!accepted) return { started: false, error: 'busy' };
        options.push(turnOptions);
        sent.push(content);
        return { started: true, error: null };
      },
    });
    return {
      sent,
      options,
      setAccepted(value: boolean) { accepted = value; },
      failDispatch() { dispatchError = true; },
      setQuota(value: AnyRecord | null) { snapshot = Promise.resolve(value); },
      failQuota() { snapshot = Promise.reject(new Error('quota temporarily unavailable')); },
      holdQuota() {
        let finish!: (value: AnyRecord) => void;
        snapshot = new Promise((resolve) => { finish = resolve; });
        return () => finish(healthy);
      },
      archive() { archived = true; },
      requireApproval() { approvals = true; },
    };
  }

  it('arms an opted-in draft synchronously on the actual first account and honors an immediate stop', () => {
    const fixture = setup();
    service.onTurnStart({ ...request, provider });
    assert.equal(service.getState(sessionId), null);
    service.onTurnStart({ ...request, provider, enableQuotaAutoContinue: true });
    const state = service.getState(sessionId);
    assert.equal(state?.status, 'armed');
    assert.equal(state?.connectionId, 'claude:account-a');
    assert.equal(state?.nextResumeAt, null);
    service.onUserAbort(sessionId);
    assert.equal(service.getState(sessionId)?.status, 'paused');
    service.onTurnStart({ ...request, provider });
    assert.equal(service.getState(sessionId)?.enabled, false);
    assert.deepEqual(fixture.sent, []);
  });

  it('retries an undelivered first prompt with its attachments exactly once, including after a busy admission', async () => {
    const fixture = setup();
    service.onTurnStart({ ...request, provider, enableQuotaAutoContinue: true });
    const image = { path: '/test/first.png', mimeType: 'image/png' };
    const file = { path: '/test/notes.md' };
    const undeliveredPrompt = msg({ sessionId, provider, kind: 'text', role: 'user', content: 'check my notes', images: [image], files: [file] });
    const finishedRun = { events: [msg({ sessionId, provider, kind: 'error', content: 'quota exceeded, retry in 1h' })] };
    assert.equal(await service.handleQuotaExhaustionOnTurnEnd({ sessionId, provider, finishedRun, undeliveredPrompt }), true);
    const waiting = service.getState(sessionId);
    assert.equal(waiting?.status, 'waiting_reset');
    assert.ok(!JSON.stringify(waiting).includes('check my notes'));
    fixture.setAccepted(false);
    assert.equal((await service.handleScheduledWakeup(sessionId))?.resumeCount, 0);
    fixture.setAccepted(true);
    assert.equal((await service.handleScheduledWakeup(sessionId))?.resumeCount, 1);
    assert.deepEqual(fixture.sent, ['check my notes']);
    assert.deepEqual(fixture.options[0].attachments, [image, file]);
    assert.equal(fixture.options[0].connectionId, 'account-a');
    await service.handleQuotaExhaustionOnTurnEnd({ sessionId, provider, finishedRun });
    await service.handleScheduledWakeup(sessionId);
    assert.equal(fixture.sent.length, 2);
    assert.ok(!fixture.sent[1].includes('check my notes'));
    assert.equal(fixture.options[1].attachments, undefined);
  });

  for (const [label, snapshot] of [
    ['a failed live read with a healthy old cache', null],
    ['an explicitly stale fallback', { ...healthy, stale: true }],
    ['a failed provider response', { status: 'unavailable', windows: [] }],
    ['an empty response with no quota data', { status: 'available', windows: [] }],
    ['a 0% window whose reset just passed', { ...healthy, windows: [{ type: 'five_hour', remainingPercent: 0, resetsAt: BASE_NOW - 1 }] }],
  ] as const) {
    it(`does not spend a retry on ${label}`, async () => {
      const fixture = setup();
      await service.enable(enabled);
      fixture.setQuota(snapshot);
      assert.equal((await service.handleScheduledWakeup(sessionId))?.status, 'waiting_reset');
      assert.deepEqual(fixture.sent, []);
      fixture.setQuota(healthy);
      await service.handleScheduledWakeup(sessionId);
      assert.equal(fixture.sent.length, 1);
    });
  }

  it('ignores rate-limit examples in a successful response without requiring a task marker', async () => {
    const fixture = setup();
    await service.enable(request);
    const finishedRun = { events: [
      msg({ sessionId, provider, kind: 'text', role: 'assistant', content: 'I fixed HTTP 429 handling in the rate-limit parser.' }),
      msg({ sessionId, provider, kind: 'complete', exitCode: 0, success: true }),
    ] };
    assert.equal(await service.handleQuotaExhaustionOnTurnEnd({ sessionId, provider, finishedRun }), false);
    assert.equal(await service.handleNormalTurnEnd({ sessionId, provider, finishedRun }), 'completed');
    assert.deepEqual(fixture.sent, []);
  });

  it('pauses an ambiguous dispatch failure without counting it or retrying it', async () => {
    const fixture = setup();
    await service.enable(enabled);
    fixture.failDispatch();
    const result = await service.handleScheduledWakeup(sessionId);
    assert.equal(result?.status, 'paused');
    assert.equal(result.resumeCount, 0);
    assert.equal(result.enabled, false);
    assert.equal(result.nextResumeAt, null);
    assert.equal((await service.handleScheduledWakeup(sessionId))?.status, 'paused');
    assert.deepEqual(fixture.sent, []);
  });

  it('does not retry unrelated errors just because the last turn also spent the remaining quota', async () => {
    const fixture = setup();
    await service.enable(request);
    fixture.setQuota({ ...healthy, windows: [{ type: 'five_hour', remainingPercent: 0, resetsAt: BASE_NOW + 60_000 }] });
    const finishedRun = { events: [msg({ sessionId, provider, kind: 'error', content: 'Workspace permission denied' })] };
    assert.equal(await service.handleQuotaExhaustionOnTurnEnd({ sessionId, provider, finishedRun }), false);
    assert.equal(await service.handleNormalTurnEnd({ sessionId, provider, finishedRun }), 'paused');
    assert.deepEqual(fixture.sent, []);
  });

  const nextStep = { sessionId, provider, finishedRun: { events: [
    msg({ sessionId, provider, kind: 'text', role: 'assistant', content: 'More work\n[TASK_CONTINUE]' }),
  ] } };
  for (const [label, snapshot, expected] of [
    ['expired credentials', { status: 'auth_expired', windows: [] }, 'paused'],
    ['a failed live refresh', null, 'waiting_reset'],
    ['a new limit', { ...healthy, windows: [{ type: 'five_hour', remainingPercent: 0, resetsAt: BASE_NOW + 60_000 }] }, 'waiting_reset'],
  ] as const) {
    it(`does not follow a continue marker on ${label} despite a positive cached balance`, async () => {
      const fixture = setup();
      await service.enable(request);
      fixture.setQuota(snapshot);
      assert.equal(await service.handleNormalTurnEnd(nextStep), expected);
      assert.equal(service.getState(sessionId)?.status, expected);
      assert.deepEqual(fixture.sent, []);
    });
  }

  it('rechecks pending permissions before following a continue marker', async () => {
    const fixture = setup();
    await service.enable(request);
    const release = fixture.holdQuota();
    const pending = service.handleNormalTurnEnd(nextStep);
    await Promise.resolve();
    fixture.requireApproval();
    release();
    assert.equal(await pending, 'none');
    assert.deepEqual(fixture.sent, []);
  });

  it('does not send an immediate recovery over a pending permission request on enable', async () => {
    const fixture = setup([msg({ sessionId, provider, kind: 'error', content: 'usage_limit_reached' })]);
    fixture.requireApproval();
    const state = await service.enable(request);
    assert.equal(state.resumeCount, 0);
    assert.deepEqual(fixture.sent, []);
  });

  it('keeps an active watcher on its locked account when scheduling the next reset', async () => {
    const fixture = setup();
    await service.enable(request);
    const state = await service.enable({ ...enabled, connectionId: 'account-b' });
    assert.equal(state.connectionId, 'claude:account-a');
    await service.handleScheduledWakeup(sessionId);
    assert.equal(fixture.options[0]?.connectionId, 'account-a');
  });

  it('never sends a pending prompt to an archived session on enable', async () => {
    const fixture = setup([msg({ sessionId, provider, kind: 'error', content: 'usage_limit_reached' })]);
    const release = fixture.holdQuota();
    const enabling = service.enable(request);
    fixture.archive();
    release();
    await assert.rejects(enabling, { code: 'AUTO_CONTINUE_CHANGED' });
    assert.deepEqual(fixture.sent, []);
  });

  it('follows a genuine continue marker once when the account is healthy', async () => {
    const fixture = setup();
    await service.enable(request);
    assert.equal(await service.handleNormalTurnEnd(nextStep), 'continued');
    assert.equal(fixture.sent.length, 1);
    assert.equal(service.getState(sessionId)?.consecutiveNormalContinues, 1);
    assert.equal(service.getState(sessionId)?.resumeCount, 0);
  });

  for (const action of ['disable', 'dismiss', 'onUserAbort'] as const) {
    it(`does not resume or restore an old snapshot after ${action} during a live quota check`, async () => {
      const fixture = setup();
      await service.enable(enabled);
      const release = fixture.holdQuota();
      const view = service.getSessionView(sessionId, { refreshQuota: true });
      const wakeup = service.handleScheduledWakeup(sessionId);
      assert.equal(service.getState(sessionId)?.status, 'resuming');
      service[action](sessionId);
      const expected = service.getState(sessionId);
      release();
      assert.deepEqual((await view).state, expected);
      assert.deepEqual(await wakeup, expected);
      assert.deepEqual(service.getState(sessionId), expected);
      assert.deepEqual(fixture.sent, []);
    });
  }

  it('lets a newer manual turn take over a wakeup even when timestamps match', async () => {
    const fixture = setup();
    await service.enable(enabled);
    const release = fixture.holdQuota();
    const wakeup = service.handleScheduledWakeup(sessionId);
    const view = service.getSessionView(sessionId, { refreshQuota: true });
    service.onTurnStart({ sessionId, provider, connectionId: 'account-b' });
    release();
    assert.equal((await wakeup)?.connectionId, 'claude:account-b');
    assert.equal((await view).quota, null);
    assert.equal(service.getState(sessionId)?.lastQuota, null);
    assert.deepEqual(fixture.sent, []);
  });

  it('does not rearm a disabled watcher when a turn-end quota lookup resolves', async () => {
    const fixture = setup();
    await service.enable(request);
    const release = fixture.holdQuota();
    const turn = service.handleQuotaExhaustionOnTurnEnd({
      sessionId, provider, finishedRun: { events: [msg({ sessionId, provider, kind: 'error', content: 'quota exceeded' })] },
    });
    service.disable(sessionId);
    release();
    await turn;
    assert.equal(service.getState(sessionId)?.status, 'disabled');
  });

  it('does not let an earlier enable overwrite a more recent disable', async () => {
    const fixture = setup();
    await service.enable(request);
    const release = fixture.holdQuota();
    const enabling = service.enable(enabled);
    service.disable(sessionId);
    release();
    assert.equal((await enabling).status, 'disabled');
    assert.equal(service.getState(sessionId)?.status, 'disabled');
  });

  for (const change of ['archive', 'requireApproval'] as const) {
    it(`rechecks ${change} before dispatching after a slow quota lookup`, async () => {
      const fixture = setup();
      await service.enable(enabled);
      const release = fixture.holdQuota();
      const wakeup = service.handleScheduledWakeup(sessionId);
      fixture[change]();
      release();
      assert.equal((await wakeup)?.status, change === 'archive' ? 'disabled' : 'waiting_reset');
      assert.deepEqual(fixture.sent, []);
    });
  }

  for (const [terminal, expected] of [
    [{ exitCode: 1, success: false }, 'paused'],
    [{ exitCode: 0, success: true }, 'paused'],
    [{ exitCode: 0, continuing: true }, 'none'],
  ] as const) {
    it(`does not treat an empty turn as completed when the terminal frame is ${JSON.stringify(terminal)}`, async () => {
      setup();
      await service.enable(request);
      const finishedRun = { events: [msg({ sessionId, provider, kind: 'complete', ...terminal })] };
      assert.equal(await service.handleNormalTurnEnd({ sessionId, provider, finishedRun }), expected);
      assert.notEqual(service.getState(sessionId)?.status, 'completed');
    });
  }

  it('does not retry a completed answer discussing HTTP 429 or quoted continuation tokens', async () => {
    const fixture = setup();
    await service.enable(request);
    const finishedRun = { events: [
      msg({ sessionId, provider, kind: 'text', role: 'assistant', content: 'Fixed HTTP 429 and the [TASK_BLOCKED] handling.\n[TASK_COMPLETED]' }),
      msg({ sessionId, provider, kind: 'complete', exitCode: 0, success: true }),
    ] };
    assert.equal(await service.handleQuotaExhaustionOnTurnEnd({ sessionId, provider, finishedRun }), false);
    assert.equal(await service.handleNormalTurnEnd({ sessionId, provider, finishedRun }), 'completed');
    assert.deepEqual(fixture.sent, []);
  });

  it('requires a standalone final directive before sending a continuation', () => {
    const evaluate = (content: string) => evaluateTurnOutcomeForAutoContinue([
      msg({ sessionId, provider, kind: 'text', role: 'assistant', content }),
    ]).taskContinueMarker;
    assert.equal(evaluate('The example syntax is `[TASK_CONTINUE]`'), false);
    assert.equal(evaluate('Remaining work\n`[TASK_CONTINUE]`'), true);
  });

  it('does not continue on a stale history marker when the new turn produced no text', async () => {
    const fixture = setup([
      msg({ sessionId, provider, kind: 'text', role: 'user', content: 'old task' }),
      msg({ sessionId, provider, kind: 'text', role: 'assistant', content: '[TASK_CONTINUE]' }),
    ]);
    await service.enable(request);
    const finishedRun = { events: [
      msg({ sessionId, provider, kind: 'text', role: 'user', content: 'new task' }),
      msg({ sessionId, provider, kind: 'complete', exitCode: 0 }),
    ] };
    assert.equal(await service.handleNormalTurnEnd({ sessionId, provider, finishedRun }), 'paused');
    assert.deepEqual(fixture.sent, []);
  });

  it('ignores a pending first enable when another account starts a new turn', async () => {
    const fixture = setup();
    const release = fixture.holdQuota();
    const enabling = service.enable(enabled);
    service.onTurnStart({ sessionId, provider, connectionId: 'account-b' });
    release();
    await assert.rejects(enabling, { code: 'AUTO_CONTINUE_CHANGED' });
    assert.equal(service.getState(sessionId), null);
  });

  it('rearms a failed quota check and only dispatches once when it recovers', async () => {
    const fixture = setup();
    await service.enable(enabled);
    fixture.failQuota();
    const result = await service.handleScheduledWakeup(sessionId);
    assert.equal(result?.status, 'waiting_reset');
    assert.ok(Date.parse(result?.nextResumeAt ?? '') > BASE_NOW);
    assert.equal(fixture.sent.length, 0);
    fixture.setQuota(healthy);
    await Promise.all([service.handleScheduledWakeup(sessionId), service.handleScheduledWakeup(sessionId)]);
    assert.equal(fixture.sent.length, 1);
  });

  it('treats a zero quota with an invalid date as exhausted with an unknown reset', async () => {
    const fixture = setup();
    await service.enable(enabled);
    fixture.setQuota({ checkedAt: 1e17, windows: [{ type: 'five_hour', remainingPercent: 0, resetsAt: 1e17 }] });
    const result = await service.handleScheduledWakeup(sessionId);
    assert.equal(result?.status, 'waiting_reset');
    assert.equal(result.lastQuota?.fiveHour?.resetsAt, null);
    assert.equal(fixture.sent.length, 0);
  });
});
