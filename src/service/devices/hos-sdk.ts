import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { hasHosSdk, hosSdkPath, hosSdkSize as size } from './hos-toolchain.js';

export { hasHosSdk };

const url = 'https://gitcode.com/OpenHarmonyToolkitsPlaza/HOScrcpy/releases/download/v1.0.18-beta/hosScrcpy-1.0.20-beta.jar';
const sha256 = 'aec675b7bc0cf2594cea3b02756d07d6199622a18dc4cfdbdab8f9446863064e';

// Only the explicit setup action downloads software. Never load a partial
// download, accept a caller-supplied URL, or overwrite a custom SDK path.
export async function installHosSdk() {
  if (hasHosSdk()) return;
  if (process.env.HOSCRCPY_JAR) throw Error('INVALID_HOSCRCPY_JAR');
  const response = await fetch(url, { signal: AbortSignal.timeout(90_000) });
  if (!response.ok || !response.body || !response.url.startsWith('https://')) {
    await response.body?.cancel();
    throw Error('HOSCRCPY_DOWNLOAD_FAILED');
  }
  const bytes = Buffer.allocUnsafe(size);
  let offset = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (offset + value.length > size) throw Error('INVALID_HOSCRCPY_JAR');
      bytes.set(value, offset);
      offset += value.length;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  if (offset !== size || createHash('sha256').update(bytes).digest('hex') !== sha256)
    throw Error('INVALID_HOSCRCPY_JAR');
  const temp = hosSdkPath + '.' + randomUUID();
  await mkdir(dirname(temp), { recursive: true, mode: 0o700 });
  try {
    await writeFile(temp, bytes, { flag: 'wx', mode: 0o600 });
    await rename(temp, hosSdkPath);
  } finally {
    await rm(temp, { force: true });
  }
}
