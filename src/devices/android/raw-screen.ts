import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { observationSignal } from '../../execution/observation.js';
import { adbPath, androidToolEnvironment } from '../../host/toolchain.js';
import { pngSize } from '../../perception/capture.js';
import type { View } from '../types.js';
import { wechatSearchWindow } from './visual-motion.js';

const exec = promisify(execFile);
const maximumBytes = 16 * 1024 * 1024;

// Only accept a tightly packed, opaque sRGB RGBA_8888 frame matching
// the live display. Older/unknown headers must use the normal PNG path.
export async function decodeAndroidFrame(bytes: Buffer, { width, height }: Pick<View, 'width' | 'height'>) {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0 ||
      bytes.length !== width * height * 4 + 16 || bytes.length > maximumBytes ||
      bytes.readUInt32LE(0) !== width || bytes.readUInt32LE(4) !== height ||
      bytes.readUInt32LE(8) !== 1 || bytes.readUInt32LE(12) !== 1) return;
  const pixels = bytes.subarray(16);
  for (let i = 3; i < pixels.length; i += 4) if (pixels[i] !== 255) return;
  const { default: sharp } = await import('sharp');
  return sharp(pixels, { raw: { width, height, channels: 4 } })
    .removeAlpha().png({ compressionLevel: 2 }).toBuffer();
}

// Complex video covers can cost seconds of PNG encoding on older phones.
// Keep the bytes in memory and encode on the host for local USB sessions.
export async function localVideoFrame(id: string, view: View, sourceTimedOut = false, execute = exec) {
  if ((!sourceTimedOut && !wechatSearchWindow(view)) || !/^[\w-]+$/.test(id) || id.startsWith('emulator-') ||
      view.width * view.height * 4 + 16 > maximumBytes) return;
  // A timed-out /source may still occupy UiAutomator2. Use the bridge's
  // PNG path on older phones without a recognized raw frame header. The
  // caller still verifies foreground, rotation, IME, lock state and pixels.
  const args = ['-s', id, 'exec-out', 'screencap'];
  if (sourceTimedOut) args.push('-p');
  const { stdout } = await execute(adbPath(), args, {
    env: androidToolEnvironment(),
    encoding: 'buffer', maxBuffer: maximumBytes, windowsHide: true, timeout: 3500, signal: observationSignal(),
  });
  if (sourceTimedOut) {
    const size = pngSize(stdout);
    if (size.width === view.width && size.height === view.height) return stdout;
    return;
  }
  return decodeAndroidFrame(stdout, view);
}
