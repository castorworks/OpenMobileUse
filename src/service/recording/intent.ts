import type { RecordingIntent } from '../../ai/conversation/intent.js';
import type { RecordingOptions } from './types.js';

// This is a reservation, not permission to start a recorder. Only split an
// explicit, final recording instruction from the user's own navigation text.
export type RecordingCandidate = { action: 'assess'; goal: string; clause: string };

export function unsafeRecordingContext(text: string) {
  return /[？?！!。；;“”‘’「」『』"'\x60\r\n]|如果|假如|假设|除非|不要|不用|无需|不许|不准|禁止|取消|停止|暂不|别录|先别|是否|如何|怎么|能否|能不能|吗$/u.test(text)
    || /解释|示例|转述|发送|发给|回复|输入|粘贴|转发|发布|相机|录音机|脚本/u.test(text)
    || /\b(?:if|unless|not|never|without|send|paste|type|forward|reply|explain|example|how|camera|script|stop|cancel)\b/iu.test(text);
}

export function recordingCandidate(text: string): RecordingCandidate | undefined {
  if (text.length > 500 || unsafeRecordingContext(text)) return;
  const match = /^((?:打开|进入|切换到|搜索|找到|播放|open |go to |search |find |play ).{1,300})(?:[，,]|然后|并且|[并再](?=把|将|录)|\s+(?:and |then ))([^，,]{2,150})$/iu.exec(text);
  if (!match) return;
  const goal = match[1].trim().replace(/[，,]$/u, '').trim();
  const clause = match[2].trim().replace(/^(?:然后|并且|并|再|then |and )\s*/iu, '');
  if (!/^(?:(?:请|帮我|静音|无声|从头)\s*)*(?:把|将|录制|录下|录屏|(?:silent(?:ly)? |muted )?record\b)/iu.test(clause) ||
      !/(?:录制|录下|录屏|\brecord\b)/iu.test(clause) ||
      !/(?:视频|直播|画面|屏幕|录屏|\b(?:video|stream|screen)\b)/iu.test(clause)) return;
  return { action: 'assess', goal, clause };
}

// The model selects a scope and quotes a target. The host owns all options,
// the original query and the instruction appended to it. No generated prose
// may become a device instruction or change the number of recordings.
export function resolveRecordingIntent(candidate: RecordingCandidate, intent?: RecordingIntent):
    { action: 'start'; goal: string; options: RecordingOptions } | undefined {
  if (!intent || intent.mode === 'none') return;
  const { goal, clause } = candidate;
  const target = intent.target.trim();
  if (!target || !clause.includes(target) || /录制|录下|将|把|点击|打开|搜索|\b(?:record|open|tap|search)\b/iu.test(target)) return;
  const silent = /静音|无声|\b(?:silent|silently|muted)\b/iu.test(goal + ' ' + clause);
  const duration = /(\d{1,6})\s*(秒钟?|分钟|小时|seconds?|minutes?|hours?)/iu.exec(clause);
  const video = /视频$|\bvideo$/iu.test(target);
  const live = /直播(?:间)?$|\b(?:live )?stream$/iu.test(target);
  const screen = /^(?:(?:当前|手机|当前手机)?(?:的)?(?:屏幕|画面)|录屏|(?:the )?(?:current )?screen)$/iu.test(target);
  if (!video && !live && !screen) return;
  // A shorter quote must not drop an ordinal, a modifier or another task.
  const remaining = clause.replace(target, '').replace(duration?.[0] ?? '', '')
    .replace(/静音|无声|从头|请|帮我|自动裁剪|并保存(?:到本地)?|直到(?:播放|视频|直播)?结束|直到下播|\b(?:silent|silently|muted|the|for|until it ends)\b|\s/giu, '');
  if (!/^(?:把|将)?(?:录制|录下|录屏|record)(?:下来|来|保存)?$/iu.test(remaining) &&
      !(target === '录屏' && !remaining)) return;
  if (/所有|全部|多个|多条|每|各|和|与|以及|或者|还是|[、+&]|连续|批量|\b(?:next|all|both|every|each|and|or)\b/iu.test(target) ||
      /(?:前|最新)\s*[\d一二三四五六七八九十两]+|(?<![第\d])[\d二三四五六七八九十两]+\s*[个条]/u.test(target)) return;
  const audio = !silent;
  let options: RecordingOptions;
  if (intent.mode === 'timed' && duration) {
    const factor = /^(?:分钟|min)/iu.test(duration[2]) ? 60 : /^(?:小时|hour)/iu.test(duration[2]) ? 3600 : 1;
    options = { mode: 'timed', durationSeconds: Number(duration[1]) * factor, audio };
  } else if (intent.mode === 'video' && video && !duration) {
    options = { mode: 'video', durationSeconds: 1800, count: 1, fromStart: true, audio,
      ...(/自动裁剪/u.test(clause) && { autoCrop: true }) };
  } else if (intent.mode === 'live' && live && !duration) {
    options = { mode: 'live', durationSeconds: 14400, audio };
  } else return;
  if (options.mode !== 'video' && /自动裁剪/u.test(clause)) return;
  const playback = !screen && !/当前|\bcurrent\b/iu.test(target);
  const suffix = /\p{Script=Han}/u.test(clause) ? '，打开' + target + '并确认播放器可见'
    : ', open ' + target + ' and confirm the player is visible';
  return { action: 'start', goal: playback ? goal + suffix : goal, options };
}
