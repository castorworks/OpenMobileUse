import assert from 'node:assert/strict';
import test from 'node:test';
import { ConversationGoals, conversationSearch } from '../../../dist/ai/conversation/legacy-goals.js';
import { ItemCollection, reviewBody } from '../../../dist/ai/conversation/item-collection.js';

const app = 'example.results';
const task = '打开大众点评，搜羊肉粉，把前五的店铺信息以及评论提取出来';
const node = (label, i, id = 'viewid-' + i) => ({
  role: 'Text', labels: [label], id, enabled: true, secret: false, focused: false, editable: false,
  bounds: { x: 30, y: 40 + 40 * i, width: 120, height: 30 },
});
const screen = (...labels) => ({
  app, window: 'main', width: 400, height: 800, rotation: 0, controls: labels.map((s, i) => node(s, i)),
});
const save = (plan, view, title, details = [], reviews = [], fresh = structuredClone(view)) =>
  plan.saveItem(view, typeof title === 'string' ? title : view.controls[title],
    details.map(i => view.controls[i]), reviews.map(i => view.controls[i]), fresh);

test('a search receipt cannot be reused for another query and output style cannot waive full titles', () => {
  for (const suffix of ['返回JSON列表', '返回JSON格式']) {
    const plan = new ConversationGoals('搜索羊肉粉，获取前两家店铺名称，' + suffix, 'android');
    const view = screen('羊肉粉', '甲店（南城', '乙店');
    view.controls[0].id = 'pkg:id/search_keyword';
    plan.observe(view, { search: '羊肉粉', searchApp: app });
    const wrong = structuredClone(view);
    wrong.controls[0].labels = ['牛肉粉'];
    assert.equal(save(plan, wrong, 1).issue, 'item_source');
    assert.equal(save(plan, view, 1, [], [], wrong).issue, 'item_source');
    assert.equal(save(plan, view, 1).outcome, 'observed');
    assert.equal(save(plan, view, 2).outcome, 'observed');
    assert.equal(plan.verify(view).reason, 'FINDINGS_INCOMPLETE');
    assert.deepEqual(plan.verifiedPrefix, []);
  }
});

test('ranked entities are independent of the search term, app and specific entity noun', () => {
  for (const [request, required, info, reviews] of [
    [task, 5, true, 1],
    ['搜咖啡并提取前五家的信息和评论', 5, true, 1],
    ['搜索咖啡，列出前五家', 5, false, 0],
    ['提取前三家商户信息，每家店至少两条评价', 3, true, 2],
    ['提取前5个的详情和评价，每个两条评论', 5, true, 2],
    ['列出前两个招聘岗位的公司和薪资', 2, true, 0],
    ['收集前四家诊所的地址和评论数', 4, true, 0],
    ['把前三款商品的评价整理出来', 3, false, 1],
    ['收集两家酒店的信息，不要评价', 2, true, 0],
    ['提取城市点评前五家酒店信息，返回城市点评', 5, true, 0],
    ['列出前五家商户的评分，然后打开评论页面', 5, true, 0],
    ['列出前三家餐馆的信息以及点评，返回桌面', 3, true, 1],
    ['Extract details of the first two hotels then open Reviews', 2, true, 0],
    ['列出三个餐馆', 3, false, 0],
    ['List the first two products and their ratings and reviews', 2, true, 1],
    ['Extract details and two reviews each for the top 3 hotels', 3, true, 2],
    ['Top five jobs with salary', 5, true, 0],
    ['Collect the top 4 listings with review counts', 4, true, 0],
  ]) {
    const collection = new ConversationGoals(request, 'android').progress?.collection;
    assert.ok(collection, request);
    assert.deepEqual([collection.required, collection.needsDetails, collection.reviewsPerItem],
      [required, info, reviews], request);
  }
  assert.equal(conversationSearch('搜咖啡并提取前五家的信息和评论').query, '咖啡');
  for (const request of ['搜索前五家店铺的评论', '输入「提取前五家酒店信息」', '不要收集前五家店的信息',
    '前五分钟的评论', '列出前五条评价', '列出前一个商品的价格', '找到五个不同视频，整理标题和作者']) {
    assert.equal(new ConversationGoals(request, 'android').progress?.collection, undefined, request);
  }
});

