import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { createPlayback } from '../../../dist/features/video/recording-playback.js';
import { verifiedAndroidVisualView } from '../../../dist/perception/capture.js';

const box = { x: 25, y: 95, width: 50, height: 10 };
const control = (id, text, role = 'Text', bounds = box) => ({
  id, role, bounds, labels: [text], enabled: true, editable: false, clickable: role === 'Button',
  secret: false, focused: false,
});
const page = (...controls) => ({
  app: 'com.tencent.mm', window: 'feed', windowIdentity: '1', width: 100, height: 200, rotation: 0, controls,
});
const clock = (elapsed, title = 'First', ...controls) => page(
  control('video_title', title), control('timer', elapsed + ' / 00:20'), ...controls);
const bar = control('progress', '播放进度', 'android.widget.SeekBar', { x: 5, y: 174, width: 90, height: 8 });
const live = name => page(control('host_name', name), control('live_status', '直播中', 'Text', { ...box, y: 6 }));
const replay = control('replay', '重新播放', 'Button');
const play = control('play', '继续播放视频', 'Button');
const pager = control('pager', '', 'androidx.viewpager.widget.ViewPager', { x: 0, y: 0, width: 100, height: 200 });

function setup(initial, mode = 'video') {
  const actions = [], abort = new AbortController();
  const state = { page: initial };
  const device = {
    async snapshot() { return structuredClone(state.page); },
    async perform(step) { actions.push(step); state.page = state.onAction?.(step) ?? state.page; },
  };
  return { playback: createPlayback(device, 'android:test', mode, abort.signal), state, actions, abort, device };
}

test('natural end requires two final timestamps or a near-end loop; seeking and pauses never count', async () => {
  const { playback, state, actions } = setup(clock('00:03'));
  await playback.prepare(false);
  for (const time of ['00:04', '00:04', '00:00', '00:11', '00:14', '00:20']) {
    state.page = clock(time);
    assert.equal(await playback.ended(), false, time);
  }
  assert.equal(await playback.ended(), true);
  assert.deepEqual(actions, []);
  const loop = setup(clock('00:17'));
  await loop.playback.prepare(false);
  loop.state.page = clock('00:01');
  assert.equal(await loop.playback.ended(), true);
});

test('a native playback percentage can prove the end but a generic slider and a Live tab cannot', async () => {
  const progress = value => page({ ...bar, value });
  const { playback, state } = setup(progress('0%'));
  await playback.prepare(true);
  state.page = progress('100%');
  assert.equal(await playback.ended(), false);
  assert.equal(await playback.ended(), true);
  const generic = setup(page({ ...bar, labels: ['Volume'], value: '30%' }));
  await assert.rejects(generic.playback.prepare(false), /RECORDING_VIDEO_UNVERIFIED/);
  const tab = setup(page(control('tab', 'Live', 'Button', { ...box, y: 10 })), 'live');
  await assert.rejects(tab.playback.prepare(false), /RECORDING_LIVE_UNVERIFIED/);
});

test('rewind uses a real seek bar, then verifies the new playback clock; an uncertain seek is not repeated', async () => {
  const { playback, state, actions } = setup(clock('00:09', 'First', bar));
  await playback.prepare(false, true);
  state.onAction = () => clock('00:00', 'First', bar);
  await playback.prepare(true);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].kind, 'tap');
  assert.ok(actions[0].point.x < .1 && actions[0].point.y > .8);
  const ignored = setup(clock('00:09', 'First', bar));
  await assert.rejects(ignored.playback.prepare(true), /RECORDING_VIDEO_START_UNVERIFIED/);
  assert.equal(ignored.actions.length, 1);
  const absent = setup(clock('00:09'));
  await assert.rejects(absent.playback.prepare(true), /RECORDING_VIDEO_START_UNVERIFIED/);
  assert.equal(absent.actions.length, 0);
});

test('a paused or finished video needs a separate request to start from the beginning', async () => {
  for (const [label, time] of [[replay, '00:20'], [play, '00:00']]) {
    const { playback, state, actions } = setup(clock(time, 'First', label));
    await assert.rejects(playback.prepare(false), /RECORDING_VIDEO_UNVERIFIED/);
    await playback.prepare(false, true);
    assert.deepEqual(actions, []);
    state.onAction = () => clock('00:00');
    await playback.prepare(true);
    assert.equal(actions[0].selector.id, label.id);
    assert.equal(actions.length, 1);
  }
  const paused = setup(clock('00:12', 'First', play, bar));
  paused.state.onAction = step => step.point ? clock('00:00', 'First', play, bar) : clock('00:00');
  await paused.playback.prepare(true);
  assert.deepEqual(paused.actions.map(step => step.selector?.id), [undefined, 'play']);
});

test('a disconnected broadcast is distinct from a verified end or a comment', async () => {
  const room = setup(live('Host A'), 'live');
  await room.playback.prepare(false);
  room.state.page.controls.push(control('comment', '直播连接已断开'));
  assert.equal(await room.playback.ended(), false);
  room.state.page = page(control('live_error', '直播连接已断开'));
  await assert.rejects(room.playback.ended(), /RECORDING_DISCONNECTED/);
});

