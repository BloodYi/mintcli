import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { claudeAccounts, parseClaudeOfficialUsage, parseClaudeUsageOutput } from '../accounts.service.js';

test('Claude only reports a full window for real zero usage', () => {
  for (const [used, expected] of [[0, 100], [0.01, 99.99], [-1, undefined]] as const) {
    assert.equal(parseClaudeOfficialUsage({ five_hour: { utilization: used } })[0]?.remainingPercent, expected);
    assert.equal(parseClaudeUsageOutput(`Current session\n${used}% used\n`)[0]?.remainingPercent, expected);
  }
});

test('Claude starts one short isolated turn with the requested subscription and no API fallback', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-window-test-'));
  const cli = path.join(root, 'fake-claude');
  const log = path.join(root, 'sent');
  const env = {
    HOME: root, CLAUDE_ACCOUNTS_ROOT: path.join(root, 'store'), MINTCLI_EGRESS_ROOT: path.join(root, 'egress'),
    ANTHROPIC_API_KEY: 'paid', ANTHROPIC_BASE_URL: 'https://example.invalid/', CLAUDE_CLI_PATH: cli,
    CLAUDE_CODE_OAUTH_TOKEN: 'wrong-account',
  };
  const previous = { ...process.env };
  Object.assign(process.env, env);
  t.after(() => {
    for (const key of Object.keys(env)) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.writeFileSync(cli, `#!/usr/bin/env node
const fs = require('node:fs'), env = process.env;
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({
  cwd: process.cwd(), config: env.CLAUDE_CONFIG_DIR, home: env.HOME, args: process.argv.slice(2),
  auth: env.CLAUDE_CODE_OAUTH_TOKEN === 'fixture-selected',
  api: Boolean(env.ANTHROPIC_API_KEY || env.ANTHROPIC_BASE_URL), cap: env.CLAUDE_CODE_MAX_OUTPUT_TOKENS,
}) + '\\n');
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '1' }));`, { mode: 0o700 });
  const save = (name: string) => claudeAccounts.save({
    name, credentials: { claudeAiOauth: { accessToken: 'fixture-' + name, subscriptionType: 'pro', rateLimitTier: 'pro' } },
  });
  const selected = save('selected');
  const active = save('active');
  claudeAccounts.select(active.id);
  const controller = new AbortController();
  await claudeAccounts.startQuotaWindow(selected.id, controller.signal);
  await assert.rejects(claudeAccounts.startQuotaWindow('', controller.signal));
  await assert.rejects(claudeAccounts.startQuotaWindow('missing', controller.signal));
  await assert.rejects(claudeAccounts.startQuotaWindow(selected.id, AbortSignal.abort()));
  const entry = JSON.parse(fs.readFileSync(log, 'utf8'));
  assert.equal(claudeAccounts.list().activeId, active.id);
  assert.equal(entry.auth, true);
  assert.equal(entry.api, false);
  assert.equal(entry.home, entry.config);
  assert.equal(entry.cwd, fs.realpathSync(os.tmpdir()) + path.sep + path.basename(entry.home));
  assert.equal(fs.existsSync(entry.home), false);
  assert.equal(entry.cap, '1');
  for (const [key, value] of [['-p', '1'], ['--max-turns', '1'], ['--max-budget-usd', '0.0000001'], ['--model', 'haiku'], ['--tools', ''], ['--setting-sources', '']]) {
    assert.equal(entry.args[entry.args.indexOf(key) + 1], value);
  }
  assert.ok(entry.args.includes('--strict-mcp-config') && entry.args.includes('--no-session-persistence'));
  assert.ok(!JSON.stringify(entry.args).includes('fixture-selected'));
  const capped = { type: 'result', subtype: 'error_max_budget_usd', num_turns: 1, stop_reason: 'max_tokens' };
  const writeResult = (result: object) => fs.writeFileSync(cli, '#!/usr/bin/env node\nconsole.log(JSON.stringify(' + JSON.stringify(result) + ')); process.exitCode = 1;');
  writeResult(capped);
  await assert.rejects(claudeAccounts.startQuotaWindow(selected.id, controller.signal));
  writeResult({ ...capped, modelUsage: { haiku: { outputTokens: 1 } } });
  await claudeAccounts.startQuotaWindow(selected.id, controller.signal);
  fs.writeFileSync(cli, '#!/usr/bin/env node\nconsole.error(process.env.CLAUDE_CODE_OAUTH_TOKEN); process.exit(1);');
  await assert.rejects(claudeAccounts.startQuotaWindow(selected.id, controller.signal), { message: 'Claude 额度窗口启动失败' });
});
