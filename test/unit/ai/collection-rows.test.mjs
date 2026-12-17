import assert from 'node:assert/strict';
import test from 'node:test';
import { collectionRows } from '../../../dist/ai/conversation/collection-rows.js';
import { ItemCollection } from '../../../dist/ai/conversation/item-collection.js';
import { harmonyView, xmlControls } from '../../../dist/perception/layout/native.js';

const app = 'example.catalog';
let id = 0;
const element = (type, x, y, width, height, text = '', children = [], attrs = {}) => ({
  attributes: { type, text, id: '[1910]viewid-' + ++id, clickable: 'false',
    bounds: '[' + x + ',' + y + '][' + (x + width) + ',' + (y + height) + ']', ...attrs }, children,
});
const label = (s, x, y, width = 140, height = 42) => element('Text', x, y, width, height, s);
const stack = (y, h, fields) => element('Stack', 0, y, 1216, h, '', fields);
const list = rows => element('WaterFlow', 0, 387, 1216, 2301, '', rows);
const screen = (...nodes) => harmonyView(element('Window', 0, 0, 1216, 2688, '', nodes,
  { bundleName: app, focused: 'true' }), 0);
const row = (y, name, rating, count, price, distance) => stack(y, 600, [stack(y, 600, [stack(y, 600, [
  label(name, 358, y, 790, 57), label(rating, 358, y + 84), label(count, 510, y + 84),
  ...(price ? [label(price, 680, y + 84)] : []), label(distance, 358, y + 159), label('米线', 540, y + 159),
  label('热门榜第2名', 358, y + 222), label('¥6', 358, y + 368),
])])]);
const labels = page => collectionRows(page).map(r => [r.title, ...r.details].map(c => c.labels[0]));

test('Harmony WaterFlow ignores an obscured recycled row and uses visible heading order and summary fields', () => {
  const a = ['东门粉面馆（南山店）', '4.1', '418条', '¥15/人', '994m'];
  const b = ['西街小馆', '4.2', '167条', '¥15/人', '656m'];
  const c = ['山城粉馆', '3.8', '98条', '¥16/人', '1.2km'];
  const hidden = stack(524, 143, [stack(524, 143, [stack(524, 143, [
    label(b[0], 358, 524, 700, 57), label('4.2', 358, 608), label('167条', 510, 608), label('¥15/人', 680, 608),
  ])])]);
  const overlay = element('Stack', 0, 524, 1216, 143, '', [label('综合', 30, 580)], { clickable: 'true' });
  const page = screen(list([hidden, row(1301, ...b), row(667, ...a), row(1901, ...c)]), overlay);
  assert.deepEqual(labels(page), [a, b, c]);
  const plan = ItemCollection.from(['提取前三家店铺的信息'], true);
  for (const { title, details } of collectionRows(page)) {
    assert.ok([title, ...details].every(node => page.controls.includes(node)));
    assert.equal(plan.save(page, title, details, [], structuredClone(page)).outcome, 'observed');
  }
  assert.ok(plan.done);
});

test('posts, loose numbers, nested menus and coupons never supply a result or its missing price', () => {
  const posts = [500, 800].map(y => stack(y, 300, [
    label('今日体验' + y, 358, y), label('作者', 358, y + 60), label('315', 358, y + 110),
    element('List', 0, y + 180, 1216, 100, '', [label('推荐菜', 358, y + 180), label('¥50', 520, y + 180)]),
  ]));
  const a = row(1100, '东市小馆', '3.7', '38条', '¥13', '293m');
  const b = row(1700, '西市小馆', '3.4', '3条', '', '393m');
  b.children.push(label('¥1', 540, 1920));
  assert.deepEqual(labels(screen(list([...posts, a, b]))), [
    ['东市小馆', '3.7', '38条', '¥13', '293m'], ['西市小馆', '3.4', '3条', '393m'],
  ]);
});

