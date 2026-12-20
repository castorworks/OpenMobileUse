import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import Ajv from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { parse } from 'yaml';

const read = path => readFileSync(new URL('../../../' + path, import.meta.url), 'utf8');
const ajv = new Ajv({ strict: false, allErrors: true });
addFormats(ajv);
const id = 'urn:omu:phone-operations';
ajv.addSchema({ $id: id, components: parse(read('docs/openapi.yaml')).components });
const validate = name => ajv.compile({ $ref: id + '#/components/schemas/' + name });
const script = validate('Script');
const step = validate('ScriptStep');
const native = validate('NativeStep');
const single = validate('StepInput');

const skills = [
  'choose-option', 'collapse-section', 'dismiss-popup', 'expand-section', 'fill-field',
  'find-in-list', 'handoff-text', 'open-list-item', 'open-picker', 'pick-option',
  'recent-apps', 'scroll-to-bottom', 'scroll-to-top', 'select-multiple', 'set-checked',
  'set-slider', 'skip-ad', 'swipe-row', 'switch-app', 'wait-for-text',
];
const operations = skills.map(name => {
  const manifest = JSON.parse(read('test/fixtures/skills/omu.' + name + '@1.json'));
  const values = {
    label: '选项', labels: '第一项|第二项', option: '星期一', text: '示例', appName: '地图',
    direction: name === 'find-in-list' ? 'up' : 'left', percent: 35, checked: false,
  };
  assert.equal(manifest.steps.length, 1, name);
  return Object.fromEntries(Object.entries(manifest.steps[0]).map(([key, value]) =>
    [key, value?.param ? values[value.param] : value]));
});

test('expanded P1 operations are available in scripts on all three platforms only', () => {
  const platforms = ['android', 'harmony', 'ios'];
  for (const platform of platforms) assert.ok(script({ platform, steps: operations }), platform);
  for (const operation of operations) {
    assert.ok(step({ ...operation, platforms, inApp: 'example.app' }), operation.action);
    assert.equal(native(operation), false, operation.action);
    assert.equal(single({ step: operation }), false, operation.action);
  }
});

test('each P1 step requires all and only its declared arguments, with a screen guard for handoff', () => {
  const screen = { width: 300, height: 600, rotation: 0, anchors: [] };
  for (const operation of operations) {
    for (const key of Object.keys(operation)) {
      const missing = { ...operation };
      delete missing[key];
      assert.equal(step(missing), false, operation.action + ' missing ' + key);
    }
    for (const extra of [
      { reading: {} }, { target: 'item' }, { observation: {} }, { unexpected: true },
      { screen: {} }, { platforms: [] }, { platforms: ['linux'] }, { inApp: '' }, { inApp: '-flag' },
    ]) assert.equal(step({ ...operation, ...extra }), false, operation.action + ' ' + JSON.stringify(extra));
    assert.equal(step({ ...operation, screen }), operation.action === 'handoffText', operation.action);
  }
});

test('operation parameters enforce direction, edge, boolean and integer constraints', () => {
  const label = '项目';
  assert.ok(step({ action: 'findInList', label, direction: 'down' }));
  assert.ok(step({ action: 'swipeRow', label, direction: 'right' }));
  assert.equal(step({ action: 'findInList', label, direction: 'left' }), false);
  assert.equal(step({ action: 'swipeRow', label, direction: 'up' }), false);
  assert.equal(step({ action: 'scrollToEdge', edge: 'left' }), false);
  assert.ok(step({ action: 'setChecked', label, checked: true }));
  for (const checked of [1, 'false']) assert.equal(step({ action: 'setChecked', label, checked }), false);
  for (const percent of [0, 100]) assert.ok(step({ action: 'setSlider', label, percent }));
  for (const percent of [-1, 0.5, 101, '50']) assert.equal(step({ action: 'setSlider', label, percent }), false);
});

test('P1 text is nonempty and bounded, and multiple labels must be distinct after trimming', () => {
  const acceptsText = text => step({ action: 'fillField', label: '输入', text });
  assert.ok(acceptsText('字'.repeat(200)));
  for (const value of ['', '   ', '字'.repeat(201), 'a\nb', 'a\uE000b', 10]) assert.equal(acceptsText(value), false);
  const multiple = labels => step({ action: 'selectMultiple', labels });
  for (const labels of ['甲|乙', ' A | AB ', '1|2|3|4|5|6|7|8']) assert.ok(multiple(labels), labels);
  for (const labels of [
    '甲', '|甲', '甲| ', '甲||乙', '甲|   |乙', '甲|甲', '甲| 乙 |丙|乙', ' A B |A B ',
    '1|2|3|4|5|6|7|8|9', '甲|'.padEnd(201, '乙'), ['甲', '乙'],
  ]) assert.equal(multiple(labels), false, String(labels));
});