test('five ordered titles survive a checkpoint and acquire verified details and quotations independently', () => {
  const titles = ['阿良粉馆（东门店）', '北街小馆', '老刘羊肉粉', '晚晴小吃', '赵家砂锅'];
  const list = screen(...titles, '另一家');
  const plan = new ConversationGoals(task, 'harmony');
  assert.equal(plan.collectionProgress, undefined);
  assert.equal(save(plan, list, 0).outcome, 'FINDING_UNVERIFIED');
  assert.equal(plan.verify(list, { launch: { name: plan.collectionAppName, app } }).reason, 'SEARCH_NOT_SUBMITTED');
  plan.observe(list, { search: '羊肉粉', searchApp: app });
  assert.equal(plan.collectionProgress.required, 5);
  for (const i of [1, 2, 0, 4, 3]) assert.equal(save(plan, list, i).outcome, 'observed');
  assert.deepEqual(plan.collectionProgress.items.map(item => item.title), titles);
  assert.deepEqual(plan.collectionProgress.items[0].missing, ['details', 'reviews']);
  assert.equal(save(plan, list, 5).outcome, 'FINDING_UNVERIFIED');
  assert.equal(save(plan, screen('阿良粉馆 (东门店)'), 0).outcome, 'DUPLICATE_FINDING');
  const detail = screen('阿良粉馆 (东门店)', '4.1', '418条', '¥15/人');
  const fresh = structuredClone(detail);
  detail.controls.forEach((c, i) => { c.id = '[1910]viewid-' + i; });
  fresh.controls.forEach((c, i) => { c.id = '[1910]viewid-' + (100 + i); });
  const result = save(plan, detail, 0, [1, 2, 3], [], fresh);
  assert.equal(result.outcome, 'observed');
  assert.deepEqual(result.checks.map(c => c.selector.label), detail.controls.map(c => c.labels[0]));
  assert.deepEqual(plan.collectionProgress.items[0].missing, ['reviews']);
  assert.equal(plan.verify(list).reason, 'FINDINGS_INCOMPLETE');
  assert.deepEqual(plan.progress.count, { collected: 0, required: 5 });
  const snapshot = JSON.parse(JSON.stringify(plan.snapshot()));
  assert.doesNotMatch(JSON.stringify(snapshot), /selector|bounds|viewid|ref/);
  const resumed = new ConversationGoals(task, 'harmony', snapshot);
  resumed.observe(detail);
  assert.deepEqual(resumed.progress, plan.progress);
  const reviews = screen('全部点评', '汤头鲜美，份量也很足。');
  assert.equal(save(resumed, reviews, titles[0], [], [1]).outcome, 'observed');
  assert.equal(save(resumed, reviews, titles[0], [], [1]).outcome, 'DUPLICATE_FINDING');
  assert.deepEqual(resumed.progress.count, { collected: 1, required: 5 });
  assert.doesNotMatch(JSON.stringify(resumed.progress), /汤头|418条|¥15/);
  for (const i of [4, 3, 1, 2]) {
    const page = screen(titles[i], '人均 ' + (i + 10) + ' 元', '下次还想再来，这里的羊肉很新鲜。');
    assert.equal(save(resumed, page, 0, [1], [2]).outcome, 'observed');
  }
  const answer = resumed.verify(list);
  assert.equal(answer.reason, undefined);
  assert.equal(resumed.collectionProgress, undefined);
  assert.deepEqual(resumed.progress.count, { collected: 5, required: 5 });
  assert.deepEqual(answer.answer.split('\n').map(s => s.split(' · ')[0]), titles.map((t, i) => (i + 1) + '. ' + t));
  assert.match(answer.answer, /阿良粉馆（东门店）.*4\.1.*418条.*¥15\/人.*汤头鲜美/);
  assert.doesNotMatch(answer.answer, /待补|另一家/);
});

