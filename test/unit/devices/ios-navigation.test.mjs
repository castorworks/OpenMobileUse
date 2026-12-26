import assert from 'node:assert/strict';
import test from 'node:test';
import { xmlControls } from '../../../dist/perception/layout/native.js';
import { executeStep } from '../../../dist/execution/executor.js';
import { screenControls } from '../../../dist/ai/conversation/perception.js';
import { conversationTools } from '../../../dist/ai/conversation/tools.js';

const button = (id, label = id) =>
  `<Button type="XCUIElementTypeButton" name="${id}" label="${label}" visible="true" enabled="true" hittable="true" x="250" y="20" width="100" height="40"/>`;

test('only unambiguous back and cancel buttons qualify for iOS Back across the driver, model and executor', async () => {
  for (const [id, label, allowed] of [
    ['Publish', 'Publish', false], ['save', '保存', false], ['Delete', 'Delete', false],
    ['BackButton', '发送', false], ['Send', 'Back', false], ['more', '更多', false],
    ['BackButton', '', true], ['Cancel', '取消', true], ['parent', '返回', true],
  ]) {
    const xml = '<App><Bar type="XCUIElementTypeNavigationBar">' + button(id, label) + '</Bar></App>';
    const controls = xmlControls('ios', xml, 'example.app', 390, 844);
    const view = { controls, app: 'example.app', window: 'main', width: 390, height: 844, rotation: 0 };
    const native = screenControls(view, undefined, undefined, '返回');
    const tools = conversationTools('fixture', 'ios', native, { screenText: new Map() }, { capabilities: {} });
    assert.equal(tools.some(t => t.function.name === 'back'), allowed, id);
    assert.equal(tools.some(t => t.function.name === 'tap'), true);
    const actions = [];
    const step = executeStep({ snapshot: async () => view, perform: async (_, __, n) => { actions.push(n.id); } },
      'ios:fixture', { kind: 'back', selector: { id } });
    if (!allowed) await assert.rejects(step, /NAVIGATION_BUTTON_REQUIRED/);
    else await step;
    assert.deepEqual(actions, allowed ? [id] : []);
  }
});
