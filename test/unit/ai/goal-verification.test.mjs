import assert from 'node:assert/strict';
import test from 'node:test';
import { runConversation } from '../../../dist/ai/conversation/conversation.js';

async function run(user, choose, tapError) {
  const view = { app: 'example.start', window: 'main', width: 200, height: 400, rotation: 0, controls: [{
    id: 'alerts', role: 'android.widget.Switch', labels: ['通知'], checked: false,
    enabled: true, secret: false, editable: false, focused: false, bounds: { x: 10, y: 10, width: 60, height: 30 },
  }] };
  const actions = [], records = [], events = [];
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
    const [name, args] = choose(obs, view);
    return { role: 'assistant', content: null, tool_calls: [{ type: 'function', id: obs.observationId,
      function: { name, arguments: JSON.stringify({ observationId: obs.observationId, ...args }) } }] };
  };
  const result = await runConversation(device, 'android:test', 'android', [{ user }], decide,
    new AbortController().signal, async step => records.push(step), (_name, status) => events.push(status), () => true);
  return { result, records, actions, events };
}

const tap = obs => ['tap', { target: obs.controls[0].ref }];
const finish = evidence => ['finish', { evidence, message: '已完成。' }];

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
  assert.equal(result.status, 'needs_review');
  assert.equal(result.reason, 'SWITCH_STATE_UNVERIFIED');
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
    assert.equal(obs.controls[0].checked, true);
    view.controls[0].checked = false;
    return finish('foreground');
  });
  assert.equal(result.reason, 'SWITCH_STATE_UNVERIFIED');
  assert.deepEqual(actions, ['tap']);
});

test('a missed tap remains unresolved even if the switch later changes independently', async () => {
  const { result, records } = await run('打开通知开关', (obs, view) => {
    if (obs.observationId === 't1') return tap(obs);
    view.controls[0].checked = true;
    return finish(obs.controls[0].ref);
  }, 'ELEMENT_DISABLED');
  assert.equal(result.reason, 'ELEMENT_DISABLED');
  assert.deepEqual(records, []);
});

for (const actual of ['example.reader', 'example.other']) {
  test('a launch timeout is rechecked when the foreground changes during finish to ' + actual, async t => {
    let time = 0;
    t.mock.method(performance, 'now', () => (time += 10001));
    const target = 'example.reader';
    const { result, actions, records, events } = await run('打开阅读器', (obs, view) => {
      if (obs.observationId === 't1') return ['launch_app', { app: target }];
      view.app = actual;
      return finish('foreground');
    });
    assert.equal(events[0], 'APP_NOT_FOREGROUND');
    assert.equal(result.modelCalls, 2);
    assert.deepEqual(actions, [target]);
    if (actual === target) {
      assert.equal(result.status, 'succeeded');
      assert.deepEqual(records.map(step => step.action), ['launchApp', 'check']);
      assert.equal(records.at(-1)?.inApp, target);
    } else {
      assert.equal(result.reason, 'APP_NOT_FOREGROUND');
      assert.match(result.answer, /example\.other/);
      assert.deepEqual(records, []);
    }
  });
}
