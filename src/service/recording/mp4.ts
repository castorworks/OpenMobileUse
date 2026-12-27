import { open } from 'node:fs/promises';
import type { RecordingPacket } from './types.js';

const startCode = Buffer.from([0, 0, 1]);
const sampleRate = 48000;
const aacDuration = 1024 / sampleRate;

function nal(data: Buffer, type: number) {
  for (let index = data.indexOf(startCode); index >= 0; index = data.indexOf(startCode, index + 3)) {
    if ((data[index + 3] & 31) === type && index + 4 < data.length) return index + 3;
  }
  return -1;
}

function parameterSet(data: Buffer, type: number) {
  const start = nal(data, type);
  if (start < 0) return;
  let end = data.indexOf(startCode, start);
  if (end < 0) end = data.length;
  while (end > start && !data[end - 1]) end--;
  if (end - start > 65536) throw Error('RECORDING_VIDEO_INVALID');
  return data.subarray(start, end);
}

// MediaCodec may split SPS/PPS across config packets, or include them in
// the IDR. A single MP4 track must keep the same format throughout.
class AvcStream {
  private sps?: Buffer;
  private pps?: Buffer;
  private width?: number;
  private height?: number;
  metadata?: EncodedVideoChunkMetadata;

  // Repeat the validated parameter sets for independently decodable files,
  // even if the encoder originally supplied them inline or in two buffers.
  header(): RecordingPacket {
    if (!this.sps || !this.pps) throw Error('RECORDING_VIDEO_INVALID');
    return {
      track: 'video', config: true, keyFrame: false, ptsUs: 0, width: this.width, height: this.height,
      data: Buffer.concat([startCode, this.sps, startCode, this.pps]),
    };
  }

  picture(packet: RecordingPacket) {
    const { data, width, height } = packet;
    if (!data.length) throw Error('RECORDING_VIDEO_INVALID');
    if (!packet.config && !packet.keyFrame) return this.metadata ? packet : undefined;
    const sequence = parameterSet(data, 7), picture = parameterSet(data, 8);
    if (packet.config && !sequence && !picture) throw Error('RECORDING_VIDEO_INVALID');
    if ((this.sps && sequence && !this.sps.equals(sequence)) || (this.pps && picture && !this.pps.equals(picture)) ||
        (width && this.width && width !== this.width) || (height && this.height && height !== this.height))
      throw Error('RECORDING_FORMAT_CHANGED');
    this.sps ??= sequence;
    this.pps ??= picture;
    this.width ??= width;
    this.height ??= height;
    if (packet.config) return;
    if (this.metadata) return packet;
    if (!this.width || !this.height || !this.sps || this.sps.length < 4 || !this.pps || nal(data, 5) < 0)
      throw Error('RECORDING_VIDEO_INVALID');
    this.metadata = { decoderConfig: {
      codec: 'avc1.' + this.sps.toString('hex', 1, 4), codedWidth: this.width, codedHeight: this.height,
    } };
    // The Annex B to AVCC conversion needs an independently decodable first picture.
    if (sequence && picture) return packet;
    return { ...packet, data: Buffer.concat([startCode, this.sps, startCode, this.pps, data]) };
  }
}

