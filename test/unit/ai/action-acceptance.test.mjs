import test from 'node:test';
import assert from 'node:assert/strict';
import timers from 'node:timers/promises';
import { runConversation } from '../../../dist/ai/conversation/conversation.js';
import { chatArguments } from '../../helpers/chat-call.mjs';

const text = (id, label, y, extra) => ({
  id, role: 'Text', labels: [label], enabled: true, secret: false, editable: false, focused: false,
  bounds: { x: 15, y, width: 144, height: 24 }, ...extra,
});
const button = (id, label, y = 300) => text(id, label, y, { role: 'Button', clickable: true });
const send = button('send', 'Send');
const title = text('title', 'Kim', 10);
const first = text('r1', 'Meeting at noon', 60);
const second = text('r2', 'Bring notes', 100);
const message = content => ({ effect: 'send', condition: 'New outgoing ' + content, content, scope: 'Kim', minimum: 'L3' });
const goal = message(first.labels[0]);
const two = [goal, message(second.labels[0])];
const tap = (id, resultRef) => ['tap', { target: id, resultRef }];
const finish = evidence => ['finish', { evidence, message: 'The requested items are visible.' }];

// Exercise the real classifier, tool validation, observations and result
// serialization together. The mock drives device changes only after a tap.
async function run(t, { criteria = [goal], request = 'Send Kim "Meeting at noon"', screens, steps, mutate, legacy }) {
  t.mock.method(timers, 'setTimeout', async () => {});
  const view = { app: 'app.example', window: 'page', width: 200, height: 400, rotation: 0, controls: screens[0] };
  const writes = [], decisions = [];
  const device = {
    snapshot: async () => structuredClone(view),
    perform: async (_step, _view, node) => {
      writes.push(node.id);
      view.controls = screens[writes.length] ?? view.controls;
    },
    screenshot: assert.fail, back: assert.fail, foregroundApp: async () => view.app,
  };
  const decide = async (messages, tools, _deadline, count) => {
    count();
    const obs = JSON.parse(messages.at(-1).content);
    let name, args;
    if (tools[0].function.name === 'classify_intent') {
      name = 'classify_intent';
      args = { mode: 'operate', effects: [...new Set(criteria.map(c => c.effect).filter(v => v !== 'state'))],
        criteria: legacy ? undefined : criteria };
    } else {
      decisions.push(obs);
      [name, args] = steps[decisions.length - 1] ?? ['stop_task', { message: 'Unexpected extra decision' }];
      args = { ...args };
      for (const field of ['target', 'resultRef', 'evidence']) {
        if (!args[field] || args[field] === 'foreground') continue;
        args[field] = obs.controls.find(c => c.id === args[field])?.ref ?? args[field];
      }
      mutate?.(name, view);
    }
    return { role: 'assistant', content: null, tool_calls: [{ id: obs.observationId, type: 'function',
      function: { name, arguments: chatArguments(name, obs.observationId, args) } }] };
  };
  const result = await runConversation(device, 'android:test', 'android', [{ user: request }], decide,
    AbortSignal.timeout(10000), async () => {}, () => {}, () => true);
  assert.equal(decisions.length, steps.length, JSON.stringify(result));
  return { result, writes, decisions, checks: result.completion?.criteria };
}

test('two writes of the same kind retain separate proofs without an extra model call', async t => {
  const { result, checks, writes, decisions } = await run(t, {
    criteria: two, request: 'Send Kim "Meeting at noon" then "Bring notes"',
    screens: [[title, send], [title, first, button('next', 'Continue')], [title, first, send], [title, first, second]],
    steps: [tap('send'), tap('next', 'r1'), tap('send'), finish('r2')],
  });
  assert.equal(result.status, 'succeeded', JSON.stringify(result));
  assert.equal(result.modelCalls, 5);
  assert.deepEqual(writes, ['send', 'next', 'send']);
  assert.equal(decisions[2].criteria[0].verified, true);
  assert.deepEqual(checks.map(c => [c.source, c.afterAction, c.level, c.verified]),
    [['native', 1, 'L3', true], ['native', 3, 'L3', true]]);
  assert.match(result.answer, /Delivery and read status are unknown/);
});

