import { once } from 'node:events';
import { createConnection, type Socket } from 'node:net';
import { PassThrough } from 'node:stream';
import type { Target } from '../../devices/types.js';
import type { RecordingPacket } from '../recording/types.js';
import { androidBridge, findScrcpyServer, scrcpyStream } from './android-preview.js';

// scrcpy v5.1 Streamer sends a four-byte codec ID, then 12-byte big-endian
// headers. Keep stream metadata enabled to detect a disabled audio encoder,
// get the real video size and preserve the common device clock for muxing.
async function* packets(socket: Socket, track: RecordingPacket['track']): AsyncGenerator<RecordingPacket> {
  const input = socket[Symbol.asyncIterator]();
  let rest: Buffer = Buffer.alloc(0);
  async function read(size: number) {
    const bytes = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
      if (!rest.length) {
        const next = await input.next();
        if (next.done) throw Error('RECORDING_DISCONNECTED');
        rest = next.value;
      }
      const count = rest.copy(bytes, offset);
      rest = rest.subarray(count);
      offset += count;
    }
    return bytes;
  }
  const video = track === 'video';
  const codec = (await read(4)).readUInt32BE();
  if (codec !== (video ? 0x68323634 : 0x00616163)) { // 'h264' or '\0aac', 0/1 means unavailable
    throw Error(video ? 'RECORDING_VIDEO_UNAVAILABLE' : 'RECORDING_AUDIO_UNAVAILABLE');
  }
  let dimensions: { width: number; height: number } | undefined;
  while (true) {
    const header = await read(12);
    if (header[0] & 0x80) { // Session start or encoder restart after a resize.
      const width = header.readUInt32BE(4), height = header.readUInt32BE(8);
      if (!video || !width || !height || width > 1280 || height > 1280) throw Error('RECORDING_INVALID_PACKET');
      dimensions = { width, height };
      continue;
    }
    const size = header.readUInt32BE(8);
    const ptsUs = Number(header.readBigUInt64BE() & ((1n << 61n) - 1n));
    if (!size || size > 8 * 1024 * 1024 || !Number.isSafeInteger(ptsUs) || (video && !dimensions)) {
      throw Error('RECORDING_INVALID_PACKET');
    }
    yield {
      track, data: await read(size), ptsUs, ...dimensions,
      config: !!(header[0] & 0x40), keyFrame: !!(header[0] & 0x20),
    };
  }
}

// Apply backpressure to both sockets. A pending read on a stationary display
// must not block audio, nor accumulate a promise callback per audio packet.
async function* interleave(video: Socket, port: number, signal: AbortSignal, audio: boolean): AsyncGenerator<RecordingPacket> {
  const queue = new PassThrough({ objectMode: true, highWaterMark: 2 });
  const stop = new AbortController();
  async function pump(socket: Socket, track: RecordingPacket['track']) {
    try {
      for await (const packet of packets(socket, track)) {
        if (stop.signal.aborted) return;
        if (!queue.write(packet)) await once(queue, 'drain', { signal: stop.signal });
      }
    } catch (error) {
      queue.destroy(error as Error);
    }
  }
  // Only the first connection (video) has a tunnel handshake byte.
  const sound = audio ? createConnection({ host: '127.0.0.1', port, signal }) : undefined;
  const readers = [pump(video, 'video')];
  if (sound) readers.push(pump(sound, 'audio'));
  try {
    yield* queue;
  } finally {
    stop.abort();
    queue.destroy();
    video.destroy();
    sound?.destroy();
    await Promise.all(readers);
  }
}

export async function* androidRecording(
  target: Target, signal: AbortSignal, audio: boolean, env: NodeJS.ProcessEnv = process.env,
  tools?: Parameters<typeof androidBridge>[2],
): AsyncGenerator<RecordingPacket> {
  signal.throwIfAborted();
  const server = findScrcpyServer(env);
  if (target.platform !== 'android' || server?.version !== '5.1') throw Error('RECORDING_UNSUPPORTED');
  const adb = androidBridge(target, env, tools);
  try {
    if (audio) {
      const apiLevel = Number((await adb.run(['shell', 'getprop', 'ro.build.version.sdk'], signal)).toString());
      if (!Number.isInteger(apiLevel) || apiLevel < 30) throw Error('RECORDING_AUDIO_UNAVAILABLE');
    }
    yield* scrcpyStream(adb, server, signal, [
      'control=false', 'send_stream_meta=true', 'video_codec_options=i-frame-interval=1',
      'audio=' + audio,
      ...(audio ? ['audio_source=output', 'audio_codec=aac', 'audio_codec_options=aac-profile=2', 'audio_bit_rate=128000'] : []),
    ], (video, port, launcher) => interleave(video, port, launcher, audio));
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof Error && error.message.startsWith('RECORDING_')) throw error;
    throw Error('RECORDING_DISCONNECTED', { cause: error });
  }
}
