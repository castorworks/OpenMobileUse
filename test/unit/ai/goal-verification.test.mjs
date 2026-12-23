import assert from 'node:assert/strict';
import { chatArguments } from '../../helpers/chat-call.mjs';
import test from 'node:test';
import timers from 'node:timers/promises';
import { runConversation } from '../../../dist/ai/conversation/conversation.js';
import { ActionReceipts } from '../../../dist/ai/conversation/action-receipts.js';

test.beforeEach(t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  t.mock.method(timers, 'setTimeout', async ms => { now += ms; });
});

async function run(user, choose, tapError) {
  const view = { app: 'example.start', window: 'main', width: 200, height: 400, rotation: 0, controls: [{
    id: 'alerts', role: 'android.widget.Switch', labels: ['通知'], checked: false,
    enabled: true, secret: false, editable: false, focused: false, bounds: { x: 10, y: 10, width: 60, height: 30 },
  }] };
  const actions = [], records = [], events = [], observations = [];
  const device = {
    snapshot: async () => structuredClone(view),
    async perform(step) {
      actions.push(step.kind);
      if (tapError) throw Error(tapError);
    },
    async launch(step, guard) {
      guard(step.app);
      actions.push(step.app);
      return step.app;
    },
    foregroundApp: async () => view.app,
  };
  const decide = async (messages, _tools, _deadline, count) => {
    count();
    const obs = JSON.parse(messages.at(-1).content);
    observations.push(obs);
    const [name, args] = choose(obs, view);
    return { role: 'assistant', content: null, tool_calls: [{ type: 'function', id: obs.observationId,
      function: { name, arguments: chatArguments(name, obs.observationId, args) } }] };
  };
  const deadline = Date.now() + 3000;
  const result = await runConversation(device, 'android:test', 'android', [{ user }], decide,
    new AbortController().signal, async step => records.push(step), (_name, status) => events.push(status), () => true,
    undefined, false, undefined, undefined, undefined, undefined, deadline);
  if (result.reason === 'TIME_BUDGET') assert.equal(Date.now(), deadline);
  return { result, records, actions, events, observations };
}

function unconfirmed(result, reason) {
  assert.equal(result.status, 'needs_review');
  assert.equal(result.reason, reason);
  assert.ok(result.modelCalls >= 3 && result.modelCalls <= 5);
}

const tap = obs => ['tap', { target: obs.controls[0].ref }];
const finish = evidence => ['finish', { evidence, message: '已完成。' }];

test('only a tapped switch in the same app and window produces a single recording check', () => {
  const verifier = new ActionReceipts();
  const off = { id: 'alerts', role: 'Switch', checked: false };
  const on = { ...off, checked: true };
  const selector = { id: off.id, role: off.role };
  const view = { app: 'example.start', window: 'main', controls: [on] };
  assert.deepEqual(verifier.confirmSwitches(view), []);
  verifier.tapped({ ...view, controls: [off] }, off, selector);
  for (const stale of [
    { ...view, app: 'other.app' }, { ...view, window: 'other' },
    { ...view, controls: [off] }, { ...view, controls: [on, { ...on }] },
  ]) {
    assert.deepEqual(verifier.confirmSwitches(stale), []);
    assert.equal(verifier.pendingSwitch, true);
  }
  assert.deepEqual(verifier.confirmSwitches(view), [{ node: on, selector }]);
  assert.equal(verifier.pendingSwitch, false);
  assert.deepEqual(verifier.confirmSwitches(view), []);
});

test('a switch changing during finish records the new state after a single tap', async () => {
  const { result, records, actions } = await run('打开通知开关', (obs, view) => {
    if (obs.observationId === 't1') return tap(obs);
    view.controls[0].checked = true;
    return finish(obs.controls[0].ref);
  });
  assert.equal(result.status, 'succeeded');
  assert.equal(result.modelCalls, 2);
  assert.deepEqual(actions, ['tap']);
  assert.deepEqual(records.map(step => [step.action, step.reading?.checked]), [['tap', false], ['check', true]]);
});

test('an unchanged switch blocks a repeat tap and cannot finish on foreground evidence', async () => {
  const { result, actions, events } = await run('打开通知开关', obs =>
    ['t1', 't2'].includes(obs.observationId) ? tap(obs) : finish('foreground'));
  unconfirmed(result, 'SWITCH_STATE_UNVERIFIED');
  assert.deepEqual(actions, ['tap']);
  assert.ok(events.includes('SWITCH_STATE_UNVERIFIED'));
});

test('an optimistic switch change that reverts before finish stays unconfirmed', async () => {
  const { result, actions } = await run('打开通知开关', (obs, view) => {
    if (obs.observationId === 't1') return tap(obs);
    if (obs.observationId === 't2') {
      view.controls[0].checked = true;
      return ['wait', {}];
    }
    assert.equal(obs.controls[0].checked, obs.observationId === 't3');
    view.controls[0].checked = false;
    return finish('foreground');
  });
  unconfirmed(result, 'SWITCH_STATE_UNVERIFIED');
  assert.deepEqual(actions, ['tap']);
});

test('a rejected tap is never recorded and the model can report a subsequent independent reading', async () => {
  const { result, records, actions, events } = await run('打开通知开关', (obs, view) => {
    if (obs.observationId === 't1') return tap(obs);
    view.controls[0].checked = true;
    return ['finish', { evidence: obs.controls[0].ref, message: '点击未执行。当前通知开关已经开启。' }];
  }, 'ELEMENT_DISABLED');
  assert.equal(result.status, 'succeeded');
  assert.equal(result.answer, '点击未执行。当前通知开关已经开启。');
  assert.equal(events[0], 'ELEMENT_DISABLED');
  assert.deepEqual(actions, ['tap']);
  assert.deepEqual(records.map(step => [step.action, step.reading?.checked]), [['check', true]]);
});

for (const actual of ['example.reader', 'example.other']) {
  test('a launch timeout is rechecked when the foreground changes during finish to ' + actual, async t => {
    let time = 0;
    t.mock.method(performance, 'now', () => (time += 10001));
    const target = 'example.reader';
    const { result, actions, records, events, observations } = await run('打开阅读器', (obs, view) => {
      if (obs.observationId === 't1') return ['launch_app', { app: target }];
      view.app = actual;
      return finish('foreground');
    });
    assert.equal(events[0], 'APP_NOT_FOREGROUND');
    assert.deepEqual(actions, [target]);
    if (actual === target) {
      assert.equal(result.modelCalls, 2);
      assert.equal(result.status, 'succeeded');
      assert.deepEqual(records.map(step => step.action), ['launchApp', 'check']);
      assert.equal(records.at(-1)?.inApp, target);
    } else {
      unconfirmed(result, 'APP_NOT_FOREGROUND');
      assert.equal(observations.at(-1).app, actual);
      assert.equal(observations.at(-1).unconfirmedApp, target);
      assert.deepEqual(records, []);
    }
  });
}