test('separately required fields and multiple per-item reviews cannot be replaced by a different field or duplicate', () => {
  const plan = new ConversationGoals('收集前两家酒店的评分和价格，每家两条评论', 'ios');
  const page = screen('云栖酒店', '4.8分', '￥318', '房间非常干净。', '早餐不错，下次还会来。');
  assert.equal(save(plan, page, 0, [1], [3]).outcome, 'observed');
  assert.deepEqual(plan.collectionProgress.items[0].missing, ['price', 'reviews']);
  assert.equal(save(plan, page, 0, [2], [3]).outcome, 'observed');
  assert.deepEqual(plan.collectionProgress.items[0].missing, ['reviews']);
  assert.equal(save(plan, page, 0, [], [4]).outcome, 'observed');
  assert.deepEqual(plan.collectionProgress.items[0].missing, []);
  assert.equal(plan.progress.count.collected, 1);
  const vacancies = new ConversationGoals('收集前两个岗位的公司和薪资', 'android');
  const job = screen('开发工程师', '星云科技', '25-35K');
  assert.equal(save(vacancies, job, 0, [1]).outcome, 'observed');
  assert.deepEqual(vacancies.collectionProgress.items[0].missing, ['salary']);
  assert.equal(save(vacancies, job, 0, [2]).outcome, 'observed');
  assert.equal(vacancies.progress.count.collected, 1);
});

test('review counts, tags, user names, dates, navigation and prices are not quotations', () => {
  const plan = new ConversationGoals('提取前两件商品的评论', 'android');
  for (const metric of ['418条', '用户评价（418）', '评论数 1.2万', '4.1', '人均 ¥15', '2025年3月4日',
    '精选评价', '查看全部点评', '写评论', '差评(23)', '销量500+', '美食达人', '匿名用户', '性价比高(76)',
    '筛选', '3.5k reviews', 'See all reviews', '4.6 stars', 'LV7会员', '10分钟前', '口味 4.5']) {
    assert.equal(save(plan, screen('真丝围巾', metric), 0, [], [1]).outcome, 'FINDING_UNVERIFIED', metric);
  }
  const screenName = screen('真丝围巾', '真的非常好吃');
  screenName.controls[1].id = 'userName';
  assert.equal(save(plan, screenName, 0, [], [1]).outcome, 'FINDING_UNVERIFIED');
  assert.deepEqual(plan.collectionProgress.items, []);
});

