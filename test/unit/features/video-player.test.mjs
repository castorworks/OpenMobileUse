import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { xmlControls } from '../../../dist/perception/layout/native.js';
import { readVideoPlayer, pauseVideoCenter } from '../../../dist/features/video/player.js';
import { compileScript, executeRound } from '../../../dist/automation/runner.js';
import { runConversation } from '../../../dist/ai/conversation/conversation.js';

const app = 'example.video', identity = 'android:test', signal = new AbortController().signal;
const screenshot = await sharp({ create: { width: 200, height: 400, channels: 3, background: 'orange' } }).png().toBuffer();

function frame({ label = '暂停视频，按钮', caption = '猫咪的一天', overlay = '', decoration = '', area = '[20,40][180,280]' } = {}) {
  const node = (role, bounds, fields = '', children = '') =>
    `<node class="android.${role}" package="${app}" bounds="${bounds}" displayed="true" ${fields}>${children}</node>`;
  const video = node('view.SurfaceView', area);
  const action = node('view.View', area, `content-desc="${label}" clickable="true"`);
  const title = node('widget.TextView', '[20,245][150,279]', `resource-id="example.video:id/desc" text="${caption}"`);
  const surface = node('widget.FrameLayout', area, '', video + title + action + decoration);
  const layout = '<hierarchy>' + node('widget.FrameLayout', '[0,0][200,400]', '', surface + overlay) + '</hierarchy>';
  return { app, window: 'detail', width: 200, height: 400, rotation: 0, layout,
    controls: xmlControls('android', layout, app, 200, 400), screen: { page: 'other' } };
}

const playing = frame(), paused = frame({ label: '播放视频，按钮' });
const sheet = frame({ overlay: '<node class="android.view.View" package="example.video" bounds="[0,140][200,400]" clickable="true"/>' });
const item = () => readVideoPlayer(playing).key;
test('a paused player can show its own small suggestion without authorizing a tap through it', async () => {
  const hint = '<node class="android.widget.FrameLayout" package="example.video" bounds="[65,140][135,180]" clickable="true">' +
    '<node class="android.widget.TextView" package="example.video" bounds="[70,145][130,175]" text="相关问题"/></node>';
  const stopped = frame({ decoration: hint, label: '播放视频，按钮' });
  assert.equal(readVideoPlayer(stopped)?.key, item());
  assert.equal(readVideoPlayer(frame({ decoration: hint })), undefined);
  assert.equal(readVideoPlayer(frame({ overlay: hint, label: '播放视频，按钮' })), undefined);
  const device = phone([playing, playing, stopped]);
  assert.equal((await pauseVideoCenter(device, identity, playing, item(), signal)).tapped, true);
  assert.equal(device.clicks.length, 1);
});
function phone(views) {
  let i = 0;
  const clicks = [];
  return { clicks, screenshot: async () => screenshot,
    snapshot: async () => {
      const view = views[Math.min(i++, views.length - 1)];
      if (view instanceof Error) throw view;
      return view;
    },
    perform: async step => { assert.equal(step.kind, 'tap'); assert.ok(step.point); clicks.push(step.point); } };
}

test('pause uses the visible video centre once and verifies the play action on the same work', async () => {
  const phoneDevice = phone([playing, playing, paused]);
  const result = await pauseVideoCenter(phoneDevice, identity, playing, item(), signal);
  assert.deepEqual(phoneDevice.clicks, [{ x: 100 / 199, y: 160 / 399 }]);
  assert.deepEqual(result, { tapped: true, evidence: '播放视频，按钮' });
});

test('a delayed pause survives a transient read without tapping again', async () => {
  const device = phone([playing, playing, playing, Error('OBSERVATION_TIMEOUT'), paused]);
  const result = await pauseVideoCenter(device, identity, playing, item(), signal);
  assert.deepEqual(result, { tapped: true, evidence: '播放视频，按钮' });
  assert.equal(device.clicks.length, 1);
});

test('a blocked screen stops pause verification even when the next frame looks paused', async () => {
  const device = phone([playing, Error('DEVICE_LOCKED'), paused]);
  await assert.rejects(pauseVideoCenter(device, identity, playing, item(), signal), /DEVICE_LOCKED/);
  assert.equal(device.clicks.length, 1);
});

test('an already paused player is verified without a toggle', async () => {
  const phoneDevice = phone([paused]);
  assert.deepEqual(await pauseVideoCenter(phoneDevice, identity, playing, item(), signal),
    { tapped: false, evidence: '播放视频，按钮' });
  assert.equal(phoneDevice.clicks.length, 0);
});

test('a locked phone showing a stale video frame cannot be tapped on replay', async () => {
  const device = phone([playing]);
  device.isLocked = async () => true;
  await assert.rejects(pauseVideoCenter(device, identity, playing, item(), signal), /DEVICE_LOCKED/);
  assert.equal(device.clicks.length, 0);
});

