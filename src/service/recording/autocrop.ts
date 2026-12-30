import { execFile } from 'node:child_process';
import { chmod, constants, copyFile, link, mkdtemp, rm, rmdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { ffmpeg } from '../devices/recording-encoder.js';

type Options = { seekMs?: number; durationMs: number; audio: boolean; finder?: boolean; loop?: boolean;
  interval?: { startMs: number; endMs: number } };
type Bounds = { width: number; height: number; top: number; rail?: number };
type Sample = { time: number; pixels: Buffer; change: number; progress?: number };

const exec = promisify(execFile);
const columns = 128;
const seconds = (ms: number) => (ms / 1000).toFixed(6);
const invalid = () => Error('RECORDING_CROP_UNVERIFIED');

async function media(file: string, audio: boolean) {
  const { Input, FilePathSource, MP4 } = await import('mediabunny');
  const input = new Input({ source: new FilePathSource(file), formats: [MP4] });
  try {
    const [video, duplicate] = await input.getVideoTracks();
    const tracks = await input.getAudioTracks();
    if (!video || duplicate || await video.getCodec() !== 'avc' || tracks.length !== Number(audio) ||
        (audio && await tracks[0].getCodec() !== 'aac')) throw invalid();
    const width = await video.getCodedWidth(), height = await video.getCodedHeight();
    const durationMs = Math.round(await input.computeDuration() * 1000);
    if (width < 48 || height < 48 || width > 8192 || height > 8192 || !Number.isSafeInteger(durationMs) ||
        durationMs <= 0) throw invalid();
    return { width, height, durationMs };
  } finally { input.dispose(); }
}

function runner(signal: AbortSignal) {
  const bin = ffmpeg();
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(?:PATH|PATHEXT|SystemRoot|WINDIR|TMP|TEMP|TMPDIR|LANG|LC_ALL)$/i.test(key)));
  return async (args: string[], timeout = 30000) => {
    signal.throwIfAborted();
    try {
      return await exec(bin, ['-nostdin', '-hide_banner', '-nostats', '-n', '-xerror', '-filter_threads', '1',
        '-threads', '2', '-protocol_whitelist', 'file,pipe', ...args], {
        signal, env, encoding: 'buffer', windowsHide: true, killSignal: 'SIGKILL', timeout, maxBuffer: 24 * 1024 * 1024,
      });
    } catch (error) {
      signal.throwIfAborted();
      throw Error('RECORDING_CROP_FAILED', { cause: error });
    }
  };
}

// Preserve vertical resolution. A real video has a wide band of textured,
// changing rows. Static captions, the status bar and the moving progress
// indicator cannot by themselves identify the displayed picture.
function bounds(frames: Buffer, width: number, height: number, finder: boolean): Bounds {
  const stride = columns * height, count = frames.length / stride;
  if (count < 2 || !Number.isInteger(count)) throw invalid();
  const texture = new Uint8Array(height), motion = new Uint8Array(height);
  let rail: number | undefined, bestRail = 0;
  const step = Math.max(3, Math.round(width * .01));
  for (let y = 0; y < height; y++) {
    let railScore = 0;
    for (let frame = 0; frame < count; frame++) {
      const row = frame * stride + y * columns;
      let sum = 0, sumSq = 0, change = 0, bar = 0;
      for (let x = 8; x < columns - 8; x++) {
        const i = row + x, gray = frames[i];
        sum += gray;
        sumSq += gray * gray;
        if (frame) change += Math.abs(gray - frames[i - stride]);
        if (finder && y > height * .53 && y < height * .94 &&
            gray >= 33 && gray < 133 && frames[i - step * columns] < 33 && frames[i + step * columns] < 33) bar++;
      }
      const n = columns - 16;
      if (sumSq / n - (sum / n) ** 2 > 36) texture[y]++;
      if (frame && change > n * 2) motion[y]++;
      if (bar > n * .92) railScore += bar + sum / n;
    }
    if (railScore > count * 70 && railScore > bestRail) {
      rail = y;
      bestRail = railScore;
    }
  }
  // Only cut away letterboxing when the moving band has clear boundaries.
  // A portrait player can have controls over the picture; keep it intact.
  const gap = Math.max(4, Math.ceil(height * .018));
  let first = -1, last = -1, top = 0, bottom = 0;
  for (let y = 0; y < height; y++) {
    if (motion[y] < (count - 1) * .15 || texture[y] < count * .2) continue;
    if (first < 0 || y - last > gap) first = y;
    last = y;
    if (y - first + 1 > bottom - top) { top = first; bottom = y + 1; }
  }
  if (bottom - top < height * .06) throw invalid();
  while (top > 0 && texture[top - 1] >= count * .25) top--;
  while (bottom < height && texture[bottom] >= count * .25) bottom++;
  if (top <= gap || height - bottom <= gap || bottom - top > height * .84)
    return { width, height, top: 0, rail };
  if (bottom - top < width * .32 || bottom - top > width * 1.85 ||
      top > height * .55 || bottom < height * .28) throw invalid();
  // Scaled screens can have an odd row of blended picture and chrome.
  // Round toward the picture for chroma-aligned 4:2:0 output.
  top += top % 2;
  bottom -= bottom % 2;
  return { width, height: bottom - top, top, rail };
}

