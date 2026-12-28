import { ServiceError } from '../../storage/run-store.js';
import { recordingCandidate, unsafeRecordingContext, type RecordingCandidate } from './intent.js';
import type { RecordingOptions, ScreenRecording } from './types.js';

export type RecordingCommand =
  | { action: 'start'; options: RecordingOptions; goal?: string; route?: 'wechatChannels' }
  | RecordingCandidate
  | { action: 'stop' | 'status' | 'list' };

export function directRecording(command?: RecordingCommand) {
  return !!command && command.action !== 'assess' && !(command.action === 'start' && command.goal && !command.route);
}

export function recordingManagement(command?: RecordingCommand) {
  return !!command && command.action !== 'start' && command.action !== 'assess';
}

// The duration is an upper bound for the entire batch, including transitions.
// Navigation is a separate goal. Only the service can start the recorder.
function untilEnd(tail: string, goal?: string): RecordingCommand | undefined {
  const silent = /^(?:静音|无声|silent )/iu.test(tail);
  const autoCrop = /(?:[，,]?\s*(?:(?:然后|并|再)\s*)?(?:自动)?裁剪(?:画面|视频)?(?:并?保存(?:到本地)?)?|,?\s+and (?:automatically )?crop(?: and save)?)$/iu;
  const crop = autoCrop.test(tail);
  const text = tail.replace(/^(?:静音|无声|silent )\s*/iu, '').replace(autoCrop, '').trim();
  if (/^(?:录制(?:当前的?)?直播(?:[，,]?\s*(?:直到|到)(?:主播)?(?:下播|直播结束|结束))?|录制到下播|record (?:the )?(?:current )?live stream(?: until it ends)?)$/iu.test(text) ||
      (goal && /直播间/u.test(goal) && /^录制(?:直到|到)(?:主播)?下播$/u.test(text))) {
    if (crop) throw new ServiceError(422, 'INVALID_RECORDING_OPTIONS');
    return { action: 'start', options: { mode: 'live', durationSeconds: 14400, audio: !silent }, goal };
  }
  const batch = /^(?:连续|批量)?录制\s*(?:接下来的?\s*)?(\d{1,2})\s*条(?:短)?视频$/u.exec(text) ??
    /^record (?:the )?next (\d{1,2}) videos?$/iu.exec(text);
  const single = /^(?:从头)?录制当前的?(?:短)?视频(?:[，,]?\s*(?:直到|到)(?:播放|视频)?结束)?$|^record (?:the )?current video(?: until it ends)?$/iu.test(text);
  const first = goal && /^(?:从头)?录制(?:最新的?|第)\s*(一|\d{1,2})\s*条(?:短)?视频$/u.exec(text);
  if (!single && !batch && !first) return;
  const indexed = text.includes('录制第');
  const count = batch ? Number(batch[1]) : first && first[1] !== '一' && !indexed ? Number(first[1]) : 1;
  const channels = first && indexed && /^(?:一|1)$/.test(first[1]) &&
    /^(?:打开|进入|切换到)\s*微信(?:的)?\s*视频号(?:推荐页)?$/u.test(goal!);
  if (first) {
    const item = indexed ? '第' + first[1] + '条' : '最新一条';
    goal += '，' + (count > 1 ? '核对视频列表按发布时间从新到旧排列，' : '') + '打开' + item + '视频并确认播放器可见';
  }
  return { action: 'start', goal, ...(channels && { route: 'wechatChannels' as const }),
    options: { mode: 'video', audio: !silent, count, ...(crop && { autoCrop: true }),
    ...(first && count > 1 && { sameAuthor: true }),
    fromStart: true, durationSeconds: Math.min(14400, count * 1800) } };
}