test('cross-app, cross-card, conflicting title, and stale evidence fail without mutating the collection', () => {
  const plan = new ConversationGoals(task, 'android');
  const page = screen('东门店', '¥15', '口味很棒，分量也足。');
  plan.observe(page, { launch: { name: plan.collectionAppName, app }, search: '羊肉粉', searchApp: app });
  assert.equal(save(plan, { ...page, app: 'other.app' }, 0).outcome, 'FINDING_UNVERIFIED');
  assert.equal(save(plan, page, '东门店', [1]).outcome, 'FINDING_UNVERIFIED');
  const card = (label, y) => ({ label, ancestor: label, bounds: { x: 10, y, width: 200, height: 100 } });
  const mixed = structuredClone(page);
  mixed.controls[0].card = card('东门店', 0);
  mixed.controls[1].card = card('南门店', 120);
  assert.equal(save(plan, mixed, 0, [1]).outcome, 'FINDING_UNVERIFIED');
  for (const after of [{ ...page, window: 'other' }, { ...page, app: 'another' }, { ...page, rotation: 1 },
    { ...page, width: 420 }, screen('南门店', '¥15', '口味很棒，分量也足。'),
    screen('东门店', '¥14', '口味很棒，分量也足。'), screen('东门店', '¥15', '已经换了评论。')]) {
    assert.equal(save(plan, page, 0, [1], [2], after).outcome, 'STALE_OBSERVATION');
  }
  assert.deepEqual(plan.collectionProgress.items, []);
  assert.equal(save(plan, page, 0).outcome, 'observed');
  const other = screen('南门店', '服务态度非常好。');
  other.controls[0].id = 'shop_title';
  assert.equal(save(plan, other, '东门店', [], [1]).outcome, 'FINDING_UNVERIFIED');
  assert.equal(save(plan, page, '东门', [], [2]).outcome, 'FINDING_UNVERIFIED');
  const resumed = new ConversationGoals(task, 'android', plan.snapshot());
  assert.equal(save(resumed, { ...page, app: 'another' }, 0, [1]).outcome, 'FINDING_UNVERIFIED');
  assert.deepEqual(resumed.progress, plan.progress);
  const corrupted = plan.snapshot();
  corrupted.findings.items[0].reviews.push('418条评价');
  const reset = new ConversationGoals(task, 'android', corrupted);
  assert.deepEqual(reset.findings, []);
  assert.equal(reset.verify(page).reason, 'SEARCH_NOT_SUBMITTED');
  assert.deepEqual(new ConversationGoals(task.replace('羊肉粉', '豆花'), 'android', plan.snapshot()).findings, []);
});

test('list ownership survives generated IDs and rejects a value from the next row on either observation', () => {
  const plan = new ConversationGoals('收集前两件商品的价格', 'harmony');
  const page = screen('紫砂壶', '¥120', '玻璃壶', '¥69');
  function layout(...groups) {
    return { attributes: { bundleName: app, focused: 'true', type: 'List' },
      children: groups.map(group => ({ attributes: { type: 'ListItem' },
        children: group.map(i => {
          const c = page.controls[i], { x, y, width, height } = c.bounds;
          return { attributes: { type: c.role, text: c.labels[0], id: c.id,
            bounds: '[' + x + ',' + y + '][' + (x + width) + ',' + (y + height) + ']' } };
        }),
      })),
    };
  }
  page.layout = layout([0, 1], [2, 3]);
  assert.equal(save(plan, page, 0, [3]).outcome, 'FINDING_UNVERIFIED');
  const moved = { ...page, layout: layout([0], [1, 2, 3]) };
  assert.equal(save(plan, page, 0, [1], [], moved).outcome, 'STALE_OBSERVATION');
  assert.equal(save(plan, page, 0, [1]).outcome, 'observed');
  assert.equal(save(plan, page, 2, [3]).outcome, 'observed');
  assert.deepEqual(plan.findings, ['1. 紫砂壶 · ¥120', '2. 玻璃壶 · ¥69']);
});

test('OCR-only observations still require matching review text and avoid stale selectors', () => {
  const plan = new ConversationGoals('Extract reviews for the first two hotels', 'ios');
  const page = screen('Hotel Rising Sun', 'Excellent location, friendly service.');
  for (const c of page.controls) { c.role = 'ScreenTextEvidence'; c.id = ''; }
  const changed = structuredClone(page);
  changed.controls[1].labels = ['A different review.'];
  assert.equal(save(plan, page, 0, [], [1], changed).outcome, 'STALE_OBSERVATION');
  const result = save(plan, page, 0, [], [1]);
  assert.equal(result.outcome, 'observed');
  assert.deepEqual(result.checks.map(c => c.selector.role), ['ScreenTextEvidence', 'ScreenTextEvidence']);
  assert.match(result.finding, /Review “Excellent location, friendly service.”/);
  assert.equal(plan.verify(page).reason, 'FINDINGS_INCOMPLETE');
});

