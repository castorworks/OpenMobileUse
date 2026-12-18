import assert from 'node:assert/strict';
import test from 'node:test';
import timers from 'node:timers/promises';
import { runConversation } from '../../../dist/ai/conversation/conversation.js';
import { InputEvidence } from '../../../dist/ai/conversation/input-evidence.js';

const text = '字'.repeat(160) + '甲';
const field = (id, value = '') => ({
  id, role: 'TextInput', labels: ['备注'], value, enabled: true, editable: true, focused: true, secret: false,
  bounds: { x: 10, y: 10, width: 100, height: 30 },
});
const screen = (...controls) => ({
  app: 'example.notes', window: 'main', width: 200, height: 400, rotation: 0, controls,
});

async function run(ending) {
  const view = screen(field('memo'));
  const events = [], records = [];
  let writes = 0;
  const device = {
    snapshot: async () => structuredClone(view),
    async perform(step) {
      assert.equal(step.kind, 'input');
      writes++;
      view.controls[0].value = text.slice(0, -1) + '乙';
      throw Error('INPUT_NOT_VERIFIED');
    },
  };
  const decide = async (messages, tools, deadline, count) => {
    count();
    const obs = JSON.parse(messages.at(-1).content);
    const { ref } = obs.controls[0];
    const reply = (name, args) => ({
      role: 'assistant', content: null, tool_calls: [{
        id: obs.observationId, type: 'function',
        function: { name, arguments: JSON.stringify({ observationId: obs.observationId, ...args }) },
      }],
    });
    if (!writes) return reply('input_text', { target: ref, text });
    assert.equal(obs.unverifiedInput, true);
    if (ending === 'plain') return { role: 'assistant', content: '已填写。', tool_calls: [] };
    return reply('finish', { evidence: ending === 'field' ? ref : 'foreground', message: '已填写。' });
  };
  const deadline = Date.now() + 3000;
  const result = await runConversation(device, 'android:test', 'android', [{ user: '在备注里填入' + text }],
    decide, new AbortController().signal, async step => records.push(step),
    (_name, status) => events.push(status), () => true,
    undefined, false, undefined, undefined, undefined, undefined, deadline);
  assert.equal(writes, 1);
  assert.equal(events[0], 'INPUT_NOT_VERIFIED');
  assert.equal(result.status, 'needs_review');
  assert.equal(result.reason, 'TIME_BUDGET');
  assert.equal(Date.now(), deadline);
  assert.ok(result.modelCalls > 3);
  assert.doesNotMatch(result.answer, /已填写/);
  assert.deepEqual(records, []);
}

test('a matching short preview prompts new reads until timeout, without repeating the input', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  t.mock.method(timers, 'setTimeout', async ms => { now += ms; });
  for (const ending of ['field', 'foreground', 'plain']) await run(ending);
});

test('a later full read can confirm the write but navigating and editing another app cannot', () => {
  const input = new InputEvidence();
  const original = field('memo');
  const before = screen(original);
  input.defer({ before, field: original, selector: { id: 'memo' }, text });
  const after = screen(field('memo', text));
  const other = { ...after, app: 'other.notes' };
  assert.equal(input.attempted(other.app, other.controls[0], text), false);
  assert.equal(input.observe(other), true);
  assert.equal(input.blocksFinish(other, other.controls[0]), true);
  assert.equal(input.observe({ ...after, window: 'another' }), true);
  assert.equal(input.observe(after), false);
  assert.equal(input.blocksFinish(after, after.controls[0]), false);
  assert.equal(input.attempted(after.app, after.controls[0], text), true);
});

test('a distinct verified replacement can only settle an edit after the old field disappears', () => {
  const input = new InputEvidence();
  const original = field('first'), other = field('second', text);
  const before = screen(original, other);
  input.defer({ before, field: original, selector: { id: 'first' }, text });
  const after = screen(other);
  assert.equal(input.blocksFinish(after, other), true);
  input.verified(before.app, { id: 'second', role: other.role }, text);
  assert.equal(input.blocksFinish(before, other), true);
  assert.equal(input.blocksFinish(after), true);
  assert.equal(input.blocksFinish(after, other), false);
});