test('a native list must have repeated unambiguous titles at one depth and an objective summary', () => {
  const a = row(500, '公园书店', '4.2', '84条', '', '510m');
  const b = row(1100, '书香驿站', '4.8', '7条', '', '555m');
  const c = row(1700, '南山书店', '4.9', '2条', '', '2km');
  const single = screen(list([a]));
  const flat = screen(a, b);
  const mixed = screen(list([a, stack(1100, 600, [b])]));
  const duplicate = screen(list([a, row(1100, '公园书店', '4.3', '20条', '', '223m')]));
  const competing = screen(list([a, b]), list([c, row(2300, '海边书店', '4.6', '200条', '', '512m')]));
  const sensitive = screen(list([a, b]), element('TextInput', 0, 0, 30, 30, '', [], { password: 'true' }));
  const clipped = screen(list([a, row(2660, '靠底部', '4.6', '200条', '', '512m')]));
  for (const page of [single, flat, mixed, duplicate, competing, sensitive, clipped,
    { ...single, layout: '<broken>' }, { ...single, layout: undefined }]) assert.deepEqual(collectionRows(page), []);
});

test('price-only and rated Android rows with opaque IDs form one ranked list', () => {
  const rows = [['东门粉馆', '¥13'], ['西街小馆', '4.1'], ['南山粉馆', '4.5']];
  const card = ([name, value], i) => {
    const y = 110 + i * 200;
    return `<node package="${app}" class="android.widget.FrameLayout" bounds="[0,${y}][400,${y + 190}]">
      <node package="${app}" class="android.widget.TextView" resource-id="pkg:id/a1" text="${name}" bounds="[40,${y}][360,${y + 32}]"/>
      <node package="${app}" class="android.widget.TextView" resource-id="pkg:id/b2" text="${value}" bounds="[40,${y + 44}][160,${y + 76}]"/>
    </node>`;
  };
  const layout = `<node package="${app}" class="android.widget.ListView" bounds="[0,90][400,780]">
    ${rows.map(card).join('')}</node>`;
  const page = { app, width: 400, height: 800, layout, controls: xmlControls('android', layout, app, 400, 800) };
  assert.deepEqual(labels(page), rows);
  delete page.layout;
  assert.deepEqual(labels(page), rows);
});

test('repeated ratings and prices identify rows without becoming selector evidence', () => {
  const titles = ['东门粉面馆(南城', '西街小馆', '南山粉馆'];
  const cards = titles.map((title, index) => {
    const y = 120 + index * 200;
    const field = (value, x, dy) =>
      `<node package="${app}" class="android.widget.TextView" text="${value}" bounds="[${x},${y + dy}][${x + 130},${y + dy + 32}]"/>`;
    return `<node package="${app}" class="android.widget.FrameLayout" bounds="[0,${y}][400,${y + 185}]">
      ${field(title, 40, 0)}${field(index === 1 ? '4.3' : '4.2', 40, 45)}${field('¥15/人', 190, 45)}
    </node>`;
  });
  const layout = `<node package="${app}" class="android.widget.ListView" bounds="[0,90][400,780]">${cards.join('')}</node>`;
  const page = { app, width: 400, height: 800, layout, controls: xmlControls('android', layout, app, 400, 800) };
  assert.deepEqual(labels(page), [[titles[0]], [titles[1], '4.3'], [titles[2]]]);
});

test('an unverified title between matching rows blocks a ranked list without promoting headers or actions', () => {
  const entry = (y, name, value) => stack(y, 300, [label(name, 358, y), label(value, 358, y + 60)]);
  const first = entry(800, '东门粉馆', '4.2');
  const last = entry(1500, '西街小馆', '4.1');
  const header = entry(450, '附近热门', '推荐榜');
  const gap = entry(1150, '南山小店', '暂无评分');
  const action = entry(1150, '立即购买', '¥12');
  assert.deepEqual(labels(screen(list([header, last, first]))), [['东门粉馆', '4.2'], ['西街小馆', '4.1']]);
  for (const middle of [gap, action]) assert.deepEqual(labels(screen(list([last, first, middle]))), []);
  assert.deepEqual(labels(screen(list([first, entry(1150, '门店经理', '5-7K')]))), []);
});