const stores = ['东门小馆', '西街面馆', '南山快餐'];
function results(titles = stores) {
  const page = screen(...titles);
  page.controls.forEach((c, i) => {
    c.id = 'app:id/shop_name';
    c.card = { label: titles[i], bounds: { ...c.bounds },
      ancestor: "ancestor::*[1]/self::row[parent::list][title[@text='" + titles[i] + "']]" };
  });
  return page;
}

test('the first two named cards cannot be completed with the second and third titles', () => {
  const page = results();
  const plan = new ConversationGoals('列出前两家店铺', 'android');
  assert.equal(save(plan, page, 1).outcome, 'FINDING_UNVERIFIED');
  assert.equal(save(plan, page, 2).issue, 'item_order');
  assert.deepEqual(plan.findings, []);
  assert.equal(save(plan, page, 0).outcome, 'observed');
  const resumed = new ConversationGoals('列出前两家店铺', 'android', plan.snapshot());
  assert.equal(save(resumed, page, 2).outcome, 'FINDING_UNVERIFIED');
  assert.equal(save(resumed, page, 1).outcome, 'observed');
  assert.equal(resumed.verify(page).answer, '1. 东门小馆\n2. 西街面馆');
  const changed = new ConversationGoals('List the first two stores', 'android');
  assert.equal(save(changed, results(stores.slice(1)), 0, [], [], page).outcome, 'STALE_OBSERVATION');
  assert.deepEqual(changed.findings, []);
});

test('any N, filtered results, unrelated cards, obscured titles and flat controls do not imply a prefix', () => {
  for (const task of ['列出任意两家店铺', 'List 2 stores']) {
    const plan = new ConversationGoals(task, 'android');
    const page = results();
    assert.equal(save(plan, page, 1).outcome, 'observed', task);
    assert.equal(save(plan, page, 2).outcome, 'observed', task);
    assert.equal(plan.verify(page).reason, undefined);
  }
  for (const task of ['列出前两家营业中的店铺信息', 'List the first two stores with ratings above 4.5']) {
    const plan = new ConversationGoals(task, 'android');
    assert.equal(save(plan, results(), 1).outcome, 'observed', task);
    assert.equal(plan.progress.count.collected, 0);
  }
  const promo = results(), carousel = results(), opaque = results(), hidden = results(), flat = results();
  promo.controls[0].id = 'app:id/promo_title';
  carousel.controls[0].card.ancestor = 'ancestor::*[1]/self::row[parent::carousel]';
  opaque.controls.forEach((c, i) => { c.id = '[1910]viewid-' + i; });
  flat.controls.forEach(c => { delete c.card; });
  hidden.controls[0].clickable = false;
  hidden.controls.push({ ...node('', 0), role: 'Stack', clickable: true }, node('综合筛选', 0));
  for (const page of [promo, carousel, opaque, hidden, flat]) {
    const plan = new ConversationGoals('提取前两家店铺的信息以及评论', 'android');
    assert.equal(save(plan, page, 1).outcome, 'observed');
    assert.equal(plan.collectionProgress.items[0].title, stores[1]);
  }
});

test('prefix checks use a common native list and row type, not just a repeated title identifier', () => {
  const page = screen(...stores);
  page.controls.forEach(c => { c.id = 'shop_title'; });
  const rows = page.controls.map(c => ({ attributes: { type: 'FlowItem', id: 'shop_row' }, children: [{
    attributes: { type: 'Text', id: c.id, text: c.labels[0],
      bounds: '[30,' + c.bounds.y + '][150,' + (c.bounds.y + 30) + ']' },
  }] }));
  const list = children => ({ attributes: { type: 'WaterFlow' }, children });
  page.layout = { attributes: { bundleName: app, focused: 'true' }, children: [list(rows)] };
  const plan = new ConversationGoals('列出前两家店铺', 'harmony');
  assert.equal(save(plan, page, 1).outcome, 'FINDING_UNVERIFIED');
  page.layout.children = [list(rows.slice(0, 1)), list(rows.slice(1))];
  assert.equal(save(plan, page, 2).outcome, 'FINDING_UNVERIFIED');
  assert.equal(save(plan, page, 1).outcome, 'observed');
  assert.equal(save(plan, page, 2).outcome, 'observed');
});

