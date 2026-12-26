import assert from 'node:assert/strict';
import test from 'node:test';
import { chatBudget, chatConstraints } from '../../../dist/service/runs/chat-options.js';

test('a continuation cannot widen the effective mode or reauthorize forbidden effects', () => {
  const prior = { mode: 'observe', forbiddenEffects: ['send'] };
  assert.deepEqual(chatConstraints({ mode: 'operate', forbiddenEffects: ['pay'] }, prior),
    { mode: 'observe', forbiddenEffects: ['send', 'pay'] });
  assert.equal(chatConstraints({ mode: 'read' }, { mode: 'operate' }).mode, 'read');
  assert.throws(() => chatConstraints({ mode: 'invalid' }), { code: 'INVALID_ACTION_CONSTRAINTS' });
});

test('graph retries and transport retries share one ceiling even when switching models', async () => {
  let actual = 0;
  const budget = chatBudget(100);
  const invoke = budget.wrap(async (_m, _t, _d, count) => {
    for (let attempt = 0; attempt < 3; attempt++) { count(); actual++; }
    throw Error('MODEL_HTTP_429');
  });
  const call = () => invoke([], [{ function: { name: 'tap' } }], Date.now() + 5000, () => {});
  await assert.rejects(call(), /MODEL_HTTP_429/);
  await assert.rejects(call(), /MODEL_HTTP_429/);
  const another = budget.wrap(async () => assert.fail('provider must not be called'));
  await assert.rejects(another([], [], Date.now() + 5000, () => {}), /MODEL_RETRY_BUDGET/);
  assert.equal(actual, 6);
  assert.deepEqual(budget.usage, { intent: 0, planning: 6, perception: 0, review: 0, retries: 4 });
});

test('an exhausted budget stops a transport retry without charging an unmade request', async () => {
  const budget = chatBudget(1);
  const invoke = budget.wrap(async (_m, _t, _d, count) => { count(); count(); });
  await assert.rejects(invoke([], [], Date.now() + 5000, () => {}), /MODEL_CALL_BUDGET/);
  assert.equal(budget.used, 1);
  assert.equal(budget.usage.retries, 0);
});