function distance(a: Buffer, b: Buffer) {
  let n = 0;
  for (let i = 0; i < a.length; i++) n += Math.abs(a[i] - b[i]);
  return n / a.length;
}

// Compare consecutive samples across a replay, excluding the clock and the
// toolbar. A single matching slide, a pause or a spinner is not an ending.
const rate = 8;
const frameBytes = 32 * 32;
export function repeatedIntro(head: Buffer, tail: Buffer, tailMs: number, seekMs: number) {
  const frame = (buf: Buffer, i: number) => buf.subarray(i * frameBytes, (i + 1) * frameBytes);
  const first = Math.max(0, Math.floor(seekMs * rate / 1000) - 8);
  const last = Math.min(first + 26, Math.floor(head.length / frameBytes) - 24);
  let best: { startMs: number; endMs: number; score: number } | undefined;
  for (let i = first; i <= last; i++) {
    for (let j = Math.max(0, i + 4 * rate - Math.round(tailMs * rate / 1000)); j + 24 <= tail.length / frameBytes; j++) {
      const start = frame(head, i);
      if (distance(start, frame(tail, j)) > 6) continue;
      let matches = 0, changes = 0, error = 0;
      for (let k = 0; k < 24; k++) {
        const f = frame(head, i + k);
        const diff = distance(f, frame(tail, j + k));
        if (diff < 6) matches++;
        if (distance(start, f) > 6) changes++;
        error += Math.min(12, diff);
      }
      if (matches < 18 || changes < 5) continue;
      const score = matches - error / 24 - (i - first) * .32;
      if (!best || score > best.score) best = { startMs: i * 125, endMs: tailMs + j * 125, score };
    }
  }
  if (!best) return;
  // Recover the earliest adjacent matched frame before the strongest match.
  while (best.startMs >= 125 && best.startMs > first * 125 && best.endMs >= tailMs + 125 &&
    distance(frame(head, best.startMs / 125 - 1), frame(tail, (best.endMs - tailMs) / 125 - 1)) <= 6) {
    best.startMs -= 125;
    best.endMs -= 125;
  }
  return { startMs: best.startMs, endMs: best.endMs };
}

export async function waitForReplay(source: string, began: number, signal: AbortSignal, check: () => Promise<void>) {
  const seekMs = performance.now() - began;
  const run = runner(signal);
  const read = async (offset: number, seconds: number) => {
    const { stdout } = await run(['-loglevel', 'error', '-ss', String(offset), '-i', resolve(source),
      '-an', '-t', String(seconds), '-vf', 'fps=8,crop=iw*0.88:ih*0.56:iw*0.06:ih*0.14,scale=32:32,format=gray',
      '-frames:v', String(seconds * rate), '-f', 'rawvideo', 'pipe:1']);
    return stdout;
  };
  let head: Buffer | undefined, offset = 0, failures = 0;
  while (true) {
    await sleep(2800, undefined, { signal });
    await check();
    try {
      if (!head) {
        const seconds = Math.ceil(seekMs / 1000) + 7;
        const bytes = await read(0, seconds);
        if (bytes.length < (seconds - 1) * rate * frameBytes) continue;
        head = bytes;
      }
      const bytes = await read(offset, 18);
      const match = repeatedIntro(head, bytes, offset * 1000, seekMs);
      if (match) return match;
      offset += Math.max(0, Math.floor(bytes.length / frameBytes / rate) - 6);
      failures = 0;
    } catch (error) {
      signal.throwIfAborted();
      // The last fMP4 fragment can be in the middle of a write.
      if (++failures >= 5) throw error;
    }
  }
}

