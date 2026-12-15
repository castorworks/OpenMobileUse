import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ApiError, type ApiClient, type Artifact, type Run } from '../api/client.js';

export const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

export async function artifactBytes(api: ApiClient, artifact: Artifact) {
  const response = await api.request(artifact.url, { headers: { Accept: artifact.mediaType } });
  return Buffer.from(await response.arrayBuffer());
}

export async function saveCapture(api: ApiClient, run: Run, output: string, report: object) {
  const screenshot = run.artifacts.find((artifact) => artifact.kind === 'screenshot');
  if (!screenshot || !uuid.test(run.id)) throw new ApiError('API_INVALID_RESPONSE', 200);
  await mkdir(output, { recursive: true, mode: 0o700 });
  const directory = join(output, run.id);
  const staging = await mkdtemp(join(output, '.capture-'));
  try {
    await writeFile(join(staging, 'screen.png'), await artifactBytes(api, screenshot), { mode: 0o600 });
    const layout = run.artifacts.find((artifact) => artifact.kind === 'layout');
    if (layout) {
      const name = layout.mediaType === 'application/xml' ? 'layout.xml' : 'layout.json';
      await writeFile(join(staging, name), await artifactBytes(api, layout), { mode: 0o600 });
    }
    await writeFile(join(staging, 'controls.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
    await rename(staging, directory);
    return directory;
  } finally {
    await rm(staging, { force: true, recursive: true });
  }
}
