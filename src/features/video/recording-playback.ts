import { createHash } from 'node:crypto';
import { restartPausedFinder } from './finder-progress.js';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Control, Step, StepDevice, View } from '../../devices/types.js';
import { executeStep } from '../../execution/executor.js';
import { readObservation } from '../../execution/observation.js';
import { containsPoint, guardObservation, screenAvailable, uniqueSelector } from '../../execution/step-model.js';
import { observationImage, sameVerifiedTextSurface, screenshotSize } from '../../perception/capture.js';
import { recognitionImage, statusBarFraction } from '../../perception/image/status-bar.js';
import { recognizeScreenText, type ScreenTextRecognizer } from '../../perception/ocr/text.js';
import { finderPlayer, finderTrack, rewindFinder, sameTrack, verifiedRestart, type FinderTrack } from './finder-progress.js';

type Mode = 'video' | 'live';
type Clock = { elapsed: number; total: number; percent?: true };
type Marker = { text: string; x: number; y: number; node?: Control };
const replay = /^(?:重播|重新播放|再看一次|再看一遍|replay|watch again|play again)$/iu;
const nextVideo = /^(?:下一个视频|下一条(?:视频)?|next video)$/iu;
const resume = /^(?:播放视频|继续播放(?:视频)?|play video|resume video)$/iu;
const playing = /^(?:暂停视频|pause video)$/iu;
const clean = (text: string) => text.normalize('NFKC').trim().replace(/\s+/gu, ' ')
  .replace(/(?<=\p{Script=Han}) (?=\p{Script=Han})/gu, '').replace(/,\s*(?:按钮|button)$/iu, '');
const field = (node: Control) => node.id.split('/').at(-1)!;
const usable = (node: Control) => !node.editable && !node.secret && !node.navigation &&
  !/comment|chat_|message|reply|subtitle|recommend|related|advertis/iu.test(field(node));
const caption = /^(?:caption|desc|video_(?:title|caption|description)|media_title|live_title|stream_title|author|user_name)$/i;
const central = ({ x, y }: Marker) => x >= .28 && x <= .72 && y >= .18 && y <= .77;

function seconds(value: string) {
  if (/^(?:\d{1,2}:)?\d{1,2}:[0-5]\d$/.test(value)) return value.split(':').reduce((time, part) => time * 60 + Number(part), 0);
}

function single<T>(values: T[]) {
  return values.length === 1 ? values[0] : undefined;
}

function playbackClock(markers: Marker[]): Clock | undefined {
  const clocks = new Map<string, Clock>();
  let elapsed: number | undefined, total: number | undefined;
  for (const { text, node, y } of markers) {
    const id = node && field(node);
    if (id && /^(?:current_time|elapsed|position|exo_position|video_current_time)$/i.test(id)) elapsed = seconds(text);
    if (id && /^(?:total_time|duration|exo_duration|video_duration)$/i.test(id)) total = seconds(text);
    const match = /^(?:播放进度\s*)?([\d:]+)\s*\/\s*([\d:]+)$/u.exec(text);
    if (!match || (!node && y < .5)) continue;
    const current = seconds(match[1]), end = seconds(match[2]);
    if (current !== undefined && end && current <= end) clocks.set(current + '/' + end, { elapsed: current, total: end });
  }
  if (elapsed !== undefined && total && elapsed <= total) clocks.set(elapsed + '/' + total, { elapsed, total });
  return single([...clocks.values()]);
}

function native(view: View): Marker[] {
  return view.controls.filter(usable).flatMap(node => {
    const { x, y, width, height } = node.bounds;
    return node.labels.map(label => ({ text: clean(label), node, x: (x + width / 2) / view.width, y: (y + height / 2) / view.height }));
  });
}

function button(view: View, pattern: RegExp) {
  return single(view.controls.filter(node => usable(node) && node.enabled && node.clickable !== false &&
    !caption.test(field(node)) &&
    (node.clickable || /Button$/i.test(node.role)) && node.labels.some(label => pattern.test(clean(label)))));
}