test('one verified outcome cannot satisfy a second criterion and remains in the answer', async t => {
  const { result, checks } = await run(t, {
    criteria: two, request: 'Send Kim "Meeting at noon" then "Bring notes"',
    screens: [[title, send], [title, first]], steps: [tap('send'),
      ['finish', { evidence: 'r1', message: 'Only the first item was sent.', completion: 'partial' }]],
  });
  assert.equal(result.reason, 'ACTION_NOT_VERIFIED');
  assert.equal(result.completion.state, 'partial');
  assert.deepEqual(checks.map(c => c.verified), [true, false]);
  assert.equal(checks[1].level, undefined);
  assert.match(result.answer, /Verified on screen.*Meeting at noon/);
  assert.match(result.answer, /No dispatch confirmed.*Bring notes/);
});

test('finishing after the first new item cannot silently skip an outstanding identical older item', async t => {
  const { result, checks, writes, decisions } = await run(t, {
    criteria: two, request: 'Send Kim "Meeting at noon" then "Bring notes"',
    screens: [[title, second, send], [title, second, first, send],
      [title, second, first, text('new', second.labels[0], 150)]],
    steps: [tap('send'), finish('r1'), tap('send'), finish('new')],
  });
  assert.equal(result.status, 'succeeded', JSON.stringify(result));
  assert.deepEqual(writes, ['send', 'send']);
  assert.equal(decisions[2].criteria[0].verified, true);
  assert.equal(decisions[2].unstartedEffect, 'send');
  assert.deepEqual(checks.map(c => c.afterAction), [1, 2]);
});

test('two identical requested outcomes require an additional, separately identified result', async t => {
  const prior = [title, first, send];
  for (const extra of [false, true]) {
    const last = extra ? [title, first, text('r2', goal.content, 130)] : [title, first];
    const { checks } = await run(t, { request: 'Send Kim "Meeting at noon" twice', criteria: [goal, goal],
      screens: [[title, send], prior, last],
      steps: [tap('send'), tap('send', 'r1'), finish(extra ? 'r2' : 'r1')] });
    assert.deepEqual(checks.map(c => c.verified), [true, extra]);
  }
});

test('an unverified action cannot be replayed, even after the control moves', async t => {
  const { result, writes, checks } = await run(t, {
    screens: [[title, send], [title, button('send', 'Send', 250)]], steps: [tap('send'), tap('send')],
  });
  assert.equal(result.reason, 'ACTION_NOT_VERIFIED');
  assert.deepEqual(writes, ['send']);
  assert.equal(checks[0].level, 'L1');
  assert.equal(checks[0].verified, false);
});

test('an initial attempt to finish from history gets one correction and never forces a tap', async t => {
  const { result, decisions, writes } = await run(t, {
    screens: [[title, first, send]], steps: [finish('r1'), finish('r1')],
  });
  assert.equal(result.reason, 'ACTION_NOT_VERIFIED');
  assert.equal(decisions[0].unstartedEffect, 'send');
  assert.equal(decisions[1].lastBlocker.outcome, 'ACTION_NOT_STARTED');
  assert.deepEqual(writes, []);
});

test('a genuine blocker or explicit partial result does not trigger an execution retry', async t => {
  for (const step of [['stop_task', { message: 'Access required' }],
    ['finish', { evidence: 'r1', message: 'Old entry only', completion: 'partial', missing: 'Recipient not confirmed' }]]) {
    const { result, writes } = await run(t, { screens: [[title, first, send]], steps: [step] });
    assert.equal(result.status, 'failed');
    assert.deepEqual(writes, []);
  }
});

test('draft clearing is L2, not evidence of the requested result', async t => {
  const editor = value => text('edit', 'Body', 180, { editable: true, role: 'EditText', value });
  const { checks, result } = await run(t, { screens: [[title, editor(goal.content), send], [title, editor('')]],
    steps: [tap('send'), finish('title')] });
  assert.equal(result.reason, 'ACTION_NOT_VERIFIED');
  assert.equal(checks[0].level, 'L2');
});

test('text evidence must be new, noneditable, correctly scoped, stable and not contradicted', async t => {
  for (const [prior, after, mutate] of [
    [[first], [title, first]],
    [[], [title, { ...first, editable: true }]],
    [[], [text('title', 'Different', 10), first, text('receipt', 'Sent', 200)]],
    [[], [title, first, text('receipt', 'Sending', 200)]],
    [[], [title, { ...first, labels: ['Something else'] }]],
    [[], [title, first], (name, v) => { if (name === 'finish') v.controls = [title]; }],
  ]) {
    const { result, checks } = await run(t, {
      screens: [[title, send, ...prior], after], steps: [tap('send'), finish('r1')], mutate,
    });
    assert.equal(result.reason, 'ACTION_NOT_VERIFIED');
    assert.equal(checks[0].verified, false);
  }
});