test('a full details list does not suppress a review body when the model also supplies tags or more details', () => {
  const request = '提取前两家店铺的信息和评论';
  const plan = new ConversationGoals(request, 'harmony');
  const title = '楼下粉馆（西门店）';
  const details = ['4.1', '418条', '¥15/人', '口味4.2', '环境4.0', '服务4.1', '500米', '营业中'];
  const page = screen(title, ...details);
  assert.equal(save(plan, page, 0, details.map((_, i) => i + 1)).outcome, 'observed');
  const restored = new ConversationGoals(request, 'harmony', plan.snapshot());
  const body = '汤底鲜美，肉片给得足，早上吃一碗很舒服。';
  const tab = screen('评价(418)', '东门大街28号', '带图(337)', '美食达人', '口味4.2 环境4.0 服务4.1 性价比4.3', body);
  tab.controls.forEach((n, i) => { n.id = '[1910]viewid-' + i; });
  assert.equal(save(restored, tab, title, [1]).issue, 'item_limit');
  assert.equal(save(restored, tab, title, [1], [0, 2, 3, 4]).issue, 'review_body');
  const fresh = structuredClone(tab);
  fresh.controls.forEach((n, i) => { n.id = '[1910]viewid-' + (100 + i); });
  const result = save(restored, tab, title, [1], [0, 2, 3, 4, 5], fresh);
  assert.equal(result.outcome, 'observed');
  assert.deepEqual(result.checks.map(c => c.selector.label), [body]);
  assert.deepEqual(restored.snapshot().findings.items, [{ title, details, reviews: [body] }]);
  assert.equal(restored.progress.count.collected, 1);
  assert.equal(save(restored, tab, title, [], [5]).issue, 'item_duplicate');
  assert.equal(new ConversationGoals(request, 'harmony', restored.snapshot()).progress.count.collected, 1);
});

test('discarding an invalid tag cannot authorize a different card or bypass a changed reading', () => {
  const plan = new ConversationGoals('提取前两家店铺信息以及评论', 'android');
  const card = (label, y) => ({ label, ancestor: label, bounds: { x: 0, y, width: 350, height: 180 } });
  const page = screen('东门店', '地址', '评价(300)', '汤鲜肉嫩，下次还会再来。', '¥18');
  const east = card('东门店', 0), west = card('西门店', 190);
  page.controls.forEach(n => { n.card = east; });
  page.controls[1].card = west;
  assert.equal(save(plan, page, 0, [1, 4], [2, 3]).issue, 'item_source');
  page.controls[1].card = east;
  const fresh = structuredClone(page);
  fresh.controls[3].labels = ['口味一般，排队时间有点久。'];
  assert.equal(save(plan, page, 0, [1, 4], [2, 3], fresh).issue, 'item_stale');
  assert.equal(plan.findings.length, 0);
  const result = save(plan, page, 0, [1, 4], [2, 3]);
  assert.equal(result.outcome, 'observed');
  assert.deepEqual(result.checks.map(c => c.node.labels[0]), ['东门店', '¥18', '汤鲜肉嫩，下次还会再来。']);
  assert.deepEqual(plan.snapshot().findings.items[0].details, ['¥18']);
});