// Compare the start and end on the device timeline, not a nominal frame
// rate. Sample just the two short windows around seek and end detection.
async function sample(run: ReturnType<typeof runner>, source: string, area: Bounds, start: number, length: number) {
  const crop = 'crop=' + area.width + ':' + area.height + ':0:' + area.top + ',scale=64:36';
  const filter = area.rail
    ? 'format=gray,split=2[a][b];[a]' + crop + '[video];[b]crop=iw:1:0:' + area.rail +
      ':exact=1,scale=64:1[bar];[video][bar]vstack=inputs=2,showinfo'
    : 'format=gray,' + crop + ',showinfo';
  const { stdout, stderr } = await run(['-ss', seconds(start), '-t', seconds(length), '-i', resolve(source),
    '-map', '0:v:0', '-an', '-vf', filter, '-frames:v', '900', '-fps_mode', 'passthrough', '-f', 'rawvideo', 'pipe:1']);
  const size = 64 * 36, stride = size + (area.rail ? 64 : 0);
  const samples: Sample[] = [];
  for (const [, pts] of stderr.toString().matchAll(/\bpts_time:\s*([-\d.e+]+)/g)) {
    const offset = samples.length * stride, pixels = stdout.subarray(offset, offset + size);
    if (pixels.length !== size) break;
    let progress: number | undefined;
    if (area.rail) {
      const rail = stdout.subarray(offset + size + 4, offset + stride - 4);
      const bright = rail.filter(x => x > 72 && x < 150).length;
      if (bright + rail.filter(x => x >= 31 && x <= 72).length >= 51) progress = bright / rail.length;
    }
    const previous = samples.at(-1);
    samples.push({ time: start + Number(pts) * 1000, pixels, progress,
      change: previous ? distance(previous.pixels, pixels) : 0 });
  }
  if (!samples.length) throw invalid();
  return samples;
}

function loopBoundary(frames: Sample[], before = Infinity) {
  let high = false, boundary: Sample | undefined;
  for (const frame of frames) {
    if (frame.time > before) break;
    if (frame.progress === undefined) continue;
    if (frame.progress > .85) high = true;
    else if (frame.progress < .15 && high) {
      boundary = frame;
      high = false;
    }
  }
  return boundary;
}

function boundary(head: Sample[], tail: Sample[], duration: number, seek?: number, loop = false) {
  let start = 0, end = duration, best = 0;
  // A wrap of the measured bright/dim track anchors the loop. The UI can
  // update a few frames before or after the decoded picture changes.
  const wrap = loopBoundary(tail);
  if (loop) {
    const first = loopBoundary(head, seek);
    if (!first || !wrap || wrap.time - first.time < 1000) throw invalid();
    seek = first.time;
    start = first.time;
  }
  if (wrap) end = wrap.time;
  if (seek !== undefined && !loop) {
    start = Math.max(0, seek - 350);
    for (const f of head) {
      const score = f.change - Math.abs(f.time - seek) / 20;
      if (score > best && f.change > 20 && Math.abs(f.time - seek) < 850) { best = score; start = f.time; }
    }
  }
  // Identify the same moving intro on both sides. Require adjacent samples
  // to agree too, to avoid matching a still logo or repeated background.
  best = 0;
  for (const [i, a] of head.entries()) {
    if (Math.abs(a.time - (seek ?? 0)) > (seek === undefined ? 350 : 1600) || (i && a.change < 10)) continue;
    for (const [j, b] of tail.entries()) {
      if (!j || b.time - a.time < 1000 || b.change < 10 || (wrap && Math.abs(b.time - wrap.time) > 750)) continue;
      const diff = distance(a.pixels, b.pixels);
      if (diff > 13) continue;
      let matching = 0, varying = 0;
      for (const ms of [90, 180, 300, 450, 650, 900]) {
        const next = head.find(f => f.time >= a.time + ms);
        if (!next) break;
        const matches = tail.filter(f => Math.abs(f.time - b.time - ms) < 80);
        if (matches.some(f => distance(f.pixels, next.pixels) < 12)) {
          matching++;
          if (distance(next.pixels, a.pixels) > 8) varying++;
        }
      }
      if (matching < 2 || !varying) continue;
      const score = matching * 10 + Math.min(a.change, b.change) - diff - Math.abs(a.time - (seek ?? 0)) / 20;
      if (score > best) {
        best = score;
        if (seek !== undefined) start = a.time;
        end = b.time;
      }
    }
  }
  // Include the first matching frame, exclude the first repeated frame.
  const startMs = Math.max(0, Math.floor(start)), endMs = Math.floor(end);
  if (endMs - startMs < 250 || endMs > duration) throw invalid();
  return { startMs, endMs };
}

