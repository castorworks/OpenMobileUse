// node scripts/prompt-eval.mjs [dist] [baseline-dist]
// Counts UTF-8 bytes on the actual non-streaming model request, including
// escaped JSON and image URLs. No provider tokenizer, credentials or phone.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import sharp from 'sharp';

function button(id, label, index = 0) {
  return {
    id, labels: [label], role: 'Button', enabled: true, editable: false, focused: false, secret: false,
    bounds: { x: (index % 4) * 50, y: Math.floor(index / 4) * 16, width: 48, height: 14 },
  };
}

const shortcuts = [button('calendar', 'Calendar'), button('settings', 'Settings', 1)];
const guidance = { name: '打开设置', markdown: '根据当前界面查找设置图标，核对显示菜单。' };
const samples = [
  { id: 'zh-tap', user: '点击日历', controls: [button('calendar', '日历'), button('settings', '设置', 1)], tool: 'tap' },
  { id: 'en-tap', user: 'Tap Calendar', controls: shortcuts, tool: 'tap' },
  { id: 'zh-guide', user: '打开设置', controls: shortcuts, tool: 'tap', guidance,
    firstCall: ['tap', { target: 'n2' }] },
  { id: 'en-image', user: 'Read the label in this image.', controls: [], tool: 'tap_visual', image: true },
  { id: 'zh-search', user: '输入「橘猫」再点击搜索', tool: 'verified_search', controls: [
    { ...button('query', '搜索框'), role: 'EditText', editable: true, value: '猫咪' }, button('submit', '搜索', 1),
  ] },
  { id: 'zh-swipe', user: '只上滑一次，告诉我是否换片。', tool: 'swipe',
    controls: [button('caption', '作品甲'), button('author', '@作者甲', 1)] },
  { id: 'en-retry', user: 'Tap Settings', controls: shortcuts, tool: 'tap', firstCall: ['tap', { target: 'missing' }] },
  { id: 'zh-dense', user: '找到阅读器', tool: 'tap', contextTokens: 4096,
    controls: Array.from({ length: 100 }, (_, i) => button('row' + i, i === 99 ? '阅读器' : '普通文本' + i, i)) },
];

function measure(sample, body, budget, index, prior, baseline) {
  const { messages, tools } = JSON.parse(body);
  const system = messages.filter(m => m.role === 'system').map(m => m.content).join('');
  const user = messages.findLast(m => m.role === 'user' && typeof m.content === 'string');
  const state = JSON.parse(user.content);
  const names = tools.map(t => t.function.name);
  const image = messages.some(m => Array.isArray(m.content) && m.content.some(c => c.type === 'image_url'));
  assert.ok(system.length);
  const goal = state.dialogue ? state : JSON.parse(messages[1].content);
  assert.equal(goal.dialogue.at(-1).user, sample.user);
  assert.equal(image, !!sample.image);
  assert.equal(new Set(names).size, names.length);
  if (!index) assert.ok(names.includes(sample.tool), sample.id + ' missing ' + sample.tool);
  if (sample.guidance) {
    assert.deepEqual(state.guidance, sample.guidance);
    assert.equal(messages.filter(m => JSON.stringify(m).includes(sample.guidance.markdown)).length, 1);
    if (index) assert.equal(state.controls[0].label, '显示');
  }
  if (!baseline && sample.id === 'zh-swipe') {
    assert.equal(state.singleSwipe.remaining, 1);
    assert.ok(names.includes('tap') && names.includes('finish'));
  }
  if (!baseline && sample.id === 'zh-search') {
    assert.equal(state.searchTask, undefined);
    assert.ok(names.includes('input_text') && names.includes('tap') && names.includes('finish'));
    const { parameters } = tools.find(t => t.function.name === 'verified_search').function;
    assert.ok(parameters.required.includes('query'));
    assert.equal(parameters.properties.query.enum, undefined);
  }
  if (sample.id === 'en-retry' && index) assert.equal(state.lastBlocker.outcome, 'INVALID_ARGUMENTS');
  if (budget) {
    assert.ok(Buffer.byteLength(JSON.stringify([messages, tools])) <= budget);
    assert.ok(state.contextTrimmed && state.controls.some(c => c.label === '阅读器'));
    const tap = tools.find(t => t.function.name === 'tap');
    assert.deepEqual(tap.function.parameters.properties.target.enum, state.controls.map(c => c.ref));
  }
  // Measure reproducibility of inputs, not provider tokenization or cache hits.
  const previous = prior && JSON.parse(prior);
  const stableTools = previous && JSON.stringify(previous.tools) === JSON.stringify(tools);
  const appends = previous && previous.messages.every((m, i) => JSON.stringify(m) === JSON.stringify(messages[i]));
  const context = [
    previous && (stableTools ? 'same-tools' : 'changed-tools'),
    previous && (appends ? 'append' : 'rebuilt'),
    'controls=' + state.controls.length, state.contextTrimmed && 'trimmed', image && 'image',
    state.guidance && 'guidance',
    state.searchTask && 'search', state.singleSwipe && 'swipes=' + state.singleSwipe.remaining,
    state.lastBlocker?.outcome,
  ].filter(Boolean).join(',');
  return {
    sample: sample.id + (index ? '-' + (index + 1) : ''),
    system: Buffer.byteLength(system), request: Buffer.byteLength(body), tools: names.length,
    context, names: names.join(','),
  };
}