function slider(view: View) {
  return single(view.controls.filter(c => usable(c) && c.enabled && /(?:SeekBar|Slider)$/i.test(c.role) &&
    (/^(?:(?:video|player|media|exo)_?)?(?:progress|seek(?:_?bar)?|position|progress_?bar)$/i.test(field(c)) ||
      c.labels.some(label => /^(?:播放进度|视频进度|(?:video|playback) progress)$/iu.test(label))) &&
    c.bounds.width >= view.width * .5 && c.bounds.width > c.bounds.height * 3 &&
    c.bounds.x >= 0 && c.bounds.y >= 0 && c.bounds.x + c.bounds.width <= view.width &&
    c.bounds.y + c.bounds.height <= view.height));
}

function progress(view: View): Clock | undefined {
  const bar = slider(view);
  if (!bar || (!/^(?:video|player|media|exo)/i.test(field(bar)) &&
      !bar.labels.some(label => /^(?:播放进度|视频进度|(?:video|playback) progress)$/iu.test(label)))) return;
  const percent = /^(\d{1,3}(?:\.\d+)?)%$/u.exec(bar.value ?? '');
  if (percent && Number(percent[1]) <= 100) return { elapsed: Number(percent[1]), total: 100, percent: true };
}

function inspect(view: View, mode: Mode, markers: Marker[]) {
  const live = mode === 'live';
  const names = new Set<string>();
  const hosts = new Set<string>();
  const status = markers.filter(m => !m.node || !caption.test(field(m.node)));
  const ended = status.some(m => {
    if (!central(m) && !(m.node && /(?:ended|finish|replay|end_title)/i.test(field(m.node)))) return false;
    return live
      ? /^(?:(?:本场|本次|该)?直播(?:间)?已(?:经)?结束|主播已(?:经)?下播|(?:the |this )?(?:live stream|livestream|live broadcast|stream) (?:has )?ended)[.!。！]?$/iu.test(m.text)
      : replay.test(m.text) || /^(?:视频已结束|播放结束|video ended|playback ended)$/iu.test(m.text);
  });
  // A room can lose its upstream connection while ADB continues sending
  // perfect frames. Do not count this screen as a broadcast ending.
  if (live && !ended && status.some(m => central(m) &&
      /^(?:直播连接已断开|直播中断,?\s*正在重连|网络连接已断开|网络异常,?\s*正在重连|live stream disconnected|connection lost,?\s*reconnecting)[.。…]*$/iu.test(m.text)))
    throw Error('RECORDING_DISCONNECTED');
  for (const { node, text, y } of markers) {
    if (!text || text.length > 512) continue;
    const id = node ? field(node) : '';
    if (live) {
      const host = /^(.{1,80})的直播间(?:,\s*(?:正在直播|直播中))?$/u.exec(text);
      if (host && y < .4) hosts.add(host[1]);
      if (/^(?:anchor_name|host_name|live_(?:author|host|anchor))$/i.test(id)) hosts.add(text);
      if (/^(?:live_title|stream_title)$/i.test(id)) names.add(text);
    } else {
      if (/^(?:author|user_name|author_name|video_author|creator_name)$/i.test(id)) hosts.add(text);
      if (/^(?:caption|desc|video_(?:title|caption|description)|media_title)$/i.test(id)) names.add(text);
    }
  }
  const name = single([...(live && hosts.size ? hosts : names)]);
  const author = single([...hosts]);
  const key = name && createHash('sha256').update(JSON.stringify([view.app, mode, name])).digest('hex');
  const clock = live ? undefined : playbackClock(status) ?? progress(view);
  const active = live
    ? status.some(m => m.y < .4 && (/^(?:正在直播|直播中|live now|.{1,80}的直播间,\s*(?:正在直播|直播中))$/iu.test(m.text) ||
      (/^live$/iu.test(m.text) && (name || (m.node && /status|badge|indicator/i.test(field(m.node)))))))
    : !!clock || status.some(m => m.node && (playing.test(m.text) || resume.test(m.text)));
  return { view, active, ended: ended || (!live && !!button(view, replay)), clock, key, author };
}
type Sample = ReturnType<typeof inspect> & { track?: FinderTrack; looped?: boolean };

function samePage(a: View, b: View) {
  return a.app === b.app && a.window === b.window && a.windowIdentity === b.windowIdentity &&
    a.width === b.width && a.height === b.height && a.rotation === b.rotation;
}

function closeToEnd(clock: Clock) {
  return clock.elapsed >= clock.total * .7 && clock.total - clock.elapsed <= 4;
}

