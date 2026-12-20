import assert from 'node:assert/strict';
import test from 'node:test';
import { antigravityQuotaSnapshot } from '../antigravity-quota.service.js';

test('keeps model identity and only includes Argon when the account returns it', () => {
  const standard = ['Gemini Models', 'Claude and GPT models'].flatMap(model =>
    ['weekly', 'five_hour'].map(type => ({ model, type, percentage: 100 })));
  const free = antigravityQuotaSnapshot({ timestamp: 1, quotas: standard });
  assert.equal(free.windows.length, 4);
  assert.equal(new Set(free.windows.map(item => item.model)).size, 2);
  assert.ok(!free.windows.some(item => /Argon/.test(item.model)));
  const paid = antigravityQuotaSnapshot({ timestamp: 1, quotas: [...standard, {
    model: 'Gemini 4 Argon', type: 'weekly', type_name: 'Gemini 4 Argon Weekly Limit', percentage: 0,
  }] });
  assert.equal(paid.windows.length, 5);
  assert.equal(paid.windows[4].bucket, 'Gemini 4 Argon Weekly Limit');
  assert.equal(paid.windows[4].remainingPercent, 0);
});

test('preserves managed Workspace/Enterprise usage groups instead of reporting unavailable', () => {
  const managed = antigravityQuotaSnapshot({
    timestamp: 100,
    subscription_tier: 'Gemini Teams Premium',
    quota_mode: 'managed',
    dashboard_url: 'https://gemini.admin.google.com',
    quotas: [],
    usage_groups: [
      {
        model: 'Gemini Models',
        description: 'Your Gemini usage draws from your quota, with optional pay-as-you-go overages managed by your administrator.',
        summary: '使用企业/团队配额，按量超额由管理员统一管理',
        included: true,
        payg: true,
      },
      {
        model: 'Third-Party Models',
        description: 'Not included in base quota. Usage is billed pay-as-you-go.',
        summary: '不含在基础配额内，按量计费（需管理员开通）',
        included: false,
        payg: true,
      },
    ],
  });
  assert.equal(managed.status, 'managed');
  assert.equal(managed.planType, 'Gemini Teams Premium');
  assert.equal(managed.dashboardUrl, 'https://gemini.admin.google.com');
  assert.equal(managed.windows.length, 2);
  assert.equal(managed.windows[0].type, 'managed');
  assert.equal(managed.windows[0].remainingPercent, null);
  assert.match(managed.windows[0].note || '', /企业\/团队配额/);
  assert.equal(managed.windows[1].bucket, '未包含在基础配额');
});