test('an identical recycled wrapper preserves order and a covered summary can only link an already known row', () => {
  function card(y, title, nested = false, description = 'cell') {
    const bounds = `[0,${y}][400,${y + 190}]`;
    const wrap = (desc, inner) => `<node package="${app}" class="android.widget.FrameLayout"
      content-desc="${desc}" bounds="${bounds}">${inner}</node>`;
    const body = `<node package="${app}" class="android.widget.TextView" clickable="false"
      text="${title}" bounds="[50,${y}][350,${y + 32}]"/>
      <node package="${app}" class="android.widget.TextView" clickable="false"
      text="${y === 110 ? '4.2' : '4.3'}" bounds="[50,${y + 45}][120,${y + 75}]"/>`;
    return wrap('cell', nested ? wrap(description, body) : body);
  }
  function page(second, extra = '') {
    const layout = `<hierarchy><node package="${app}" class="android.widget.ListView" bounds="[0,90][400,780]">
      ${card(110, '南城书店')}${second}</node>${extra}</hierarchy>`;
    return { app, width: 400, height: 800, layout, controls: xmlControls('android', layout, app, 400, 800) };
  }
  const second = card(430, '西街书店', true);
  assert.deepEqual(labels(page(second)), [['南城书店', '4.2'], ['西街书店', '4.3']]);
  assert.deepEqual(labels(page(card(430, '西街书店', true, 'another'))), []);
  const obscured = page(second, `<node package="${app}" class="android.widget.FrameLayout" clickable="true"
    bounds="[0,150][400,190]"><node package="${app}" class="android.widget.TextView"
    text="筛选" bounds="[0,150][60,190]"/></node>`);
  assert.deepEqual(collectionRows(obscured), []);
  assert.deepEqual(collectionRows(obscured, '无关名称'), []);
  assert.deepEqual(collectionRows(obscured, '南城书店').map(r => [r.title.labels[0], r.details.length]),
    [['南城书店', 0], ['西街书店', 1]]);
});

test('repeated Android native cards retain card ownership even without their source XML', () => {
  const row = (y, label) => `<node package="${app}" class="android.widget.LinearLayout" bounds="[0,${y}][400,${y + 210}]">
    <node package="${app}" class="android.widget.TextView" resource-id="pkg:id/item_title" text="${label}" bounds="[20,${y}][300,${y + 32}]"/>
    <node package="${app}" class="android.widget.TextView" resource-id="pkg:id/item_price" text="$19" bounds="[20,${y + 46}][120,${y + 78}]"/>
  </node>`;
  const layout = `<node package="${app}" class="androidx.recyclerview.widget.RecyclerView" bounds="[0,90][400,780]">
    ${row(120, 'Rain Boots')}${row(340, 'Blue Sandals')}</node>`;
  const page = { app, width: 400, height: 800, layout, controls: xmlControls('android', layout, app, 400, 800) };
  const expected = [['Rain Boots', '$19'], ['Blue Sandals', '$19']];
  assert.deepEqual(labels(page), expected);
  delete page.layout;
  assert.deepEqual(labels(page), expected);
  const prices = page.controls.filter(c => c.labels[0] === '$19');
  prices[1].card = prices[0].card;
  assert.deepEqual(collectionRows(page), []);
});

test('iOS cells may use their labels as accessibility identifiers', () => {
  const cell = (y, name, price) => `<cell type="XCUIElementTypeCell" visible="true" x="0" y="${y}" width="360" height="160">
    <label type="XCUIElementTypeStaticText" visible="true" name="${name}" label="${name}" x="40" y="${y}" width="220" height="30"/>
    <label type="XCUIElementTypeStaticText" visible="true" name="${price}" label="${price}" x="40" y="${y + 44}" width="100" height="25"/>
  </cell>`;
  const layout = `<table type="XCUIElementTypeTable" visible="true" x="0" y="80" width="360" height="600">
    ${cell(100, 'Garden Hotel', '€199')}${cell(300, 'Ocean Spa', '€289')}</table>`;
  const page = { app, width: 360, height: 800, layout, controls: xmlControls('ios', layout, app, 360, 800) };
  assert.deepEqual(labels(page), [['Garden Hotel', '€199'], ['Ocean Spa', '€289']]);
});
