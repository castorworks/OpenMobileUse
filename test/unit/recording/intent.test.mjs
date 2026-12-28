import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyIntent } from '../../../dist/ai/conversation/intent.js';
import { AgentTurn } from '../../../dist/ai/loop/turn.js';
import { recordingCommand, directRecording, recordingManagement } from '../../../dist/service/recording/commands.js';
import { resolveRecordingIntent } from '../../../dist/service/recording/intent.js';

const message = '打开视频号，搜索 DeepSeek，把第一个视频录制下来';
const proposal = recordingCommand(message);

test('the isolated classifier extracts a recording scope without exposing recording tools or extra calls', async () => {
  assert.deepEqual(proposal, { action: 'assess', goal: '打开视频号，搜索 DeepSeek', clause: '把第一个视频录制下来' });
  assert.equal(directRecording(proposal), false);
  assert.equal(recordingManagement(proposal), false);
  const turn = new AgentTurn(async (messages, tools, _deadline, count) => {
    assert.deepEqual(messages.map(m => m.role), ['system', 'user']);
    assert.deepEqual(JSON.parse(messages[1].content), { observationId: 'intent', request: message, recordingClause: proposal.clause });
    assert.deepEqual(tools.map(tool => tool.function.name), ['classify_intent']);
    assert.ok(tools[0].function.parameters.required.includes('recordingTarget'));
    count();
    const args = { observationId: 'intent', mode: 'operate', effects: [], recording: 'video', recordingTarget: '第一个视频' };
    return { role: 'assistant', content: null, tool_calls: [{ id: 'scope', type: 'function', function: {
      name: 'classify_intent', arguments: JSON.stringify(args),
    } }] };
  }, Date.now() + 5000, () => {});
  const intent = await classifyIntent(message, turn, proposal.clause);
  assert.equal(turn.modelCalls, 1);
  assert.deepEqual(resolveRecordingIntent(proposal, intent.recording), {
    action: 'start', goal: '打开视频号，搜索 DeepSeek，打开第一个视频并确认播放器可见',
    options: { mode: 'video', count: 1, fromStart: true, durationSeconds: 1800, audio: true },
  });
});

test('recording settings are derived from the user, including bounded duration and silent audio', () => {
  for (const [text, mode, target, seconds] of [
    ['打开视频号，搜索小猫，然后把排在最前面的视频静音录下来', 'video', '排在最前面的视频', 1800],
    ['Open Channels, search TV and silently record the first video', 'video', 'first video', 1800],
    ['进入直播间，把当前直播静音录制下来', 'live', '当前直播', 14400],
    ['打开播放器，把当前屏幕静音录制30秒', 'timed', '当前屏幕', 30],
  ]) {
    const candidate = recordingCommand(text);
    assert.equal(candidate?.action, 'assess', text);
    const command = resolveRecordingIntent(candidate, { mode, target });
    assert.equal(command?.options.mode, mode, text);
    assert.equal(command.options.audio, false);
    assert.equal(command.options.durationSeconds, seconds);
  }
});

test('a model cannot add recording, expand scope, target a different video or discard modifiers', () => {
  for (const intent of [
    undefined, { mode: 'none', target: '' }, { mode: 'live', target: '第一个视频' },
    { mode: 'video', target: '第二个视频' }, { mode: 'video', target: '视频' }, { mode: 'timed', target: '第一个视频' },
  ]) assert.equal(resolveRecordingIntent(proposal, intent), undefined);
  for (const target of ['所有视频', '第一个和第二个视频', '第一和第三条视频', '每一个视频', '多个视频', '前两条视频']) {
    const candidate = recordingCommand('打开视频号，搜索 DeepSeek，把' + target + '录制下来');
    assert.equal(resolveRecordingIntent(candidate, { mode: 'video', target }), undefined, target);
  }
  for (const text of [
    '打开视频号，搜索 DeepSeek，不要把第一个视频录下来', '打开视频号，把第一个视频录下来吗？',
    '打开视频号，搜索“把第一个视频录制下来”', '打开视频号，输入把第一个视频录制下来',
    '打开视频号，搜索把第一个视频录制下来', '打开微信，如果看到新消息就把当前屏幕录制下来',
    'Search for clips, do not record the first video', 'Open Channels and search for record the first video',
    '打开微信，发给小明「把第一个视频录制下来」', '打开相机，录制视频30秒', '录制当前视频的方法是什么',
    '打开视频号，搜索 DeepSeek，播放第一条视频', '继续',
  ]) assert.equal(recordingCommand(text), undefined, text);
});
