import assert from 'node:assert/strict';
import test from 'node:test';
import { recordingCommand, resolveRecordingOptions } from '../../../dist/service/recording/commands.js';

test('screen recording instructions preserve the playback goal and explicit duration', () => {
  for (const [message, durationSeconds, audio, goal] of [
    ['请静音录屏 30 秒。', 30, false],
    ['帮我录制当前屏幕，持续 5 分钟', 300, true],
    ['打开微信视频号，进入主播的直播间，录制 2 小时', 7200, true, '打开微信视频号，进入主播的直播间'],
    ['打开视频号，录制当前直播，持续10分钟', 600, true, '打开视频号'],
    ['Please record the screen for 30 seconds.', 30, true],
    ['Open the live room, then record the screen for 30 minutes', 1800, true, 'Open the live room'],
    ['Silent screen recording for 60 seconds', 60, false],
  ]) {
    assert.deepEqual(recordingCommand(message), { action: 'start', options: { durationSeconds, audio }, goal }, message);
  }
});

test('automatic playback commands preserve the user scope and cap each job', () => {
  const live = recordingCommand('进入测试主播的直播间，静音录制当前直播，直到主播下播');
  assert.equal(live.goal, '进入测试主播的直播间');
  assert.deepEqual(live.options, { mode: 'live', durationSeconds: 14400, audio: false });
  assert.equal(recordingCommand('record the live stream until it ends').options.mode, 'live');
  assert.equal(recordingCommand('打开微信视频号，录制第一条视频').goal, '打开微信视频号，打开第一条视频并确认播放器可见');
  const latest = recordingCommand('搜索测试博主，录制最新的 3 条视频');
  assert.match(latest.goal, /核对视频列表/);
  assert.deepEqual(latest.options, { mode: 'video', count: 3, durationSeconds: 5400, audio: true, fromStart: true, sameAuthor: true });
  assert.equal(recordingCommand('静音录制当前视频直到播放结束').options.fromStart, true);
  assert.equal(recordingCommand('连续录制20条视频').options.durationSeconds, 14400);
  assert.equal(recordingCommand('打开微信，发送给朋友，录制当前视频'), undefined);
  assert.throws(() => resolveRecordingOptions(live, { mode: 'video', durationSeconds: 30, audio: false }));
});

test('a request to open Channels and save a cropped first video stays scoped to one silent item', () => {
  const job = recordingCommand('打开微信视频号，静音录制第一条视频，自动裁剪并保存');
  assert.equal(job.route, 'wechatChannels');
  assert.deepEqual(job.options, { durationSeconds: 1800, mode: 'video', fromStart: true,
    autoCrop: true, audio: false, count: 1 });
  assert.throws(() => resolveRecordingOptions(job, { durationSeconds: 60, audio: false, autoCrop: false }));
  assert.equal(recordingCommand('打开微信视频号，录制第二条视频，自动裁剪并保存')?.route, undefined);
  assert.equal(recordingCommand('打开其他播放器，录制第一条视频并自动裁剪保存').route, undefined);
  assert.equal(recordingCommand('打开微信视频号，静音录制第一条视频，自动裁剪并保存吗？'), undefined);
});

test('questions, literal data, conditional requests and unrelated recordings do not opt into capture', () => {
  for (const text of [
    '录屏5分钟可以吗？', '打开微信，如果正在直播，录屏5分钟', '禁止录屏5分钟', '打开微信，不要录屏5分钟',
    '在搜索框输入「录屏 5 分钟」', '转发给他，录屏30秒', '打开相机，录制视频30秒', '打开录音机，录制30秒',
    'Record the screen for 1 hour?', 'Do not record the screen for 5 minutes', '录制操作脚本5分钟',
  ]) assert.equal(recordingCommand(text), undefined, text);
  const explicit = { durationSeconds: 30, audio: true };
  for (const text of ['静音录屏30秒', '录屏5秒', '停止录屏', '录屏列表']) {
    assert.throws(() => resolveRecordingOptions(recordingCommand(text), explicit), /INVALID_RECORDING_OPTIONS/);
  }
});
