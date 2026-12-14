import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

// Keep the policy tests independent of application startup and the database.
const hooks = registerHooks({
  resolve(id, context, next) {
    if (id !== '@/shared/utils.js') return next(id, context);
    const source = 'export class AppError extends Error { constructor(msg, fields) { super(msg); Object.assign(this, fields); } }';
    return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
  },
});
const { buildQuestionAnswersInput: answer, findLiveQuestion } = await import('../orchestrator-policy.ts');
hooks.deregister();

const invalid = { code: 'INVALID_QUESTION_ANSWERS', statusCode: 400 };
const pending = { sessionId: 'child', requestId: 'request', toolName: 'AskUserQuestion' };
const resolve = entries => findLiveQuestion(entries, pending.sessionId, pending.requestId);

for (const size of [3999, 4000, 4001, 12000]) {
  test('preserves the full original question at serialized length ' + size, () => {
    const input = { questions: [{ question: 'Choose', options: [{ label: 'A' }] }], metadata: { note: '' } };
    input.metadata.note = 'x'.repeat(size - JSON.stringify(input).length);
    assert.equal(JSON.stringify(input).length, size);
    const live = resolve([{ ...pending, input }]);
    assert.equal(live.input, input);
    assert.deepEqual(answer(live.input, undefined, ' A '), { ...input, answers: { Choose: 'A' } });
    assert.ok(!Object.hasOwn(input, 'answers'));
  });
}

test('expired, unrelated, ambiguous and non-question requests cannot supply input', () => {
  assert.equal(resolve([]), null);
  assert.equal(resolve([{ ...pending, requestId: 'other' }]), null);
  for (const entries of [[pending, pending], [{ ...pending, sessionId: 'other' }], [{ ...pending, toolName: 'Other' }]])
    assert.throws(() => resolve(entries), invalid);
});

test('multiple questions require a complete, exact, unambiguous answer map', () => {
  const input = { questions: [{ question: 'One' }, { question: 'Two' }] };
  for (const map of [undefined, {}, { One: 'a' }, { One: 'a', Two: ' ' }, { One: 'a', Two: 2 },
    { One: 'a', Three: 'b' }, { One: 'a', Two: 'b', Three: 'c' }])
    assert.throws(() => answer(input, map), invalid);
  assert.throws(() => answer(input, undefined, 'same'), invalid);
  const answers = { Two: 'b', One: 'a' };
  assert.deepEqual(answer(input, answers), { ...input, answers });
});

test('malformed, duplicated or clipped questions and conflicting modes are rejected', () => {
  for (const questions of [[], [{}], [null], [{ question: 'Q' }, { question: ' Q ' }]])
    assert.throws(() => answer({ questions }, { Q: 'a' }), invalid);
  assert.throws(() => answer('preview', undefined, 'a'), invalid);
  assert.throws(() => answer({ questions: [{ question: 'Q' }] }, { Q: 'a' }, 'a'), invalid);
});
