import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createEntitlementCheck } from '../entitlement-check.service.js';

function withRoot(run: (root: string) => void) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'entitlement-'));
  const previous = process.env.AGENT_CONNECTIONS_ROOT;
  process.env.AGENT_CONNECTIONS_ROOT = root;
  try { run(root); } finally {
    if (previous === undefined) delete process.env.AGENT_CONNECTIONS_ROOT; else process.env.AGENT_CONNECTIONS_ROOT = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('the entitlement check is claimed once per local day and survives a restart', () => withRoot(root => {
  let now = new Date(2026, 11, 11, 3, 58).getTime();
  const first = createEntitlementCheck(() => now);
  assert.equal(first.claimDaily(), true);
  assert.equal(first.claimDaily(), false);
  now += 60 * 60 * 1000;
  // A restarted server reads the persisted marker instead of re-checking the same day.
  assert.equal(createEntitlementCheck(() => now).claimDaily(), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'entitlement-check.json'), 'utf8')).trigger, 'daily');
  now = new Date(2026, 11, 12, 0, 1).getTime();
  assert.equal(first.claimDaily(), true);
}));

test('manual refreshes record the check time without consuming the next day', () => withRoot(() => {
  let now = new Date(2026, 11, 11, 9, 0).getTime();
  const check = createEntitlementCheck(() => now);
  check.claimDaily();
  now += 1000;
  assert.deepEqual({ ...check.recordManual() }, { day: '2026-12-11', checkedAt: now, trigger: 'manual' });
  now = new Date(2026, 11, 12, 8, 0).getTime();
  assert.equal(check.claimDaily(), true);
}));
