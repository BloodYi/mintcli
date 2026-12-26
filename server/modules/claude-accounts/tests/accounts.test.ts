import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claudeAccounts, formatClaudeSubscriptionTier, normalizeClaudeResetStatus, parseClaudeOfficialUsage, parseClaudeUsageOutput } from '../accounts.service.js';

test('Claude profiles isolate authorization, share native history and bind identity for an entire turn', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-accounts-'));
  // Account B has no quota snapshot. Keep its refresh offline so the native
  // CLI cannot keep writing into this fixture while teardown removes it.
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('{}', { status: 429 });
  const original = { CLAUDE_CLI_PATH: process.env.CLAUDE_CLI_PATH, MINTCLI_EGRESS_ROOT: process.env.MINTCLI_EGRESS_ROOT, HOME: process.env.HOME, CLAUDE_ACCOUNTS_ROOT: process.env.CLAUDE_ACCOUNTS_ROOT, ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY };
  process.env.CLAUDE_CLI_PATH = '/bin/false';
  process.env.MINTCLI_EGRESS_ROOT = path.join(temp, 'egress');
  process.env.HOME = temp; process.env.CLAUDE_ACCOUNTS_ROOT = path.join(temp, 'store'); process.env.ANTHROPIC_API_KEY = 'must-not-override-native-account';
  try {
    const a = claudeAccounts.save({ name: 'A', credentials: JSON.stringify({ claudeAiOauth: { accessToken: 'fixture-private-a' } }) });
    const b = claudeAccounts.save({ name: 'B', credentials: JSON.stringify({ claudeAiOauth: { accessToken: 'fixture-private-b' } }) });
    claudeAccounts.select(a.id); const turn = claudeAccounts.begin();
    claudeAccounts.select(b.id);
    assert.equal(turn.account.id, a.id);
    assert.notEqual(turn.env.CLAUDE_CONFIG_DIR, claudeAccounts.env(b.id).CLAUDE_CONFIG_DIR);
    assert.equal(turn.env.ANTHROPIC_API_KEY, undefined);
    assert.equal(fs.realpathSync(path.join(turn.env.CLAUDE_CONFIG_DIR, 'projects')), path.join(temp, '.claude', 'projects'));
    assert.throws(() => claudeAccounts.save({ id: a.id, name: 'A', credentials: '{"claudeAiOauth":{"accessToken":"replacement"}}' }));
    assert.throws(() => claudeAccounts.remove(a.id));
    turn.end();
    claudeAccounts.recordQuota(a.id, { type: 'rate_limit_event', rate_limit_info: { utilization: 0.25, rateLimitType: 'five_hour', resetsAt: 1800000000 } });
    assert.equal((await claudeAccounts.quota(a.id)).windows[0].remainingPercent, 75);
    assert.deepEqual((await claudeAccounts.quota(b.id)).windows, []);
    assert.ok(!JSON.stringify(claudeAccounts.list()).includes('fixture-private'));
    assert.equal(fs.statSync(path.join(turn.env.CLAUDE_CONFIG_DIR, '.credentials.json')).mode & 0o777, 0o600);
    assert.throws(() => claudeAccounts.resolve('../escape'));
    assert.throws(() => claudeAccounts.save({ name: 'bad', credentials: '{}' }));
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(original)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('Claude accounts extract official subscription tiers including Max 5x/20x and Team Standard/Premium', () => {
  assert.equal(formatClaudeSubscriptionTier('max', 'default_claude_max_5x'), 'Max 5x');
  assert.equal(formatClaudeSubscriptionTier('max', 'default_claude_max_20x'), 'Max 20x');
  assert.equal(formatClaudeSubscriptionTier('max'), 'Max');
  assert.equal(formatClaudeSubscriptionTier('pro', 'default_claude_ai'), 'Pro');
  assert.equal(formatClaudeSubscriptionTier('team', 'default_claude_max_5x'), 'Team Premium');
  assert.equal(formatClaudeSubscriptionTier('team', undefined, 'team_tier_1'), 'Team Premium');
  assert.equal(formatClaudeSubscriptionTier('team', undefined, 'team_standard'), 'Team Standard');
  assert.equal(formatClaudeSubscriptionTier('team', 'default_claude_max_20x'), 'Team 20x');
  assert.equal(formatClaudeSubscriptionTier('team'), 'Team');
  assert.equal(formatClaudeSubscriptionTier('enterprise', undefined, 'enterprise_tier_1'), 'Enterprise Premium');
  assert.equal(formatClaudeSubscriptionTier('enterprise', undefined, 'enterprise_standard'), 'Enterprise Standard');
  assert.equal(formatClaudeSubscriptionTier('enterprise'), 'Enterprise');
  assert.equal(formatClaudeSubscriptionTier('free'), 'Free');

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-tiers-'));
  const original = { HOME: process.env.HOME, CLAUDE_ACCOUNTS_ROOT: process.env.CLAUDE_ACCOUNTS_ROOT, CLAUDE_DISABLE_PROFILE_FETCH: process.env.CLAUDE_DISABLE_PROFILE_FETCH };
  process.env.HOME = temp; process.env.CLAUDE_ACCOUNTS_ROOT = path.join(temp, 'store'); process.env.CLAUDE_DISABLE_PROFILE_FETCH = '1';
  try {
    const max5 = claudeAccounts.save({ name: 'M5', credentials: JSON.stringify({ claudeAiOauth: { accessToken: 'tok-5', subscriptionType: 'max', rateLimitTier: 'default_claude_max_5x' } }) });
    const max20 = claudeAccounts.save({ name: 'M20', credentials: JSON.stringify({ claudeAiOauth: { accessToken: 'tok-20', subscriptionType: 'max', rateLimitTier: 'default_claude_max_20x' } }) });
    const teamStd = claudeAccounts.save({ name: 'TS', credentials: JSON.stringify({ claudeAiOauth: { accessToken: 'tok-ts', subscriptionType: 'team' } }) });
    fs.writeFileSync(path.join(claudeAccounts.env(teamStd.id).CLAUDE_CONFIG_DIR, '.claude.json'), JSON.stringify({ oauthAccount: { seatTier: 'team_standard' } }));
    const teamPrem = claudeAccounts.save({ name: 'TP', credentials: JSON.stringify({ claudeAiOauth: { accessToken: 'tok-tp', subscriptionType: 'team' } }) });
    fs.writeFileSync(path.join(claudeAccounts.env(teamPrem.id).CLAUDE_CONFIG_DIR, '.claude.json'), JSON.stringify({ oauthAccount: { seatTier: 'team_tier_1' } }));
    const listed = claudeAccounts.list().accounts;
    assert.equal(listed.find(item => item.id === max5.id)?.subscriptionTier, 'Max 5x');
    assert.equal(listed.find(item => item.id === max20.id)?.subscriptionTier, 'Max 20x');
    assert.equal(listed.find(item => item.id === teamStd.id)?.subscriptionTier, 'Team Standard');
    assert.equal(listed.find(item => item.id === teamPrem.id)?.subscriptionTier, 'Team Premium');
  } finally {
    for (const [key, value] of Object.entries(original)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('parseClaudeUsageOutput handles both spaced and ANSI-stripped spaceless TUI output', () => {
  const spaceless = [
    'Currentsession',
    '▌                                                 1%used',
    'Resets4:10pm(Europe/Berlin)',
    '',
    'Currentweek(allmodels)',
    '█                                                 2%used',
    'ResetsDec5,7am(Europe/Berlin)',
  ].join('\n');
  assert.deepEqual(parseClaudeUsageOutput(spaceless), [
    { bucket: '5 小时', remainingPercent: 99, resetsAt: null },
    { bucket: '7 天 (all models)', remainingPercent: 98, resetsAt: null },
  ]);

  const spaced = [
    'Current session',
    '12.5% used',
    'Current week (Sonnet only)',
    '40% used',
  ].join('\n');
  assert.deepEqual(parseClaudeUsageOutput(spaced), [
    { bucket: '5 小时', remainingPercent: 87.5, resetsAt: null },
    { bucket: '7 天 (Sonnet only)', remainingPercent: 60, resetsAt: null },
  ]);
});

test('Claude reset status keeps only well-formed official grants and the official next grant', () => {
  const status = normalizeClaudeResetStatus({
    eligible: true, at_limit: false, next_grant_id: 'free_reset_nov', cooldown_until: null,
    grants: [
      { id: 'free_reset_nov', label: 'Free limit reset', resets_total: 2, resets_left: 2, ends_at: '2030-12-16T04:59:00+00:00', clears: ['five_hour', 'seven_day', 7], usable_now: true, use_requires_limit: false },
      { id: 'paused_one', resets_left: 4, paused: true },
      { id: 'BAD ID', resets_left: 1 },
      { id: 'no_count' },
    ],
  });
  assert.deepEqual(status.grants.map(grant => grant.id), ['free_reset_nov', 'paused_one']);
  assert.equal(status.nextGrantId, 'free_reset_nov');
  assert.equal(status.availableCount, 2);
  assert.deepEqual(status.grants[0].clears, ['five_hour', 'seven_day']);
  assert.equal(normalizeClaudeResetStatus({ eligible: true, next_grant_id: 'missing', grants: [] }).nextGrantId, null);
  assert.equal(normalizeClaudeResetStatus(undefined).eligible, false);
});

test('Claude reset claims the selected grant for the account organization with an idempotent request id', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-reset-'));
  const original = { HOME: process.env.HOME, CLAUDE_ACCOUNTS_ROOT: process.env.CLAUDE_ACCOUNTS_ROOT, CLAUDE_CLI_PATH: process.env.CLAUDE_CLI_PATH, MINTCLI_EGRESS_ROOT: process.env.MINTCLI_EGRESS_ROOT, fetch: globalThis.fetch };
  process.env.HOME = temp; process.env.CLAUDE_ACCOUNTS_ROOT = path.join(temp, 'store'); process.env.CLAUDE_CLI_PATH = '/bin/false'; process.env.MINTCLI_EGRESS_ROOT = path.join(temp, 'egress');
  const calls: { url: string; init: RequestInit }[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    if (String(url).endsWith('/api/oauth/profile')) return new Response(null, { status: 503 });
    calls.push({ url: String(url), init });
    return Response.json(String(url).includes('reset_rate_limits') ? { result: 'reset', resets_left: 1, cleared: ['five_hour'] } : { cedar_ember: { eligible: true, grants: [], next_grant_id: null } });
  }) as typeof fetch;
  try {
    const account = claudeAccounts.save({ name: 'R', credentials: JSON.stringify({ claudeAiOauth: { accessToken: 'fixture-private-r' } }) });
    const profile = claudeAccounts.env(account.id).CLAUDE_CONFIG_DIR;
    await assert.rejects(claudeAccounts.useReset(account.id, 'free_reset_nov', 'req-1'), /组织信息/);
    fs.writeFileSync(path.join(profile, '.claude.json'), JSON.stringify({ oauthAccount: { organizationUuid: '11111111-2222-3333-4444-555555555555' } }));
    await assert.rejects(claudeAccounts.useReset(account.id, '../x', 'req-1'), /请求无效/);
    await assert.rejects(claudeAccounts.useReset(account.id, 'free_reset_nov', 'bad id!'), /请求无效/);
    assert.equal(calls.length, 0);
    const result = await claudeAccounts.useReset(account.id, 'free_reset_nov', 'req-1');
    assert.deepEqual({ result: result.result, resetsLeft: result.resetsLeft, cleared: result.cleared }, { result: 'reset', resetsLeft: 1, cleared: ['five_hour'] });
    assert.equal(calls[0].url, 'https://api.anthropic.com/api/organizations/11111111-2222-3333-4444-555555555555/reset_rate_limits');
    assert.deepEqual(JSON.parse(String(calls[0].init.body)), { program: 'cedar_ember', grant_id: 'free_reset_nov', request_id: 'req-1' });
    const headers = calls[0].init.headers as Record<string, string>;
    assert.equal(headers.Authorization, 'Bearer fixture-private-r');
    assert.match(headers['User-Agent'], /^claude-cli\//);
    const status = await claudeAccounts.resetStatus(account.id);
    assert.equal(status.accountId, account.id);
    assert.ok(calls[1].url.endsWith('/api/oauth/usage?cedar_ember=1&skip_spend=1'));
    assert.equal(calls[1].init.method, undefined);
  } finally {
    globalThis.fetch = original.fetch;
    for (const [key, value] of Object.entries(original)) if (key !== 'fetch') { if (value === undefined) delete process.env[key]; else process.env[key] = value as string; }
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('official Claude usage keeps real reset times and model-scoped weekly limits', () => {
  const windows = parseClaudeOfficialUsage({
    five_hour: { utilization: 8, resets_at: '2030-12-01T20:10:00.299967+00:00' },
    seven_day: { utilization: 4.4, resets_at: '2030-12-05T06:00:00+00:00' },
    seven_day_opus: null,
    limits: [{ group: 'weekly', percent: 30, resets_at: '2030-12-05T06:00:00+00:00', scope: { model: { display_name: 'Fable' } } }, { group: 'session', percent: 8, scope: null }],
  });
  assert.deepEqual(windows, [
    { bucket: '5 小时', remainingPercent: 92, resetsAt: Math.round(Date.parse('2030-12-01T20:10:00.299Z') / 1000) },
    { bucket: '7 天 (all models)', remainingPercent: 95.6, resetsAt: Date.parse('2030-12-05T06:00:00Z') / 1000 },
    { bucket: '7 天 (Fable only)', remainingPercent: 70, resetsAt: Date.parse('2030-12-05T06:00:00Z') / 1000 },
  ]);
  assert.deepEqual(parseClaudeOfficialUsage({ five_hour: { utilization: 'x' } }), []);
  assert.deepEqual(parseClaudeOfficialUsage(null), []);
});

test('Claude quota reads the official usage endpoint, caches it briefly and keeps the last value when refresh fails', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-quota-'));
  const original = { HOME: process.env.HOME, CLAUDE_ACCOUNTS_ROOT: process.env.CLAUDE_ACCOUNTS_ROOT, CLAUDE_CLI_PATH: process.env.CLAUDE_CLI_PATH, MINTCLI_EGRESS_ROOT: process.env.MINTCLI_EGRESS_ROOT, fetch: globalThis.fetch };
  process.env.HOME = temp; process.env.CLAUDE_ACCOUNTS_ROOT = path.join(temp, 'store'); process.env.CLAUDE_CLI_PATH = '/bin/false'; process.env.MINTCLI_EGRESS_ROOT = path.join(temp, 'egress');
  let usageCalls = 0, status = 200;
  globalThis.fetch = (async (url: string) => {
    if (!String(url).includes('/api/oauth/usage')) return new Response(null, { status: 503 });
    usageCalls += 1;
    return status === 200 ? Response.json({ five_hour: { utilization: 20, resets_at: '2030-01-01T05:00:00Z' }, seven_day: { utilization: 50, resets_at: '2030-01-05T00:00:00Z' } }) : new Response('{}', { status });
  }) as typeof fetch;
  try {
    const account = claudeAccounts.save({ name: 'Q', credentials: JSON.stringify({ claudeAiOauth: { accessToken: 'fixture-private-q' } }) });
    // A fresh server needs no manual refresh to show the quota.
    const first = await claudeAccounts.quota(account.id);
    assert.equal(first.source, 'Claude 官方用量');
    assert.deepEqual(first.windows.map((window: { bucket: string; remainingPercent: number; resetsAt: number }) => [window.bucket, window.remainingPercent, window.resetsAt]), [['5 小时', 80, Date.parse('2030-01-01T05:00:00Z') / 1000], ['7 天 (all models)', 50, Date.parse('2030-01-05T00:00:00Z') / 1000]]);
    await claudeAccounts.quota(account.id);
    assert.equal(usageCalls, 1);
    // Runtime events update the same rows instead of adding raw provider keys.
    claudeAccounts.recordQuota(account.id, { type: 'rate_limit_event', rate_limit_info: { rateLimitType: 'five_hour', utilization: 0.3, resetsAt: 1893474000, unifiedWindows: { five_hour: { utilization: 0.3, resetsAt: 1893474000 }, seven_day: { utilization: 0.6, resetsAt: 1893801600 } } } });
    const merged = await claudeAccounts.quota(account.id);
    assert.deepEqual(merged.windows.map((window: { bucket: string; remainingPercent: number }) => [window.bucket, window.remainingPercent]).sort(), [['5 小时', 70], ['7 天 (all models)', 40]]);
    // Expired authorization falls back to the native CLI, then keeps the last known values with a reason.
    status = 401;
    const stale = await claudeAccounts.quota(account.id, true);
    assert.equal(stale.windows.length, 2);
    assert.ok(stale.reason);
    assert.equal(usageCalls, 3);
    // HTTP 429 rate limits fail fast without spawning interactive CLI `/usage` or hammering official API twice.
    status = 429;
    const rateLimited = await claudeAccounts.quota(account.id, true);
    assert.equal(rateLimited.windows.length, 2);
    assert.match(String(rateLimited.reason), /限流/);
    assert.equal(usageCalls, 4);
  } finally {
    globalThis.fetch = original.fetch;
    for (const [key, value] of Object.entries(original)) if (key !== 'fetch') { if (value === undefined) delete process.env[key]; else process.env[key] = value as string; }
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