async function evaluate(directory, baseline = false) {
  const { runConversation } = await import(pathToFileURL(join(directory, 'ai/conversation/conversation.js')));
  const { chatClient } = await import(pathToFileURL(join(directory, 'ai/models/chat.js')));
  const results = [];
  for (const sample of samples) {
    const view = { app: 'example.home', window: 'main', width: 200, height: 400, rotation: 0, controls: sample.controls };
    const phone = {
      snapshot: async () => structuredClone(view),
      screenshot: () => sharp({ create: { width: 200, height: 400, channels: 3, background: 'white' } }).png().toBuffer(),
      perform: async (step, _before, node) => {
        assert.equal(step.kind, 'tap');
        assert.equal(node.id, 'settings');
        view.app = 'com.android.settings';
        view.controls = [button('display', '显示')];
      },
    };
    const bodies = [];
    const transport = async (_url, { body }) => {
      bodies.push(body);
      const user = JSON.parse(body).messages.findLast(m => m.role === 'user' && typeof m.content === 'string');
      const { observationId } = JSON.parse(user.content);
      // Stop at the measured decision. Only the receipt and recovery cases
      // need a previous tool call to build their second prompt.
      const [name, args] = (bodies.length === 1 && sample.firstCall) || ['stop_task', { message: 'Confirm?' }];
      return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', tool_calls: [{
        id: 'call-' + bodies.length, type: 'function',
        function: { name, arguments: JSON.stringify({ observationId, ...args }) },
      }] } }] });
    };
    const decide = chatClient({
      model: 'fixture', baseURL: 'https://model.invalid', contextTokens: sample.contextTokens, maxRetries: 0,
    }, transport);
    const result = await runConversation(phone, 'android:fixture', 'android', [{ user: sample.user }],
      decide, new AbortController().signal, async () => {}, () => {}, () => true, undefined,
      sample.image, undefined, async () => [], { guidance: sample.guidance, intent: { requested: [] } });
    assert.equal(bodies.length, sample.firstCall ? 2 : 1, sample.id + ' ' + result.reason);
    results.push(...bodies.map((body, i) => measure(sample, body, decide.contextBytes, i, bodies[i - 1], baseline)));
  }
  return results;
}

const [, , directory = fileURLToPath(new URL('../dist/', import.meta.url)), baseline] = process.argv;
const rows = await evaluate(directory);
const previous = baseline ? await evaluate(baseline, true) : undefined;
const sum = items => items.reduce((total, row) => ({
  system: total.system + row.system, request: total.request + row.request,
}), { system: 0, request: 0 });
function report(row, before) {
  const delta = before ? [row.system - before.system, row.request - before.request] : [];
  console.log([row.sample, row.system, row.request, ...delta, row.tools, row.context, row.names].join('\t'));
}
console.log(['sample', 'system_B', 'request_B', ...(previous ? ['delta_system_B', 'delta_request_B'] : []),
  'tools', 'context', 'tool_names'].join('\t'));
rows.forEach((row, i) => report(row, previous?.[i]));
report({ sample: 'total', ...sum(rows) }, previous && sum(previous));