export async function autoCropRecording(source: string, output: string, signal: AbortSignal, options: Options) {
  signal.throwIfAborted();
  const run = runner(signal);
  const { audio, seekMs, finder = false } = options;
  const { width, height, durationMs: duration } = await media(source, audio);
  if (Math.abs(duration - options.durationMs) > 1000 ||
      (seekMs !== undefined && (!Number.isFinite(seekMs) || seekMs < 0 || seekMs >= duration))) throw invalid();
  const at = Math.min((seekMs ?? 0) + 600, duration * .6);
  const area = options.interval ? { width, height, top: 0 } : bounds((await run([
    '-loglevel', 'error', '-ss', seconds(at), '-t', '18', '-i', resolve(source),
    '-an', '-map', '0:v:0', '-vf', 'fps=2,scale=128:ih,format=gray', '-frames:v', '20', '-f', 'rawvideo', 'pipe:1']
  )).stdout, width, height, finder);
  let startMs = 0, endMs = duration;
  if (options.interval) {
    ({ startMs, endMs } = options.interval);
    if (!(startMs >= 0 && endMs <= duration && endMs - startMs >= 1000)) throw invalid();
    // The 8 Hz match is a time window, not a frame boundary. Recheck both
    // cuts on the original PTS so the first repeated frame isn't exported.
    const cut = async (time: number) => {
      const frames = await sample(run, source, area, Math.max(0, time - 1400), 2200);
      return frames.filter(f => f.change > 16 && Math.abs(f.time - time) < 850)
        .sort((a, b) => b.change - a.change)[0];
    };
    const a = await cut(startMs), b = await cut(endMs);
    if (a && b && Math.abs((a.time - startMs) - (b.time - endMs)) < 400 &&
        distance(a.pixels, b.pixels) < 16) {
      startMs = Math.floor(a.time);
      endMs = Math.floor(b.time);
    }
  } else if (seekMs !== undefined || finder) {
    const head = await sample(run, source, area, Math.max(0, (seekMs ?? 0) - (options.loop ? 15000 : 2200)), options.loop ? 18000 : 5500);
    const tail = await sample(run, source, area, Math.max(0, duration - 15000), 15000);
    ({ startMs, endMs } = boundary(head, tail, duration, seekMs, options.loop));
  }
  const dir = await mkdtemp(join(dirname(resolve(output)), '.omu-crop-'));
  const temp = join(dir, 'clip.mp4');
  try {
    await run(['-loglevel', 'error', '-ss', seconds(startMs), '-i', resolve(source), '-t', seconds(endMs - startMs),
      '-map', '0:v:0', ...(audio ? ['-map', '0:a:0', '-c:a', 'aac', '-b:a', '128k'] : ['-an']),
      '-map_metadata', '-1', '-vf', 'crop=' + area.width + ':' + area.height + ':0:' + area.top,
      '-fps_mode', 'vfr', '-enc_time_base', '1:1000', '-pix_fmt', 'yuv420p', '-c:v', 'libx264',
      '-threads', '4', '-preset', 'veryfast', '-crf', '16', '-movflags', '+faststart', temp],
    Math.max(60000, Math.ceil(duration * 2)));
    const result = await media(temp, audio);
    if (result.width !== area.width || result.height !== area.height ||
        Math.abs(result.durationMs - (endMs - startMs)) > 500) throw invalid();
    await run(['-loglevel', 'error', '-i', temp, '-fps_mode', 'passthrough',
      '-enc_time_base', '1:1000', '-f', 'null', '-'], Math.max(30000, duration));
    signal.throwIfAborted();
    await chmod(temp, 0o600);
    await link(temp, output).catch(async error => {
      if (!['EPERM', 'ENOTSUP', 'ENOSYS', 'EOPNOTSUPP'].includes(error.code)) throw error;
      await copyFile(temp, output, constants.COPYFILE_EXCL);
    });
    return { ...result, startMs, endMs };
  } finally {
    await rm(temp, { force: true });
    await rmdir(dir);
  }
}