test('a matching suggestion must be selected and lead to independent evidence in the same app', () => {
  const input = new InputEvidence();
  const original = field('memo');
  const suggestion = { ...field('suggestion'), editable: false, role: 'Text', labels: [text] };
  const toolbar = { ...suggestion, id: 'toolbar', labels: ['工具栏'] };
  const result = { ...suggestion, id: 'result' };
  const before = screen(original, suggestion, toolbar), after = screen(result, toolbar);
  input.defer({ before, field: original, selector: { id: 'memo' }, text });
  input.selected(before, { ...suggestion, labels: ['其他选项'] });
  assert.equal(input.blocksFinish(after, result), true);
  input.selected(before, suggestion);
  assert.equal(input.blocksFinish(before, suggestion), true);
  assert.equal(input.blocksFinish(screen(suggestion), suggestion), true);
  assert.equal(input.blocksFinish(after, toolbar), true);
  assert.equal(input.blocksFinish({ ...after, app: 'other.notes' }, result), true);
  assert.equal(input.blocksFinish(after, result), false);
});

function pendingMemo(...controls) {
  const input = new InputEvidence(), original = field('memo');
  input.defer({ before: screen(original, ...controls), field: original, selector: { id: original.id }, text });
  return input;
}

test('a replacement editor needs the same label, location, window and full value on both reads', () => {
  const replacement = field('redrawn', text), ready = screen(replacement);
  for (const [reason, invalid] of [
    ['different label', screen({ ...replacement, labels: ['标题'] })],
    ['moved', screen({ ...replacement, bounds: { ...replacement.bounds, y: 80 } })],
    ['another window', { ...ready, window: 'other' }],
    ['old id still present', screen(replacement, { ...field('memo'), labels: ['其他'] })],
    ['duplicate label', screen(replacement, field('duplicate', text))],
    ['same preview', screen(field('redrawn', text.slice(0, -1) + '乙'))],
  ]) {
    const input = pendingMemo();
    input.settle(ready, invalid);
    input.settle(invalid, ready);
    assert.equal(input.pendingCount, 1, reason);
  }
  const input = pendingMemo();
  assert.deepEqual(input.settle(ready, structuredClone(ready)), []);
  assert.equal(input.pendingCount, 0);
  assert.equal(input.attempted(ready.app, field('memo'), text), true);
});

const readOnly = (id, label) => ({ ...field(id), editable: false, focused: false, role: 'Text', labels: [label] });

test('a saved detail needs one new exact value and a save confirmation or the original id', () => {
  const value = readOnly('detail', text), saved = readOnly('status', '保存成功');
  const detail = screen(value, saved);
  for (const [reason, fresh, ...prior] of [
    ['already visible', detail, readOnly('history', text)],
    ['ambiguous', screen(value, readOnly('duplicate', text), saved)],
    ['no save confirmation', screen(value)],
    ['value disappeared', screen(saved)],
    ['same preview', screen(readOnly('detail', text.slice(0, -1) + '乙'), saved)],
    ['another app', { ...detail, app: 'other.notes' }],
    ['conflicting editor', screen(value, saved, field('memo', '旧备注'))],
  ]) {
    const input = pendingMemo(...prior);
    input.settle(detail, fresh);
    assert.equal(input.blocksFinish(fresh, fresh.controls[0]), true, reason);
  }
  for (const view of [detail, screen(readOnly('memo', text))]) {
    const input = pendingMemo();
    assert.deepEqual(input.settle(view, structuredClone(view)), []);
    assert.equal(input.blocksFinish(view, view.controls[0]), false);
  }
});

test('settling a saved memo leaves a separate unverified title pending', () => {
  const title = { ...field('title'), labels: ['标题'] };
  const input = pendingMemo(title);
  input.defer({ before: screen(title), field: title, selector: { id: title.id }, text: '新标题' });
  const detail = screen(readOnly('memo', text));
  input.settle(detail, structuredClone(detail));
  assert.equal(input.pendingCount, 1);
  assert.equal(input.blocksFinish(detail, detail.controls[0]), true);
  assert.equal(input.observe(screen({ ...title, value: '新标题' })), false);
});

test('one save notice cannot verify two different editors with the same target text', () => {
  const title = { ...field('title'), labels: ['标题'] };
  const input = pendingMemo(title);
  input.defer({ before: screen(title), field: title, selector: { id: title.id }, text });
  const detail = screen(readOnly('detail', text), readOnly('status', '已保存'));
  input.settle(detail, structuredClone(detail));
  assert.equal(input.pendingCount, 2);
});