export async function writeRecording(
  file: string, packets: AsyncIterable<RecordingPacket>, audio: boolean, ready: () => void,
  part?: { headers?: RecordingPacket[]; nextPtsUs?: number },
) {
  const {
    EncodedAudioPacketSource, EncodedPacket, EncodedVideoPacketSource, Mp4OutputFormat, Output, StreamTarget,
  } = await import('mediabunny');
  const video = new EncodedVideoPacketSource('avc');
  const sound = audio ? new EncodedAudioPacketSource('aac') : undefined;
  let buffered = 0, packetsSinceWrite = 0;
  const handle = await open(file, 'wx', 0o600);
  const output = new Output({
    // fMP4 writes fragments sequentially instead of holding the full sample
    // table in memory and seeking back at the end of a long recording.
    format: new Mp4OutputFormat({ fastStart: 'fragmented' }),
    target: new StreamTarget(new WritableStream({
      async write({ data }) {
        await handle.writeFile(data);
        buffered = Math.max(0, buffered - data.length);
        packetsSinceWrite = 0;
      },
    })),
  });
  const avc = new AvcStream();
  let aac: Buffer | undefined;
  let firstVideo = true, firstAudio = true;
  let origin = Infinity, began = 0, end = 0;
  let frame: RecordingPacket | undefined;
  const timestamp = (packet: RecordingPacket) => (packet.ptsUs - origin) / 1e6;

  async function flushFrame(until: number) {
    if (!frame) return;
    const start = timestamp(frame);
    const duration = until > start ? until - start : 1 / 30;
    const encoded = new EncodedPacket(frame.data, frame.keyFrame ? 'key' : 'delta', start, duration);
    await video.add(encoded, firstVideo ? avc.metadata : undefined);
    firstVideo = false;
    end = Math.max(end, start + duration);
  }

  async function add(packet: RecordingPacket) {
    const start = timestamp(packet);
    if (packet.track === 'video') {
      await flushFrame(start);
      frame = packet;
    } else if (sound && aac) {
      const encoded = new EncodedPacket(packet.data, 'key', start, aacDuration);
      await sound.add(encoded, firstAudio ? { decoderConfig: {
        codec: 'mp4a.40.2', sampleRate, numberOfChannels: 2, description: new Uint8Array(aac),
      } } : undefined);
      firstAudio = false;
      end = Math.max(end, start + aacDuration);
    }
  }

  try {
    output.addVideoTrack(video);
    if (sound) output.addAudioTrack(sound);
    await output.start();
    const pending: RecordingPacket[] = [];
    let haveAudio = false;
    for await (let packet of packets) {
      const { track, data } = packet;
      if (track === 'audio' && !audio) continue;
      if (track === 'video') {
        const picture = avc.picture(packet);
        if (!picture) continue;
        packet = picture;
      } else {
        if (packet.config) {
          // scrcpy delivers AAC-LC at 48 kHz stereo, with a separate AudioSpecificConfig.
          if (data.length < 2 || data.readUInt16BE() !== 0x1190) throw Error('RECORDING_AUDIO_INVALID');
          aac = data;
          continue;
        }
        if (!aac || !data.length) throw Error('RECORDING_AUDIO_INVALID');
        haveAudio = true;
      }
      // No key frame, or a stalled track, can prevent a fragment from
      // flushing. Bound this independently of the configured recording time.
      buffered += data.length;
      if (buffered > 32 * 1024 * 1024 || ++packetsSinceWrite > 8192) throw Error('RECORDING_STREAM_STALLED');
      if (began) {
        await add(packet);
        continue;
      }
      // The two sockets share a device clock but may arrive in either order.
      origin = Math.min(origin, packet.ptsUs);
      pending.push(packet);
      if (!avc.metadata || (audio && !haveAudio)) continue;
      for (const item of pending) await add(item);
      pending.length = 0;
      if (part) {
        part.headers = [avc.header()];
        if (aac) part.headers.push({ track: 'audio', config: true, keyFrame: false, ptsUs: 0, data: aac });
      }
      began = performance.now();
      ready();
    }
    if (!frame) throw Error(avc.metadata && audio ? 'RECORDING_AUDIO_UNAVAILABLE' : 'RECORDING_VIDEO_INVALID');
    // Keep a static picture through the next segment's first video PTS.
    // For the last file there is no next picture, so use elapsed time.
    await flushFrame(part?.nextPtsUs !== undefined
      ? (part.nextPtsUs - origin) / 1e6
      : Math.max(end, (performance.now() - began) / 1000, timestamp(frame) + 1 / 30));
    await output.finalize();
    await handle.sync();
    return { durationMs: Math.round(end * 1000) };
  } catch (error) {
    await output.cancel().catch(() => {});
    throw error;
  } finally {
    await handle.close();
  }
}