test('a generic state criterion can follow a native control change', async t => {
  const state = { effect: 'state', minimum: 'L3', condition: 'Post saved' };
  const { result, checks } = await run(t, { request: 'Bookmark this post', criteria: [state],
    screens: [[button('save', 'Save')], [button('save', 'Saved')]], steps: [tap('save'), finish('save')] });
  assert.equal(result.status, 'succeeded', JSON.stringify(result));
  assert.equal(checks[0].level, 'L3');
});

test('a state criterion can bind an unfamiliar control without any app-specific vocabulary', async t => {
  const state = { effect: 'state', minimum: 'L3', condition: 'Item is pinned' };
  const { result, checks } = await run(t, { request: 'Pin this entry', criteria: [state],
    screens: [[button('item_action', 'Pin')], [button('item_action', 'Pinned')]],
    steps: [['tap', { target: 'item_action', change: 'state' }], finish('item_action')] });
  assert.equal(result.status, 'succeeded', JSON.stringify(result));
  assert.equal(checks[0].level, 'L3');
});

test('checked state must reach the requested direction, including when the goal already holds', async t => {
  const toggle = checked => ({ ...button('switch', 'Alerts'), role: 'Switch', checked });
  const data = { request: 'Turn Alerts on', criteria: [
    { effect: 'state', minimum: 'L3', condition: 'Alerts on', expectedState: 'on' },
  ] };
  const satisfied = await run(t, { ...data, screens: [[toggle(true)]], steps: [finish('switch')] });
  assert.equal(satisfied.result.status, 'succeeded');
  assert.deepEqual(satisfied.writes, []);
  const flip = await run(t, { ...data, screens: [[toggle(true)], [toggle(false)]], steps: [tap('switch')] });
  assert.equal(flip.result.reason, 'ACTION_NOT_VERIFIED');
  assert.deepEqual(flip.writes, []);
  const on = await run(t, { ...data, screens: [[toggle(false)], [toggle(true)]], steps: [tap('switch'), finish('switch')] });
  assert.equal(on.result.status, 'succeeded', JSON.stringify(on.result));
  assert.equal(on.checks[0].verified, true);
});

test('a generic success notice cannot verify a different outgoing payload', async t => {
  const { result, checks } = await run(t, {
    screens: [[title, send], [title, second, text('receipt', 'Sent', 180)]],
    steps: [tap('send'), finish('receipt')],
  });
  assert.equal(result.reason, 'ACTION_NOT_VERIFIED');
  assert.equal(checks[0].verified, false);
});

test('declaring a state change cannot relabel an order button', async t => {
  const { result, writes } = await run(t, {
    request: 'Pin this entry', criteria: [{ effect: 'state', condition: 'Pinned', minimum: 'L3' }],
    screens: [[button('order', 'Place order')]], steps: [['tap', { target: 'order', change: 'state' }]],
  });
  assert.equal(result.reason, 'ACTION_NOT_AUTHORIZED');
  assert.deepEqual(writes, []);
});

test('legacy effect-only classifiers cannot turn a sent receipt into a read receipt', async t => {
  const { result } = await run(t, {
    legacy: true, request: 'Send Kim "Meeting at noon" and check the read receipt',
    screens: [[title, send], [title, first, text('receipt', 'Sent', 180)]],
    steps: [tap('send'), finish('receipt')],
  });
  assert.equal(result.reason, 'ACTION_NOT_VERIFIED');
});

test('an explicit delivery request cannot use local visibility or a sent-only receipt', async t => {
  for (const label of ['Sent', 'Delivered']) {
    const { checks } = await run(t, { request: 'Send Kim "Meeting at noon" and confirm delivery',
      screens: [[title, send], [title, first, text('receipt', label, 160)]], steps: [tap('send'), finish('r1')] });
    assert.equal(checks[0].minimum, 'L4');
    assert.equal(checks[0].verified, label === 'Delivered');
  }
});

test('a high-impact request cannot be downgraded to a visible page change', async t => {
  for (const label of ['Cart empty', 'Order confirmed']) {
    const { checks, result } = await run(t, { request: 'Submit my order',
      criteria: [{ effect: 'order', minimum: 'L3', condition: 'Order confirmed' }],
      screens: [[button('order', 'Place order')], [text('receipt', label, 120)]],
      steps: [tap('order'), finish('receipt')] });
    assert.equal(checks[0].minimum, 'L4');
    assert.equal(result.status, label === 'Order confirmed' ? 'succeeded' : 'failed');
    if (checks[0].verified) assert.equal(checks[0].level, 'L4');
  }
});