function atStart(sample: Sample) {
  if (sample.ended || button(sample.view, resume)) return false;
  if (sample.track) return sample.track.percent <= 4;
  const clock = sample.clock;
  return !!clock && clock.elapsed <= (clock.percent ? 0 : 1) && clock.elapsed < clock.total;
}

// A read-only observer drives stop decisions. Only separately verified native
// controls can authorize replay, seeking, or advancing a user-requested batch.
export function createPlayback(device: StepDevice, identity: string, mode: Mode, signal: AbortSignal,
  recognize: ScreenTextRecognizer = recognizeScreenText, sameAuthor = false) {
  let first: Sample | undefined, previous: Sample | undefined;
  let seekAt: number | undefined;
  let captureLoop = false;
  let inStreamTrack: FinderTrack | undefined;
  let finished = false, unreadable = 0;
  const seen = new Set<string>();
  const snapshot = async () => {
    const view = await readObservation(() => device.snapshot(), signal);
    screenAvailable(view);
    if (!view.app || (first && view.app !== first.view.app)) throw Error('RECORDING_APP_CHANGED');
    return view;
  };
  const read = async (seeking = false): Promise<Sample> => {
    const view = await snapshot();
    const markers = native(view);
    let sample: Sample = inspect(view, mode, markers);
    if (!sample.active && !sample.ended && typeof device.screenshot === 'function' && !view.focusedEditorIdentity) {
      const png = await observationImage(device, view);
      const size = screenshotSize(png, view);
      // After initial verification each new protected frame can be compared
      // with that anchor. Avoid a second slow hierarchy read on every poll.
      if (mode === 'video' && first?.track && finderPlayer(view) && sameVerifiedTextSurface(first.view, view)) {
        const track = await finderTrack(png, view);
        signal.throwIfAborted();
        if (track) {
          const match = sameTrack(first.track, track);
          if (!match && first.key === track.key) throw Error('RECORDING_PAGE_CHANGED');
          return { ...sample, key: match ? first.key : track.key, track, active: true,
            clock: { elapsed: track.percent, total: 100, percent: true } };
        }
        // A seek handle temporarily hides the rail. For subsequent reads
        // still check for a replay overlay using the normal OCR path.
        if (seeking) return sample;
      }
      const after = await snapshot();
      if (!samePage(view, after) || (view.visualFallback && !sameVerifiedTextSurface(view, after)))
        throw Error('RECORDING_PAGE_CHANGED');
      if (mode === 'video' && finderPlayer(view) && finderPlayer(after)) {
        const [a, b] = await Promise.all([finderTrack(png, view), observationImage(device, after).then(p => finderTrack(p, after))]);
        signal.throwIfAborted();
        if (a && b && sameTrack(a, b)) {
          if (first && !samePage(first.view, after)) throw Error('RECORDING_PAGE_CHANGED');
          // A loop may happen between the two independent reads.
          return { ...sample, view: after, key: b.key, active: true, track: b,
            looped: a.percent >= 96 && b.percent <= 4,
            clock: { elapsed: b.percent, total: 100, percent: true as const } };
        }
      }
      const lines = await recognize(await recognitionImage(view, png), size, signal);
      const top = statusBarFraction(view);
      signal.throwIfAborted();
      sample = inspect(view, mode, [...markers, ...lines.filter(l => l.y >= top && l.confidence >= .85 && l.confidence <= 1)
        .map(l => ({ text: clean(l.text), x: l.x, y: l.y }))]);
    }
    if (first && !sample.ended && !samePage(first.view, view)) throw Error('RECORDING_PAGE_CHANGED');
    return sample;
  };

  const act = async (sample: Sample, step: Step) => {
    const validate = guardObservation(identity, sample.view, step, screenAvailable);
    await executeStep(device, identity, step, fresh => {
      validate(fresh);
      const current = inspect(fresh, mode, native(fresh));
      if (!samePage(sample.view, fresh) || (sample.key && current.key !== sample.key) ||
          (sample.clock && current.clock?.total !== sample.clock.total)) throw Error('RECORDING_PAGE_CHANGED');
    }, signal);
  };
  const tap = async (sample: Sample, node: Control) => {
    const selector = uniqueSelector(sample.view, node, false);
    if (!selector) throw Error('RECORDING_CONTROL_AMBIGUOUS');
    await act(sample, { kind: 'tap', selector });
  };

  const start = async (sample: Sample, fromStart: boolean, willRewind = false) => {
    if (mode === 'live') {
      if (sample.ended || !sample.active) throw Error('RECORDING_LIVE_UNVERIFIED');
    } else if (fromStart && sample.track) {
      if (sample.track.percent < 1) return sample;
      const moved = await rewindFinder(device, sample.view, sample.track, await snapshot(), signal);
      seekAt = performance.now();
      for (const delay of [1250, 350, 500]) {
        await sleep(delay, undefined, { signal });
        const check = await read(true);
        if (!check.track) continue;
        if (!sameTrack(sample.track, check.track)) throw Error('RECORDING_CONTENT_CHANGED');
        if (verifiedRestart(sample.track, moved, check.track, seekAt)) return check;
        break;
      }
      throw Error('RECORDING_VIDEO_START_UNVERIFIED');
    } else if (willRewind && (button(sample.view, replay) || button(sample.view, resume))) return sample;
    else if (fromStart && (!atStart(sample) || sample.clock?.elapsed !== 0)) {
      const { view } = sample;
      const restart = button(view, replay);
      const play = button(view, resume);
      const seek = slider(view);
      let sought = false;
      if (restart) await tap(sample, restart);
      else if (play && (sample.clock?.elapsed === 0 || seek?.value === '0%')) await tap(sample, play);
      else if (seek && sample.clock) {
        const box = seek.bounds;
        const point = { x: box.x + 1, y: Math.floor(box.y + box.height / 2) };
        if (view.controls.some(c => c !== seek && (c.clickable || c.editable) && containsPoint(c.bounds, point)))
          throw Error('RECORDING_VIDEO_START_UNVERIFIED');
        await act(sample, { kind: 'tap', point: { x: point.x / (view.width - 1), y: point.y / (view.height - 1) } });
        sought = true;
      } else throw Error('RECORDING_VIDEO_START_UNVERIFIED');
      seekAt = performance.now();
      for (const delay of [100, 200, 350]) {
        await sleep(delay, undefined, { signal });
        const check = await read();
        if (!samePage(view, check.view) || (sample.key && sample.key !== check.key) ||
            (sample.clock && check.clock && sample.clock.total !== check.clock.total)) throw Error('RECORDING_PAGE_CHANGED');
        if (atStart(check)) return check;
        const paused = button(check.view, resume);
        if (sought && paused && check.clock?.elapsed === 0) {
          await tap(check, paused);
          sought = false;
        }
      }
      throw Error('RECORDING_VIDEO_START_UNVERIFIED');
    } else if (!sample.active || sample.ended || button(sample.view, resume)) throw Error('RECORDING_VIDEO_UNVERIFIED');
    return sample;
  };

  async function prepare(fromStart: boolean, willRewind = false) {
    seekAt = undefined;
    captureLoop = false;
    const current = await read();
    if (sameAuthor && (!current.author || (first && current.author !== first.author)))
      throw Error('RECORDING_AUTHOR_UNVERIFIED');
    if (first?.key && current.key !== first.key) throw Error('RECORDING_CONTENT_CHANGED');
    const sample = await start(current, fromStart, willRewind);
    if (sameAuthor && current.author !== sample.author) throw Error('RECORDING_AUTHOR_UNVERIFIED');
    first = previous = sample;
    if (sample.key) seen.add(sample.key);
    finished = false;
    unreadable = 0;
  }

  // A repeating Channels video can be captured without manipulating its
  // scrubber. Keep the encoder running across two proven wraps of the same
  // item. The cropper refines their exact timestamps from the MP4 itself.
  function beginLoop() {
    if (!first?.track || !first.key) throw Error('RECORDING_VIDEO_UNVERIFIED');
    captureLoop = true;
    seekAt = undefined;
    // Preflight screenshots predate the first encoded frame. A wrap between
    // those two points cannot be verified in the resulting MP4.
    inStreamTrack = undefined;
    previous = first;
    finished = false;
  }

  async function ended() {
    if (!first || !previous) throw Error('RECORDING_NOT_READY');
    if (finished) return true;
    const now = await read();
    const before = previous;
    if (now.active || now.ended) previous = now;
    const last = before.clock, clock = now.clock;
    const changed = first.key && now.key && first.key !== now.key;
    if (captureLoop && changed) throw Error('RECORDING_CONTENT_CHANGED');
    if (sameAuthor && now.author && first.author !== now.author && !changed)
      throw Error('RECORDING_AUTHOR_UNVERIFIED');
    if (changed && !(last && closeToEnd(last) && clock && atStart(now))) throw Error('RECORDING_CONTENT_CHANGED');
    if (!now.active && !now.ended) {
      if (++unreadable > 4) throw Error('RECORDING_PLAYBACK_LOST');
      return false;
    }
    unreadable = 0;
    if (captureLoop) {
      if (now.ended && before.ended) throw Error('RECORDING_LOOP_UNVERIFIED');
      if (!now.track || !sameTrack(first.track!, now.track)) return false;
      const prior = inStreamTrack;
      inStreamTrack = now.track;
      if (prior && prior.percent >= 88 && now.track.percent <= 12 &&
          now.track.observedAt - prior.observedAt <= 12000) {
        if (seekAt === undefined) seekAt = now.track.observedAt;
        else finished = true;
      }
      return finished;
    }
    // Pauses, buffering, a static frame and a missing progress bar never mean EOF.
    if (now.ended && before.ended && samePage(before.view, now.view)) finished = true;
    if (now.looped && first.track && now.track && sameTrack(first.track, now.track)) finished = true;
    if (before.track && now.track && sameTrack(before.track, now.track) &&
        before.track.percent >= 94 && now.track.percent <= 7 &&
        now.track.observedAt - before.track.observedAt <= 12000) finished = true;
    if (last && clock && last.percent === clock.percent && closeToEnd(last) &&
        ((last.total === clock.total && last.elapsed === last.total && clock.elapsed === clock.total) ||
         (clock.elapsed < last.elapsed && atStart(now) && (changed || last.total === clock.total)))) finished = true;
    return finished;
  }

  async function next(fromStart: boolean, willRewind = false) {
    if (!finished || mode !== 'video' || !first?.key) throw Error('RECORDING_NEXT_UNVERIFIED');
    const current = await read();
    if (!current.key || !samePage(first.view, current.view)) throw Error('RECORDING_NEXT_UNVERIFIED');
    if (current.key === first.key) {
      const node = button(current.view, nextVideo);
      if (node) await tap(current, node);
      else {
        const { view } = current;
        const feed = single(view.controls.filter(c => usable(c) && /(?:ViewPager2?|Swiper|VerticalPager)$/i.test(c.role) &&
          c.bounds.width > .85 * view.width && c.bounds.height > .75 * view.height));
        if (!feed || view.height <= view.width || view.controls.some(c => c.editable || /Dialog|Alert/i.test(c.role)))
          throw Error('RECORDING_NEXT_UNVERIFIED');
        await act(current, { kind: 'swipe', from: { x: .5, y: .7 }, to: { x: .5, y: .25 }, duration: 320 });
      }
    }
    // A player may have auto-advanced before this code runs. Require two
    // matching observations of a distinct item; never dispatch a second swipe.
    let candidate: string | undefined;
    for (const delay of [120, 200, 300, 500, 700]) {
      await sleep(delay, undefined, { signal });
      const now = await read();
      if (now.key && now.key === candidate && !seen.has(now.key) &&
          ((now.active && !now.ended) || (willRewind && button(now.view, replay)))) {
        if (sameAuthor && (!now.author || now.author !== first.author)) throw Error('RECORDING_AUTHOR_UNVERIFIED');
        first = previous = await start(now, fromStart, willRewind);
        seen.add(now.key);
        finished = false;
        unreadable = 0;
        return;
      }
      candidate = now.key;
    }
    throw Error('RECORDING_NEXT_UNVERIFIED');
  }

  const restartPaused = async () => {
    const view = await snapshot();
    if (!await restartPausedFinder(device, view, signal)) return;
    return async () => {
      const current = await snapshot();
      if (!samePage(view, current)) throw Error('RECORDING_PAGE_CHANGED');
    };
  };
  return { prepare, ended, next, beginLoop, restartPaused, capturingLoop: () => captureLoop,
    identity: () => first?.key, app: () => first?.view.app ?? '',
    seekAt: () => seekAt, finder: () => !!first?.track };
}
