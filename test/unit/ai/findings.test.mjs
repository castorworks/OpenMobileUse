import assert from 'node:assert/strict';
import test from 'node:test';
import { ConversationGoals } from '../../../dist/ai/conversation/legacy-goals.js';
import { screenControls } from '../../../dist/ai/conversation/perception.js';

const app = 'com.ss.android.ugc.aweme';
const task = '打开抖音，搜索露营，找到点赞超过一万的五个不同视频，整理它们的标题和作者，然后返回桌面';

function video(title, author, likes, card) {
  return [['caption', title], ['author', author], ['like_count', likes]].flatMap(([id, text], i) =>
    text === undefined ? [] : [{
      id, role: 'android.widget.TextView', labels: [text], card,
      enabled: true, secret: false, editable: false, focused: false,
      bounds: { x: 20, y: (card?.bounds.y ?? 0) + 10 + i * 30, width: 80, height: 20 },
    }]);
}
const screen = (controls, foreground = app) =>
  ({ app: foreground, window: 'main', width: 240, height: 450, rotation: 0, controls });
const offers = (goals, view) =>
  goals.findingTargets(view, screenControls(view, undefined, undefined, task).targets);
const save = (goals, view, after = structuredClone(view)) => goals.saveFinding(view, view.controls[0], after);

test('a compound request needs the right app, search receipt, five different verified items, and Home', () => {
  const goals = new ConversationGoals(task, 'android');
  const first = screen(video('草原露营', '@甲', '1.2万'));
  assert.equal(goals.verify(screen([], 'another.app')).reason, 'APP_NOT_FOREGROUND');
  assert.equal(goals.verify(first).reason, 'SEARCH_NOT_SUBMITTED');
  assert.deepEqual(offers(goals, first), []);
  goals.observe(first, { search: '露营' });
  assert.deepEqual(goals.progress.count, { collected: 0, required: 5 });
  assert.equal(goals.verify(first).reason, 'FINDINGS_INCOMPLETE');
  assert.deepEqual(offers(goals, first), ['n1']);
  const result = save(goals, first);
  assert.equal(result.outcome, 'observed');
  assert.deepEqual(result.checks.map(c => c.selector.id), ['caption', 'author', 'like_count']);
  assert.match(result.finding, /草原露营.*@甲.*12000/);
  const repeat = screen(video('草原 露营', '@甲', '15000'));
  assert.deepEqual(offers(goals, repeat), []);
  assert.equal(save(goals, repeat).outcome, 'DUPLICATE_FINDING');
  for (let i = 0; i < 4; i++) {
    const view = screen(video('湖边露营 ' + i, '@乙', '10,001'));
    assert.equal(save(goals, view).outcome, 'observed');
  }
  assert.deepEqual(goals.progress.remaining, ['返回桌面']);
  assert.equal(goals.verify(first).reason, 'APP_NOT_FOREGROUND');
  const end = goals.verify(screen([], 'example.home'), { home: 'example.home' });
  assert.equal(end.reason, undefined);
  assert.equal(end.answer.split('\n').length, 5);
  assert.match(end.answer, /5\. 湖边露营 3.*@乙.*10001/);
});

test('an unknown qualifier, an unreadable count, an exact boundary, or an absent author cannot pass the filter', () => {
  const goals = new ConversationGoals(task, 'android');
  goals.observe(screen([]), { search: '露营' });
  for (const [author, likes] of [
    ['@小张', '一万'], ['@小张', '9999'], ['@小张', '1.0万'], ['@小张', '1.2万评论'],
    ['@小张', undefined], [undefined, '2万'], ['@小张', '12,00'], ['@小张', '点赞'],
  ]) {
    const view = screen(video('登山', author, likes));
    assert.deepEqual(offers(goals, view), []);
    assert.equal(save(goals, view).outcome, 'FINDING_UNVERIFIED');
  }
  const other = screen(video('登山', '@甲', '2万'), 'example.other');
  assert.equal(save(goals, other).outcome, 'FINDING_UNVERIFIED');
  assert.equal(goals.progress.count.collected, 0);
  for (const user of ['找到评论超过一万的五个视频', '找到近三天点赞过万的2条视频']) {
    const unknown = new ConversationGoals(user, 'android');
    const view = screen(video('登山', '@甲', '2万'));
    assert.deepEqual(offers(unknown, view), []);
    assert.equal(unknown.verify(view).reason, 'FINDINGS_INCOMPLETE');
  }
});

test('an item must still match on a second observation, including its author and visible count', () => {
  const goals = new ConversationGoals('Find 2 distinct videos with at least 10,000 likes', 'android');
  const page = screen(video('Title', '@Creator', '10K likes'));
  for (const after of [
    screen(video('Title', '@Someone', '10K likes')),
    screen(video('Else', '@Creator', '10K likes')),
    screen(video('Title', '@Creator', '9999')),
    screen(page.controls, 'example.other'), { ...page, window: 'different' },
  ]) {
    assert.equal(save(goals, page, after).outcome, 'STALE_OBSERVATION');
    assert.equal(goals.progress.count.collected, 0);
  }
  assert.equal(save(goals, page).outcome, 'observed');
  assert.match(goals.verify(page).answer, /1 of 2/);
});

test('evidence from adjacent cards cannot be mixed, even when only one title and one count are readable', () => {
  const goals = new ConversationGoals('收集两条点赞超过1万的视频', 'android');
  const card = (label, y) => ({ label, ancestor: label, bounds: { x: 10, y, width: 200, height: 100 } });
  const first = video('作品甲', '@甲', undefined, card('作品甲', 10));
  const second = video('作品乙', '@乙', '2.3万', card('作品乙', 140));
  const mixed = screen([...first, second[2]]);
  assert.deepEqual(offers(goals, mixed), []);
  const full = screen([...first, ...second]);
  assert.equal(offers(goals, full).length, 1);
  assert.equal(save(goals, full).outcome, 'FINDING_UNVERIFIED');
  const result = goals.saveFinding(full, second[0], structuredClone(full));
  assert.equal(result.outcome, 'observed');
  assert.match(result.finding, /作品乙.*@乙.*23000/);
  assert.doesNotMatch(result.finding, /甲/);
});

test('resuming restores distinct evidence for the same task only, without model notes or stale control refs', () => {
  const page = screen(video('雨天露营', '@乙', '2万'));
  const goals = new ConversationGoals(task, 'android');
  goals.observe(page, { search: '露营' });
  save(goals, page);
  const saved = JSON.parse(JSON.stringify(goals.snapshot()));
  assert.doesNotMatch(JSON.stringify(saved), /selector|bounds|caption|like_count|ref/);
  const resumed = new ConversationGoals(task, 'android', saved);
  resumed.observe(page);
  assert.deepEqual(resumed.progress.count, { collected: 1, required: 5 });
  assert.equal(save(resumed, page).outcome, 'DUPLICATE_FINDING');
  const changedTask = new ConversationGoals(task.replace('露营', '骑车'), 'android', saved);
  assert.equal(changedTask.progress.count.collected, 0);
  saved.findings.items[0].likes = 100;
  assert.equal(new ConversationGoals(task, 'android', saved).progress.count.collected, 0);
  for (const user of ['搜索五个不同视频', '不要找五条视频', '告诉我第二个视频的作者', '输入「找到五条视频」']) {
    assert.equal(new ConversationGoals(user, 'android').progress?.count, undefined, user);
  }
});
