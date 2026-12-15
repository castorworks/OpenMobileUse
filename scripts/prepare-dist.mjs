import { copyFile, lstat, mkdir, readdir, unlink } from 'node:fs/promises';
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
await mkdir(ocrData, { recursive: true });
await Promise.all(['eng', 'chi_sim', 'chi_tra'].map((language) => {
  const filename = `${language}.traineddata.gz`;
  return copyFile(
    require.resolve(`@tesseract.js-data/${language}/4.0.0_best_int/${filename}`),
    join(ocrData, filename),
  );
}));
