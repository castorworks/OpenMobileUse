import type { PreviewFrame } from './live-preview.js';

const startCode = Buffer.from([0, 0, 1]);
const maxPacket = 8 * 1024 * 1024;

// The scrcpy server sends one MediaCodec buffer per packet. Device/codec
// metadata is disabled at startup, leaving the 12-byte timestamp/size header.
// The timestamp flags changed in v4. Inspecting the NALs also handles devices
// that repeat parameter sets in-band instead of sending separate config.
// The HOScrcpy helper sends just a length and uses a zero length for ready.
export async function* scrcpyPackets(stream: AsyncIterable<Buffer>, onHosReady?: () => void) {
  const header = Buffer.alloc(onHosReady ? 4 : 12);
  let target = header, offset = 0;
  for await (const chunk of stream) {
    let from = 0;
    while (from < chunk.length) {
      const n = chunk.copy(target, offset, from);
      from += n;
      offset += n;
      if (offset < target.length) continue;
      offset = 0;
      if (target === header) {
        const size = header.readUInt32BE(header.length - 4);
        if (!size && onHosReady) {
          onHosReady();
          continue;
        }
        if (!size || size > maxPacket) throw Error('INVALID_VIDEO_PACKET');
        target = Buffer.allocUnsafe(size);
      } else {
        yield target;
        target = header;
      }
    }
  }
  if (target !== header || offset) throw Error('INCOMPLETE_VIDEO_PACKET');
}

function* units(data: Buffer) {
  let prefix = data.indexOf(startCode);
  while (prefix !== -1) {
    const header = prefix + startCode.length;
    if (header === data.length) break;
    const next = data.indexOf(startCode, header);
    const start = prefix > 0 && data[prefix - 1] === 0 ? prefix - 1 : prefix;
    const end = next === -1 ? data.length : data[next - 1] === 0 ? next - 1 : next;
    const type = data[header] & 31;
    yield { start, end, header, type, slice: type === 1 || type === 5 };
    prefix = next;
  }
}

// screenrecord writes raw Annex B. A slice with first_mb_in_slice == 0
// (Exp-Golomb '1') starts a new picture. One picture can span many slices,
// and the start code can straddle any two ADB reads.
export async function* screenrecordPackets(stream: AsyncIterable<Buffer> & { destroy(): void }) {
  const reader = stream[Symbol.asyncIterator]();
  let rest: Buffer = Buffer.alloc(0);
  let hasSlice = false;
  try {
    let pending = reader.next();
    while (true) {
      // A stationary display may stop producing pictures indefinitely. Flush
      // its last picture after a quiet period, keeping just one pending read.
      let timer: NodeJS.Timeout | undefined;
      const read = hasSlice ? await Promise.race([
        pending, new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 100); }),
      ]).finally(() => clearTimeout(timer)) : await pending;
      if (!read || read.done) {
        if (hasSlice) yield rest;
        if (read) break;
        rest = Buffer.alloc(0);
        hasSlice = false;
        continue;
      }
      if (rest.length + read.value.length > maxPacket) throw Error('INVALID_VIDEO_PACKET');
      const data = rest.length ? Buffer.concat([rest, read.value]) : read.value;
      let offset = 0;
      hasSlice = false;
      for (const { start, header, end, slice, type } of units(data)) {
        if (slice && header + 1 >= end) break;
        if (hasSlice && (slice ? data[header + 1] & 0x80 : type >= 6 && type <= 9)) {
          yield data.subarray(offset, start);
          offset = start;
          hasSlice = false;
        }
        if (slice) hasSlice = true;
      }
      rest = data.subarray(offset);
      pending = reader.next();
    }
  } finally {
    // A quiet-screen flush can leave next() waiting on stdout when the
    // consumer closes the generator. Release that read before awaiting return.
    stream.destroy();
    await reader.return?.();
  }
}

// Every key frame must be independently decodable after a reconnect or
// rotation. Never send a delta before a complete sequence and picture header.
export async function* videoFrames(packets: AsyncIterable<Buffer>): AsyncGenerator<PreviewFrame> {
  let sps: Buffer | undefined, pps: Buffer | undefined, ready = false;
  for await (const data of packets) {
    const parts: Buffer[] = [];
    let keyFrame = false, picture = false;
    for (const { start, end, header, type, slice } of units(data)) {
      if (type === 7 || type === 8) {
        if (end - header > 65536) throw Error('INVALID_VIDEO_PACKET');
        const config = Buffer.concat([Buffer.from([0, 0, 0, 1]), data.subarray(header, end)]);
        if (type === 7) {
          sps = config;
          pps = undefined;
        } else pps = config;
        ready = false;
      } else {
        if (type === 5) keyFrame = true;
        if (slice) picture = true;
        parts.push(data.subarray(start, end));
      }
    }
    if (!picture) continue;
    if (keyFrame && sps && pps) {
      parts.unshift(sps, pps);
      ready = true;
    }
    if (ready) yield { format: 'h264', data: parts.length === 1 ? parts[0] : Buffer.concat(parts), keyFrame };
  }
}
