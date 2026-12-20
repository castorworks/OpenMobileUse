import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { runConversation } from '../../../dist/ai/conversation/conversation.js';
import { inspectFrame } from '../../../dist/ai/conversation/perception.js';
import { imageTarget, navigationAnchor } from '../../../dist/perception/image/matching.js';
import { compileScript, executeRound } from '../../../dist/automation/runner.js';

const signal = new AbortController().signal;
const identity = 'android:phone';
const view = { app: 'example.chat', window: '.Main', width: 200, height: 400, rotation: 0, controls: [] };
const search = { x: 0.90, y: 0.10 };
const blank = () => sharp({ create: { width: 200, height: 400, channels: 3, background: '#eeeded' } });
const icon = await blank().composite([{ input: Buffer.from(
  '<svg width="200" height="400"><circle cx="177" cy="37" r="9" fill="none" stroke="black" stroke-width="3"/><path d="M184 44 L193 53" stroke="black" stroke-width="3"/></svg>'
) }]).png().toBuffer();
const plain = await blank().png().toBuffer();
const anchor = await imageTarget(icon, search);
const navigation = navigationAnchor({ action: 'tapImage', label: '搜索（放大镜）', anchor });
const line = text => ({ text, x: 0.5, y: 0.4, confidence: 1 });

function phone() {
  let page = 0;
  const actions = [];
  const texts = [[], ['搜索联系人'], ['alex', '昵称 Alex'], ['Alex'], ['Alex'], ['Alex', '你好', '发送'], ['已发送']];
  const device = {
    snapshot: async () => ({ ...view, window: page < 3 ? '.Main' : '.Chat' }),
    screenshot: async () => {
      assert.notEqual(page, 4, 'matched focus is confirmed without OCR or model vision');
      return page ? plain : icon;
    },
    foregroundApp: async () => view.app,
    perform: async step => {
      assert.equal(step.kind, 'tap');
      assert.ok([0, 2, 3, 5].includes(page));
      actions.push('tap');
      page++;
    },
    focusedInput: {
      locate: async () => page === 3 ? { id: 'abc', window: '.Chat', point: { x: .45, y: .9 } } : undefined,
      read: async v => [1, 4].includes(page) ? {
        window: v.window, identity: 'volatile-token-' + page, cursor: 0, fieldId: page === 4 ? '2748' : String(page), inputType: 1,
      } : undefined,
      insert: async (_v, editor, text) => {
        assert.equal(editor.fieldId, page === 4 ? '2748' : String(page));
        assert.equal(text, page === 1 ? 'alex' : '你好');
        actions.push(text);
        page++;
      },
    },
  };
  return { device, actions, recognize: async () => texts[page].map(line) };
}

for (const images of [true, false]) test('opaque chat uses a rematched icon, two bulk writes and portable replay, vision=' + images, async () => {
  const live = phone();
  const steps = [];
  const decide = async (messages, tools, _deadline, count) => {
    count();
    assert.equal(messages.some(m => Array.isArray(m.content)), false);
    const obs = JSON.parse(messages.findLast(m => m.role === 'user').content);
    const names = tools.map(t => t.function.name);
    const [name, args] = [
      ['tap', { target: 'h1' }], ['input_focused', { text: 'alex' }], ['tap', { target: 'v2' }],
      ['focus_editor', {}], ['input_focused', { text: '你好' }], ['tap', { target: 'v3' }],
      ['finish', { evidence: 'v1', message: '已发送' }],
    ][live.actions.length];
    if (!live.actions.length) {
      assert.equal(obs.screenText[0].source, 'matchedIcon');
      assert.ok(!JSON.stringify(messages).includes(anchor.rgb));
      assert.ok(!tools.find(t => t.function.name === 'finish').function.parameters.properties.evidence.enum.includes('h1'));
    }
    if (live.actions.length === 4) {
      assert.equal(obs.focusedEditor.focusConfirmed, true);
      assert.equal(obs.screenText.length, 0);
    }
    assert.ok(names.includes(name), name);
    assert.equal(names.includes('input_focused'), name === 'input_focused');
    return { role: 'assistant', content: null, tool_calls: [{ id: obs.observationId, type: 'function',
      function: { name, arguments: JSON.stringify({ observationId: obs.observationId, ...args }) } }] };
  };
  const result = await runConversation(live.device, identity, 'android', [{ user: '给 alex 发消息，说你好' }],
    decide, signal, async step => steps.push(step), () => {}, () => true, undefined, images, undefined,
    live.recognize, undefined, { save() {}, navigationAnchors: () => [navigation] });
  assert.equal(result.status, 'succeeded', result.reason);
  assert.equal(result.modelCalls, 7);
  assert.deepEqual(live.actions, ['tap', 'alex', 'tap', 'tap', '你好', 'tap']);
  assert.deepEqual(steps.map(s => s.action), [
    'tapImage', 'inputFocused', 'tapScreenText', 'focusEditor', 'inputFocused', 'tapScreenText', 'checkScreenText',
  ]);
  assert.ok(!JSON.stringify(steps).includes('volatile-token'));
  const replay = phone();
  const portable = steps.map(({ inApp, ...command }) => ({ inApp, command }));
  const script = await compileScript({ schemaVersion: 2, platform: 'android', steps: portable }, 'android');
  const run = await executeRound(replay.device, identity, { script, recognizeText: replay.recognize }, signal);
  assert.equal(run.status, 'succeeded', run.reason);
  assert.deepEqual(replay.actions, live.actions);
});

test('OCR reuses a single frame on vision fallback and respects disabled image sharing', async () => {
  for (const [lines, sendImage, insertedText, expectImage] of [
    [['结果'], true, undefined, false], [[], true, undefined, true], [['其他'], true, '你好', true],
    [['其他'], false, '你好', false], [[], false, undefined, false], [null, true, undefined, true], [null, false, undefined, false],
  ]) {
    let screenshots = 0;
    const device = { screenshot: async () => { screenshots++; return plain; }, snapshot: async () => view };
    const result = await inspectFrame(device, identity, view, signal, {
      inspectScreen: true, sendImage, preferText: true, insertedText,
      recognizeText: async () => {
        if (!lines) throw Error('SCREEN_TEXT_UNAVAILABLE');
        return lines.map(line);
      }, navigation: [navigation],
    });
    assert.equal(result.matched.size, 0);
    assert.equal(!!result.modelFrame, expectImage);
    assert.equal(screenshots, 1);
  }
});