// Only a complete user instruction can opt in. Text extracted from a page,
// a model response, a guide, or an arbitrary quoted string is never parsed.
export function recordingCommand(message: string): RecordingCommand | undefined {
  const text = message.trim().replace(/^(?:(?:请|帮我|麻烦|please\b)\s*)+/iu, '').replace(/[。！!.]$/u, '').trim();
  if (/^(?:停止录屏|结束录屏|停止屏幕录制|stop (?:the )?screen recording)$/iu.test(text)) return { action: 'stop' };
  if (/^(?:查看)?(?:当前)?录屏状态$|^screen recording status$/iu.test(text)) return { action: 'status' };
  if (/^(?:查看)?录屏列表$|^list screen recordings$/iu.test(text)) return { action: 'list' };
  const navigation = /^((?:打开|进入|切换到|搜索|open |go to ).{1,300})[，,]\s*(?:然后|并|再|then |and )?((?:开始|静音|无声|录|连续|批量|从头|start |silent |screen |record ).+)$/iu.exec(text);
  const goal = navigation?.[1].trim();
  if (goal && unsafeRecordingContext(goal)) return;
  const tail = navigation?.[2].trim() ?? text;
  const automatic = untilEnd(tail, goal);
  if (automatic) return automatic;
  const playback = goal && /视频号|直播间|播放/u.test(goal);
  const match = /^(?:(?:开始)?(静音|无声)?(?:录屏|录制(?:当前(?:的)?(?:视频|直播)|(?:当前)?(?:手机)?(?:屏幕|画面)|直播|视频)?)[，,]?\s*(?:持续|时长)?|(?:start )?(silent )?(?:screen recording|record (?:the )?(?:current )?screen)(?: for)?)\s*(\d{1,6})\s*(秒钟?|分钟|小时|seconds?|minutes?|hours?)$/iu.exec(tail);
  if (!match) return recordingCandidate(text);
  if (!playback && !/录屏|屏幕|画面|当前的?(?:直播|视频)|screen/iu.test(tail)) return;
  const factor = /^(?:分钟|min)/iu.test(match[4]) ? 60 : /^(?:小时|hour)/iu.test(match[4]) ? 3600 : 1;
  return { action: 'start', options: { durationSeconds: Number(match[3]) * factor, audio: !(match[1] || match[2]) }, goal };
}

export function resolveRecordingOptions(command: RecordingCommand | undefined, explicit?: RecordingOptions) {
  if (!command || command.action === 'assess') return explicit;
  if (!explicit) return command.action === 'start' ? command.options : undefined;
  if (command.action !== 'start' || (!command.options.mode && command.options.durationSeconds !== explicit.durationSeconds) ||
      (command.options.mode && explicit.mode && explicit.mode !== command.options.mode) ||
      (command.options.count && explicit.count && explicit.count !== command.options.count) ||
      (command.options.sameAuthor && explicit.sameAuthor === false) ||
      (command.options.autoCrop && explicit.autoCrop === false) ||
      (command.options.audio === false && explicit.audio !== false)) throw new ServiceError(422, 'INVALID_RECORDING_OPTIONS');
  return { ...command.options, ...explicit };
}

export function recordingAnswer(value: ScreenRecording, chinese: boolean) {
  if (value.reason === 'RECORDING_AUDIO_UNAVAILABLE') {
    return chinese
      ? '未能获取设备声音，录屏未启动。录制内部声音需要 Android 11 及以上。仅录画面可发送「静音录屏 ' + value.durationSeconds + ' 秒」。'
      : 'Device audio unavailable. Recording requires Android 11+ for audio. To capture video only, send “Silent screen recording for ' +
        value.durationSeconds + ' seconds”.';
  }
  const status = {
    starting: '正在准备录屏', recording: '已开始录屏', reconnecting: '正在重连直播', stopping: '正在停止录屏',
    processing: '正在裁剪录像', completed: value.autoCrop ? '已裁剪并保存视频' : '已保存录屏', failed: '录屏未完成',
  }[value.status];
  const seconds = value.durationMs === undefined ? value.durationSeconds : value.durationMs / 1000;
  const format = value.audio ? '画面和设备声音' : '仅画面';
  const files = value.parts?.length ?? 0;
  if (chinese) return status + '（' + format + '，' +
    (value.mode !== 'timed' && !value.endedAt ? '最长 ' + value.durationSeconds : seconds) + ' 秒）。录屏 ID ' + value.id +
    (value.mode === 'video' ? '，已播完 ' + value.completedVideos + '/' + value.count + ' 条' : '') +
    (files ? '，可下载 ' + files + ' 个文件' : '') + (value.reconnects ? '，重连 ' + value.reconnects + ' 次，可能有缺口' : '') +
    (value.reason ? '，原因 ' + value.reason : '');
  return 'Screen recording ' + value.status + ' (' + (value.audio ? 'with device audio' : 'video only') +
    ', ' + seconds + 's). ID ' + value.id + (files ? ', ' + files + ' files available' : '') +
    (value.reconnects ? ', ' + value.reconnects + ' reconnect attempts, possible gaps' : '') +
    (value.reason ? ' (' + value.reason + ')' : '');
}