test('only a navigation-bound title can attach a header to a detail page with unrelated lists', () => {
  const plan = new ConversationGoals('收集前两家酒店信息和评论', 'harmony');
  const title = '星辰酒店（西站店）';
  const list = screen('白云宾馆', title);
  save(plan, list, 0);
  save(plan, list, 1);
  const detail = screen('星辰酒店 (西站店)', '房价¥218', '地址', '西站大街28号');
  detail.controls.push({ ...node('', 6), role: 'WaterFlow' });
  assert.equal(save(plan, detail, 0, [1, 2, 3]).issue, 'item_source');
  const changed = structuredClone(detail);
  changed.controls[0].labels = ['另一家酒店'];
  assert.equal(save(plan, detail, title, [1], [], changed).issue, 'item_stale');
  const result = save(plan, detail, title, [0, 1, 2, 3]);
  assert.equal(result.outcome, 'observed');
  assert.deepEqual(plan.snapshot().findings.items[1].details, ['房价¥218', '西站大街28号']);
  assert.equal(save(plan, detail, '星辰酒店', [1]).issue, 'item_title');
  detail.controls.push(node('房间很干净，下次会再来。', 4), node('白云宾馆', 5));
  assert.equal(save(plan, detail, title, [], [5]).issue, 'item_source');
  detail.controls[6].labels = [title];
  assert.equal(save(plan, detail, title, [], [5]).issue, 'item_source');
  assert.deepEqual(plan.collectionProgress.items[1].missing, ['reviews']);
});

test('a repeated unaddressable paragraph cannot mask another independently verified review', () => {
  const plan = new ConversationGoals('提取前两件商品的评价', 'harmony');
  const page = screen('靠枕', '枕芯非常柔软。', '枕芯非常柔软。', '枕套很舒服，洗后也没缩水。');
  page.controls[1].id = page.controls[2].id = '';
  const result = save(plan, page, 0, [], [1, 3]);
  assert.equal(result.outcome, 'observed');
  assert.deepEqual(result.checks.map(c => c.node.labels[0]), ['靠枕', page.controls[3].labels[0]]);
  assert.deepEqual(plan.snapshot().findings.items[0].reviews, [page.controls[3].labels[0]]);
});

test('body classification and stored evidence use the same metric and identity exclusions', () => {
  for (const value of ['418条用户点评', '带图/视频(236)', '口味4.1 环境4.5 服务4.6 性价比4.5',
    '查看所有用户的评论', 'Based on 325 reviews', '4.6 stars', '2026年5月12日']) {
    assert.equal(reviewBody(node(value, 0)), false, value);
  }
  assert.equal(reviewBody(node('早餐很新鲜，品种也多。', 0)), true);
  const plan = new ConversationGoals('提取前两件商品的信息和评论', 'android');
  const page = screen('枕芯非常舒服，值得推荐。', '亚麻枕套');
  page.controls[0].id = 'review_body';
  assert.equal(save(plan, page, 0).issue, 'item_title');
  assert.equal(save(plan, page, 1, [0]).issue, 'item_detail');
  assert.deepEqual(plan.findings, []);
});

test('automatic row handling requires an unmodified read-only request with no hidden earlier or later instruction', () => {
  const core = '把前五的店铺信息以及评论提取出来';
  const automatic = (request, parts = [core]) => ItemCollection.from(parts, true, request)?.allowAutomaticRows;
  assert.equal(automatic(task), true);
  assert.equal(automatic(core), true);
  assert.equal(automatic('请帮我搜索咖啡，然后' + core + '。'), true);
  assert.equal(automatic('Search for pillows and list the first two products and their reviews',
    ['list the first two products and their reviews']), true);
  for (const prefix of ['不要点击店铺，', '仅查看当前页，', '请先发消息，', '打开相机拍照，',
    '禁止滑动，', '先打开设置，然后搜索咖啡，再返回，', 'Do not open any detail pages, ']) {
    assert.equal(automatic(prefix + core), false, prefix);
  }
  for (const instruction of ['列出任意两家商铺', '把前五家评分高于4分的店铺信息提取出来',
    '提取前两件商品的信息和评论并做成表格', '前两家酒店信息和评论但不要点击任何店铺']) {
    assert.equal(automatic(instruction, [instruction]), false, instruction);
  }
  assert.equal(automatic(core + '，然后打开相册', [core, '打开相册']), false);
  assert.equal(automatic(undefined), false);
});