test('replay and live-end markers need consecutive confirmation, excluding comments and captions', async () => {
  const { playback, state } = setup(clock('00:12'));
  await playback.prepare(false);
  state.page = clock('00:13', 'First', replay);
  assert.equal(await playback.ended(), false);
  assert.equal(await playback.ended(), true);
  const room = setup(live('Host A'), 'live');
  await room.playback.prepare(false);
  assert.ok(room.playback.identity());
  assert.equal(room.playback.app(), 'com.tencent.mm');
  const end = page(control('ended', '直播已结束'));
  room.state.page = end;
  assert.equal(await room.playback.ended(), false);
  room.state.page = live('Host A');
  room.state.page.controls.push(control('comment', '直播已结束'), control('caption', '直播已结束'));
  assert.equal(await room.playback.ended(), false);
  assert.equal(await room.playback.ended(), false);
  room.state.page = end;
  assert.equal(await room.playback.ended(), false);
  assert.equal(await room.playback.ended(), true);
});

test('stale, locked and changed content fail before any gesture or end claim', async () => {
  const { playback, state, actions } = setup(live('Host A'), 'live');
  await playback.prepare(false);
  state.page = live('Host B');
  await assert.rejects(playback.ended(), /RECORDING_CONTENT_CHANGED/);
  state.page = { ...live('Host A'), app: 'unrelated' };
  await assert.rejects(playback.ended(), /RECORDING_APP_CHANGED/);
  state.page = { ...live('Host A'), window: 'other' };
  await assert.rejects(playback.ended(), /RECORDING_PAGE_CHANGED/);
  state.page = page({ ...control('pin', ''), secret: true });
  await assert.rejects(playback.ended(), /SENSITIVE_OR_BLOCKED_SCREEN/);
  assert.deepEqual(actions, []);
  const stale = setup(clock('00:20', 'First', replay));
  let reads = 0;
  stale.device.snapshot = async () => clock('00:20', ++reads === 1 ? 'First' : 'Second', replay);
  await assert.rejects(stale.playback.prepare(true), /RECORDING_PAGE_CHANGED/);
  assert.deepEqual(stale.actions, []);
});

test('batching verifies a new work after one guarded swipe and rejects a repeated item', async () => {
  const { playback, state, actions } = setup(clock('00:17', 'First', pager));
  await playback.prepare(false);
  const first = playback.identity();
  await assert.rejects(playback.next(false), /RECORDING_NEXT_UNVERIFIED/);
  state.page = clock('00:01', 'First', pager);
  assert.equal(await playback.ended(), true);
  state.onAction = () => clock('00:00', 'Second', pager);
  await playback.next(false, true);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].kind, 'swipe');
  assert.notEqual(first, playback.identity());
  await playback.prepare(true);
  state.page = clock('00:20', 'Second', control('next', '下一个视频', 'Button'));
  assert.equal(await playback.ended(), false);
  assert.equal(await playback.ended(), true);
  state.onAction = () => clock('00:00', 'First');
  await assert.rejects(playback.next(false), /RECORDING_NEXT_UNVERIFIED/);
  assert.equal(actions.length, 2);
  assert.equal(actions[1].selector.id, 'next');
});

test('an author-scoped batch stops on a recommendation or when the author cannot be read', async () => {
  const { device, state, abort, actions } = setup(clock('00:19'));
  const playback = createPlayback(device, 'android:test', 'video', abort.signal, undefined, true);
  await assert.rejects(playback.prepare(false), /RECORDING_AUTHOR_UNVERIFIED/);
  state.page = clock('00:19', 'First', control('author', 'A'));
  await playback.prepare(false);
  state.page = clock('00:00', 'Second', control('author', 'B'));
  assert.equal(await playback.ended(), true);
  await assert.rejects(playback.next(false), /RECORDING_AUTHOR_UNVERIFIED/);
  assert.deepEqual(actions, []);
});

test('automatic advance never dispatches a redundant swipe and cancellation interrupts reads', async () => {
  const { playback, state, actions, abort } = setup(clock('00:19'));
  await playback.prepare(false);
  state.page = clock('00:00', 'Second');
  assert.equal(await playback.ended(), true);
  await playback.next(false);
  assert.deepEqual(actions, []);
  abort.abort(Error('CANCELLED'));
  await assert.rejects(playback.ended(), /CANCELLED/);
});

test('OCR can confirm live-end on a verified visual surface but never authorizes a tap', async () => {
  const png = await sharp({ create: { width: 100, height: 200, channels: 3, background: 'white' } }).png().toBuffer();
  const line = { text: '示例的直播间，直播中', x: .4, y: .1, confidence: .95 };
  const device = {
    async snapshot() { return verifiedAndroidVisualView({ ...page(), visualEditorInactive: true }, 'screen', png); },
    screenshot: async () => png,
    perform: async () => assert.fail('OCR cannot authorize a gesture'),
  };
  const playback = createPlayback(device, 'android:test', 'live', new AbortController().signal, async () => [line]);
  await playback.prepare(false);
  assert.ok(playback.identity());
  Object.assign(line, { text: '直播已结束', confidence: .55, y: .45 });
  assert.equal(await playback.ended(), false);
  assert.equal(await playback.ended(), false);
  Object.assign(line, { confidence: .98 });
  assert.equal(await playback.ended(), false);
  assert.equal(await playback.ended(), true);
});
