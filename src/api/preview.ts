import type { PreviewFrame } from '../service/devices/live-preview.js';

export const previewMediaType = 'application/vnd.omu.preview';
const maxPayload = 16 * 1024 * 1024;
const headerSize = 5;

// HTTP chunks can split or combine records. A zero record keeps a static
// video stream connected without forcing the phone to encode extra frames.
export function previewHeader(frame?: PreviewFrame) {
  const header = Buffer.alloc(headerSize);
  if (frame) {
    if (!frame.data.length || frame.data.length > maxPayload) throw Error('INVALID_PREVIEW_FRAME');
    header[0] = frame.format === 'jpeg' ? 1 : frame.format === 'png' ? 2 : frame.keyFrame ? 3 : 4;
    header.writeUInt32BE(frame.data.length, 1);
  }
  return header;
}

// Only clients opting into touch receive these zero-length state changes.
// They never advance the frame counter, even when the picture is static.
export function touchHeader(ready: boolean, clipboard = false) {
  return Buffer.from([!ready ? 6 : clipboard ? 7 : 5, 0, 0, 0, 0]);
}

export async function* readPreview(
  response: Response, received: () => void, touch?: (ready: boolean, clipboard: boolean) => void,
): AsyncGenerator<PreviewFrame> {
  if (response.headers.get('content-type')?.split(';')[0] !== previewMediaType || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw Error('API_INVALID_RESPONSE');
  }
  const reader = response.body.getReader();
  const header = Buffer.alloc(headerSize);
  let record: Buffer = header;
  let offset = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        if (offset || record !== header) throw Error('API_INVALID_RESPONSE');
        return;
      }
      let start = 0;
      while (start < value.length) {
        const count = Math.min(record.length - offset, value.length - start);
        record.set(value.subarray(start, start + count), offset);
        start += count;
        offset += count;
        if (offset !== record.length) continue;
        offset = 0;
        const type = header[0];
        if (record === header) {
          const size = header.readUInt32BE(1);
          if (type === 0 && size === 0) {
            received();
            continue;
          }
          if (touch && (type === 5 || type === 6 || type === 7) && !size) {
            received();
            touch(type !== 6, type === 7);
            continue;
          }
          if (type < 1 || type > 4 || !size || size > maxPayload) throw Error('API_INVALID_RESPONSE');
          // A standalone backing store avoids cloning a shared pool over IPC.
          record = Buffer.allocUnsafeSlow(size);
        } else {
          received();
          yield type < 3 ? { format: type === 1 ? 'jpeg' : 'png', data: record } :
            { format: 'h264', data: record, keyFrame: type === 3 };
          record = header;
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