test('a sheet covering a still-visible player or a switch of work blocks dispatch', async () => {
  assert.equal(readVideoPlayer(sheet), undefined);
  const systemOverlay = frame({ overlay: '<node class="android.view.View" package="android" bounds="[0,140][200,400]"/>' });
  for (const other of [sheet, systemOverlay, frame({ caption: '同一作者的另一条视频' }), { ...playing, window: 'comment' }]) {
    const phoneDevice = phone([other]);
    await assert.rejects(pauseVideoCenter(phoneDevice, identity, playing, item(), signal), /STALE_OBSERVATION/);
    assert.equal(phoneDevice.clicks.length, 0);
  }
});

test('recorded pauses recompute the player centre on replay and skip a paused work', async () => {
  const command = { action: 'pauseVideoCenter', item: item() };
  const data = { schemaVersion: 2, platform: 'android', steps: [{ inApp: app, command }] };
  const script = await compileScript(JSON.parse(JSON.stringify(data)), 'android');
  const area = '[32,8][180,168]';
  const resized = frame({ area }), stopped = frame({ area, label: '播放视频，按钮' });
  const phoneDevice = phone([resized, resized, stopped, stopped, stopped]);
  for (let i = 0; i < 2; i++)
    assert.equal((await executeRound(phoneDevice, identity, { script }, signal, () => {})).status, 'succeeded');
  assert.deepEqual(phoneDevice.clicks, [{ x: 106 / 199, y: 88 / 399 }]);
  await assert.rejects(compileScript({ ...data, platform: 'ios' }, 'ios'), /INVALID_SCRIPT_STEP/);
  await assert.rejects(compileScript({ ...data, steps: [{ inApp: app, command: { ...command, x: 0.5 } }] }, 'android'), /INVALID_SCRIPT_STEP/);
});

async function requestCenterPause(phoneDevice, deadline) {
  let decisions = 0;
  const events = [];
  const result = await runConversation(phoneDevice, identity, 'android', [{ user: '点视频中央一次并确认暂停' }],
    async (messages, tools, _limit, count) => {
      count();
      if (!deadline) assert.equal(++decisions, 1);
      assert.ok(tools.some(t => t.function.name === 'pause_video_center'));
      const observation = JSON.parse(messages.findLast(m => m.role === 'user' && typeof m.content === 'string').content);
      return { role: 'assistant', content: null, tool_calls: [{ type: 'function', id: 'pause',
        function: { name: 'pause_video_center', arguments: JSON.stringify({ observationId: observation.observationId }) } }] };
    }, signal, async () => assert.fail('An unverified pause cannot be recorded as successful'),
    (name, status) => events.push(status), () => true,
    undefined, false, undefined, undefined, undefined, undefined, deadline);
  return { result, events };
}

test('a conversation reports an unconfirmed pause and stops after the single on-screen tap', async () => {
  const phoneDevice = phone([playing]);
  const { result, events } = await requestCenterPause(phoneDevice);
  assert.equal(result.status, 'needs_review');
  assert.equal(result.reason, 'VIDEO_PAUSE_UNCONFIRMED');
  assert.match(result.answer, /已点击视频中央一次/);
  assert.deepEqual(events, ['VIDEO_PAUSE_UNCONFIRMED']);
  assert.equal(phoneDevice.clicks.length, 1);
});

test('a screenshot with the wrong orientation is rechecked until timeout without tapping', async () => {
  const phoneDevice = phone([playing]);
  phoneDevice.screenshot = () => sharp(screenshot).rotate(90).png().toBuffer();
  const { result, events } = await requestCenterPause(phoneDevice, Date.now() + 1100);
  assert.equal(result.status, 'needs_review');
  assert.equal(result.reason, 'TIME_BUDGET');
  assert.ok(events.filter(status => status === 'SCREENSHOT_GEOMETRY_MISMATCH').length >= 2);
  assert.equal(phoneDevice.clicks.length, 0);
});

test('missing pause evidence never retries the toggle, including on recording replay', async () => {
  const script = await compileScript({ schemaVersion: 2, platform: 'android', steps: [
    { inApp: app, command: { action: 'pauseVideoCenter', item: item() } },
  ] }, 'android');
  for (const after of [frame({ label: '播放视频，按钮', caption: '下一条' }), Error('ELEMENT_NOT_FOUND')]) {
    const phoneDevice = phone([playing, playing, after, paused]);
    const result = await executeRound(phoneDevice, identity, { script }, signal, () => {});
    assert.equal(result.reason, 'VIDEO_PAUSE_UNCONFIRMED');
    assert.equal(phoneDevice.clicks.length, 1);
  }
});
