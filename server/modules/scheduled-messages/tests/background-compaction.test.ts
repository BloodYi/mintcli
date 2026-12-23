import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import { backgroundCompactionService } from '../services/background-compaction.service.js';

const FULL = { used: 150_000, total: 200_000 };
const SMALL = { used: 20_000, total: 200_000 };

afterEach(() => backgroundCompactionService.resetForTests());

/** Plays one turn that reports the given context sizes, and waits for what it sets off. */
async function turn(command: string, ...budgets: Array<Record<string, unknown>>) {
  backgroundCompactionService.observeTurnStart('s', command);
  for (const budget of budgets) {
    backgroundCompactionService.observeTokenBudget('s', 'claude', budget);
  }
  const during = backgroundCompactionService.getSessionState('s');
  backgroundCompactionService.observeTurnEnd('s');
  for (let i = 0; i < 100 && backgroundCompactionService.getSessionState('s')?.status === 'preparing'; i++) {
    await new Promise((resolve) => { setTimeout(resolve, 10); });
  }
  return { during, after: backgroundCompactionService.getSessionState('s') };
}

test('a turn that fills the context gets one summary, written when it ends', async () => {
  const { during, after } = await turn('build it', SMALL, FULL, FULL);
  assert.equal(during, null, 'nothing is prepared while the turn still changes the conversation');
  assert.equal(after?.status, 'ready');
  assert.equal(after?.tokenPercent, 75);
});

test('a small context gets none', async () => {
  assert.equal((await turn('hi', SMALL)).after, null);
  assert.equal((await turn('hi')).after, null);
});

test('compacting the context removes its summary, whoever compacted it', async () => {
  await turn('build it', FULL);
  // The compaction itself still reads, and reports, the full context.
  assert.equal((await turn('/compact keep the plan', FULL)).after, null);

  await turn('go on', FULL);
  assert.equal((await turn('and on', FULL, SMALL)).after, null, 'the CLI compacted on its own during the turn');
});

test('a summary that cannot be applied stays ready', async () => {
  await turn('build it', FULL);
  await assert.rejects(backgroundCompactionService.applyForSession('s', 1));
  assert.equal(backgroundCompactionService.getSessionState('s')?.status, 'ready');
});
