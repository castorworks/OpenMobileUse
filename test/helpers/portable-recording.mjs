import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runConversation } from '../../dist/ai/conversation/conversation.js';
import { recordStep } from '../../dist/automation/recording/step.js';
import { describeTap } from '../../dist/automation/recording/manual.js';
import { compileScript, executeRound } from '../../dist/automation/runner.js';

export const platforms = ['android', 'ios', 'harmony'];

// Both hosts see the same normalized phone. No service, driver or model is contacted.
function phone(platform, legacy = false) {
  const role = { android: 'android.view.View', ios: 'XCUIElementTypeTextField', harmony: 'TextInput' }[platform];
  const taps = [], writes = [];
  return {
    taps, writes,
    async snapshot() {
      const control = taps.length
        ? { id: 'shelf', labels: ['My books'], role: platform === 'android' && !legacy ? role : 'Text' }
        : { id: 'open', labels: ['打开书架'], role: 'Button' };
      return {
        app: 'example.reader', window: 'main', width: 400, height: 800, rotation: 0,
        controls: [{
          ...control, enabled: true, editable: false, focused: false, secret: false,
          bounds: { x: 40, y: 40, width: 250, height: 50 },
        }, ...(taps.length && !legacy ? [{
          id: '', role, labels: [], value: writes.at(-1) ?? '',
          enabled: true, focused: true, editable: true, secret: false,
          bounds: { x: 40, y: 110, width: 250, height: 50 },
        }, {
          id: 'offline', labels: ['离线模式'], checked: taps.includes('offline'),
          role: { android: 'android.widget.Switch', ios: 'XCUIElementTypeSwitch', harmony: 'Toggle' }[platform],
          enabled: true, editable: false, focused: false, secret: false,
          bounds: { x: 40, y: 200, width: 250, height: 50 },
        }] : [])],
      };
    },
    async perform(step, _view, node) {
      if (step.kind === 'input') {
        assert.equal(step.selector.role, role);
        assert.equal(node.focused, true);
        writes.push(step.text);
        return;
      }
      assert.equal(step.kind, 'tap');
      taps.push(step.point ? 'focus' : node.id);
    },
  };
}

export async function manualSteps(platform) {
  const device = phone(platform);
  const first = await describeTap(device, platform + ':manual', await device.snapshot(),
    { x: 0.3, y: 0.08 }, AbortSignal.timeout(2000));
  assert.equal(first.id, 'open');
  device.taps.push(first.id);
  const view = await device.snapshot();
  const editor = view.controls[1];
  const input = recordStep(view, { action: 'input', role: editor.role, text: 'Sample' }, editor);
  device.writes.push(input.text);
  const after = await device.snapshot();
  return [first, input, recordStep(after, { action: 'check', role: editor.role }, after.controls[1])];
}

export async function replayManual(recording, platform) {
  const device = phone(platform);
  const script = await compileScript(recording, platform);
  const result = await executeRound(device, platform + ':manual', { script }, AbortSignal.timeout(5000));
  assert.equal(result.status, 'succeeded', result.reason);
  assert.deepEqual(device.taps, ['open']);
  assert.deepEqual(device.writes, ['跨主机试读']);
}

export async function record(platform) {
  const device = phone(platform);
  const steps = [];
  const decide = async (messages, tools, _deadline, count) => {
    count();
    const { controls, observationId } = JSON.parse(messages.at(-1).content);
    const field = controls.find(c => c.editable);
    const name = !device.taps.length ? 'tap' : !device.writes.length ? 'input_text' : 'finish';
    if (name !== 'tap') {
      assert.ok(field?.focused);
      const targets = action => tools.find(t => t.function.name === action)?.function.parameters.properties.target.enum;
      assert.deepEqual(targets('input_text'), [field.ref]);
      assert.ok(!targets('tap')?.includes(field.ref));
    }
    const args = name === 'tap' ? { target: controls[0].ref } : name === 'input_text'
      ? { target: field.ref, text: '羊肉粉' } : { evidence: field.ref, message: field.value };
    return {
      role: 'assistant', content: null,
      tool_calls: [{
        id: observationId, type: 'function', function: {
          name, arguments: JSON.stringify({ observationId, ...args }),
        },
      }],
    };
  };
  const result = await runConversation(
    device, platform + ':record', platform, [{ user: '打开书架，输入「羊肉粉」' }], decide,
    AbortSignal.timeout(5000), async step => steps.push(step), () => {}, () => true,
  );
  assert.equal(result.status, 'succeeded', result.reason);
  assert.deepEqual(device.taps, ['open']);
  assert.deepEqual(device.writes, ['羊肉粉']);
  assert.deepEqual(steps.map(step => step.action), ['tap', 'input', 'check']);
  assert.deepEqual(steps.slice(1).map(s => s.reading.value), ['', '羊肉粉']);
  assert.ok(steps.slice(1).every(s => s.screen.anchors.some(a => a.id === 'shelf')));
  // Exercise semantic operations in the same JSON exchanged between the
  // Windows and macOS jobs, independently of the original skill catalog.
  const page = await device.snapshot();
  steps.push(recordStep(page, { action: 'waitForText', label: 'My books' }),
    recordStep(page, { action: 'setChecked', label: '离线模式', checked: true }));
  if (platform === 'android') steps.push(
    recordStep(page, { action: 'focusEditor', window: page.window, id: 'abc' }),
    recordStep(page, { action: 'inputFocused', window: page.window, fieldId: '2748', inputType: 1,
      text: '跨主机 abc', cursor: 0 }),
  );
  return { platform, steps };
}

export async function replay(recording, platform) {
  assert.equal(recording.platform, platform);
  const legacy = recording.schemaVersion === 2;
  const device = phone(platform, legacy);
  const android = !legacy && platform === 'android';
  if (android) {
    device.focusedInput = {
      locate: async () => ({ window: 'main', id: 'abc', point: { x: 0.5, y: 0.3 } }),
      read: async () => ({ window: 'main', fieldId: '2748', inputType: 1, cursor: 0, identity: 'fresh' }),
      insert: async (_view, editor, text) => {
        assert.equal(editor.identity, 'fresh');
        device.writes.push(text);
      },
    };
  }
  const script = await compileScript(recording, platform);
  const result = await executeRound(device, platform + ':replay', { script }, AbortSignal.timeout(5000));
  assert.equal(result.status, 'succeeded', result.reason);
  assert.deepEqual(device.taps, legacy ? ['open'] : ['open', 'offline', ...(android ? ['focus'] : [])]);
  assert.deepEqual(device.writes, legacy ? [] : ['羊肉粉', ...(android ? ['跨主机 abc'] : [])]);
  assert.deepEqual(result.steps.map(step => step.action), legacy ? ['tap', 'check'] :
    ['tap', 'input', 'check', 'waitForText', 'setChecked', ...(android ? ['focusEditor', 'inputFocused'] : [])]);
}

export async function replayLegacy() {
  const legacy = await readFile(new URL('../fixtures/legacy-recording-v2.json', import.meta.url), 'utf8');
  await replay(JSON.parse(legacy), 'android');
}
