import { createHash } from 'node:crypto';
import { copyFile, lstat, mkdir, readFile, readdir, unlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { distRoot, projectRoot, ocrData } from '../dist/paths.js';

const require = createRequire(import.meta.url);
// tsc rewrites the current modules but leaves moved/deleted files behind.
// Prune only obsolete JavaScript after a successful compile. Preserve the
// native Vision helper and never descend into directory links.
const sources = new Set(await readdir(join(projectRoot, 'src'), { recursive: true }));
async function prune(relative = '') {
  const directory = join(distRoot, relative);
  if (!(await lstat(directory)).isDirectory()) throw Error('Invalid output directory ' + directory);
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const name = join(relative, entry.name);
    if (entry.isDirectory()) await prune(name);
    else if (entry.isFile() && name.endsWith('.js') && !sources.has(name.slice(0, -3) + '.ts'))
      await unlink(join(distRoot, name));
  }
}
await prune();
for (const worker of ['iconlens_worker.py', 'ocr/rapidocr_worker.py']) {
  await copyFile(join(projectRoot, 'src', 'perception', worker), join(distRoot, 'perception', worker));
}
// Ship only the source helper. The Java runtime and HOScrcpy SDK are optional
// host dependencies, so ordinary builds do not need a JDK or a network.
const hos = join('service', 'devices', 'hos');
await mkdir(join(distRoot, hos), { recursive: true });
await copyFile(join(projectRoot, 'src', hos, 'HosPreview.java'), join(distRoot, hos, 'HosPreview.java'));
const keepAwake = join(projectRoot, 'vendor', 'anti-idle', 'classes.dex');
if (createHash('sha256').update(await readFile(keepAwake)).digest('hex') !==
    '3b7d07edeacc16f3ed92e7a384179910be1cfaff1eb63b69ba027685dc7da91c')
  throw Error('Unexpected KeepAwake checksum');
await copyFile(keepAwake, join(distRoot, 'keep-awake.dex'));
// Both npm and the macOS app ship dist. Keep the Android helper and its
// license together. Builds and device connections work offline.
const scrcpy = join(projectRoot, 'vendor', 'scrcpy');
const server = 'scrcpy-server-v5.1';
const digest = createHash('sha256').update(await readFile(join(scrcpy, server))).digest('hex');
if (digest !== '7adb82c9634e015df3b34d7eef44a2a0fde4cd2a5d302a886e438e47f15c1739')
  throw Error('Unexpected scrcpy-server checksum');
await mkdir(join(distRoot, 'scrcpy'), { recursive: true });
for (const name of [server, 'LICENSE', 'README.md'])
  await copyFile(join(scrcpy, name), join(distRoot, 'scrcpy', name));
await mkdir(ocrData, { recursive: true });
await Promise.all(['eng', 'chi_sim', 'chi_tra'].map((language) => {
  const filename = `${language}.traineddata.gz`;
  return copyFile(
    require.resolve(`@tesseract.js-data/${language}/4.0.0_best_int/${filename}`),
    join(ocrData, filename),
  );
}));
