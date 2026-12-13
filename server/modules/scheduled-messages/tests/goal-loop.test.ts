import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import { chatRunRegistry } from '@/modules/websocket/index.js';
import { goalLoopService, parseGoalSlashCommand } from '../services/goal-loop.service.js';

const sessionId = 'goal-test';

afterEach(() => {
  chatRunRegistry.clearAll();
  goalLoopService._resetForTests();
});

function finishTurn(exitCode: number, aborted = false) {
  goalLoopService.setGoal({ sessionId, criteria: 'pass' });
  const run = chatRunRegistry.startRun({
    appSessionId: sessionId, provider: 'claude', connection: null, userId: 1, providerSessionId: null,
  });
  assert.ok(run);
  for (const delta of ['[GOAL_', 'MET]']) {
    run.events.push({
      id: delta, sessionId, provider: 'claude', kind: 'stream_delta', delta, timestamp: new Date().toISOString(),
    });
  }
  chatRunRegistry.completeRun(sessionId, { exitCode, aborted });
  return goalLoopService.onTurnCompleted(sessionId);
}

test('recognizes completion across streaming chunks', async () => {
  assert.equal((await finishTurn(0)).action, 'completed');
});

test('ignores an aborted turn even with a completion marker', async () => {
  assert.equal((await finishTurn(0, true)).action, 'none');
});

test('ignores unsuccessful provider exits', async () => {
  assert.equal((await finishTurn(1)).action, 'none');
});

test('multiline criteria preserve the iteration limit', () => {
  assert.deepEqual(parseGoalSlashCommand('/goal --max 3 one\ntwo'), {
    action: 'set', criteria: 'one\ntwo', maxIterations: 3,
  });
});
