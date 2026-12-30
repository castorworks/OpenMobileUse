import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const host = process.platform + '-' + process.arch;
const root = fileURLToPath(new URL('../runtime/ffmpeg/', import.meta.url));
const dir = join(root, host);
const release = 'https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1/';
const ext = process.platform === 'win32' ? '.exe' : '';
const digest = data => createHash('sha256').update(data).digest('hex');
async function install() {
  if (process.env.OMU_SKIP_FFMPEG_INSTALL === '1') return;
  const hashes = JSON.parse(await readFile(new URL('./ffmpeg-sha256.json', import.meta.url), 'utf8'));
  if (!hashes['ffmpeg-' + host + '.gz']) return;
  const sources = ['ffmpeg-' + host + '.gz', 'ffprobe-' + host + '.gz', host + '.LICENSE', host + '.README'];
  const files = ['ffmpeg' + ext, 'ffprobe' + ext, 'LICENSE', 'README'];
  await mkdir(dir, { recursive: true });
  const stage = await mkdtemp(join(root, '.install-'));
  try {
    for (const [i, name] of files.entries()) {
      const dest = join(dir, name), src = sources[i];
      if (await readFile(dest).then(bytes => digest(bytes) === hashes[src], () => false)) continue;
      const cache = process.env.OMU_FFMPEG_CACHE;
      const path = join(cache || stage, src);
      if (!cache) execFileSync('curl', ['-fsSL', '--proto', '=https', '--connect-timeout', '10', '--max-time', '200',
        '--retry', '1', '-o', path, release + src], { timeout: 415000, windowsHide: true, stdio: 'ignore' });
      const data = await readFile(path);
      const bytes = i < 2 ? gunzipSync(data, { maxOutputLength: 200000000 }) : data;
      if (digest(bytes) !== hashes[src]) throw Error('FFmpeg checksum mismatch for ' + src);
      await writeFile(join(stage, name), bytes, { mode: i < 2 ? 0o755 : 0o644 });
      await rename(join(stage, name), dest);
    }
    const run = (i, args) => execFileSync(join(dir, files[i]), args, { windowsHide: true, timeout: 15000, encoding: 'utf8' });
    if (!/\blibx264\b/.test(run(0, ['-hide_banner', '-encoders']))) throw Error('FFmpeg lacks libx264');
    await writeFile(join(dir, 'version'), [run(0, ['-version']), run(1, ['-version'])].map(s => s.split('\n')[0]).join('\n') +
      '\n' + release + '\nhttps://github.com/eugeneware/ffmpeg-static\nhttps://ffmpeg.org/releases/\n');
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
await install().catch(error => {
  if (!process.argv.includes('--optional')) throw error;
  console.warn('FFmpeg bundle unavailable:', error.message);
});
