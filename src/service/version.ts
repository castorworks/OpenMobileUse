import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { apiSpec, distRoot, projectRoot } from '../paths.js';

// Compute once when this process loads the service. An already running daemon
// must keep reporting its original build after the files on disk are replaced.
function fingerprint() {
  const hash = createHash('sha256');
  const modules = readdirSync(distRoot, { recursive: true, encoding: 'utf8' }).filter(name => /\.(js|java|dex|py)$/.test(name))
    .map(name => name.replaceAll('\\', '/')).sort();
  for (const name of modules) {
    hash.update(name).update('\0').update(readFileSync(join(distRoot, name))).update('\0');
  }
  hash.update('../docs/openapi.yaml\0').update(readFileSync(apiSpec)).update('\0');
  return hash.digest('hex').slice(0, 24);
}

export const serviceVersion = {
  version: String(JSON.parse(readFileSync(join(projectRoot, 'package.json'), 'utf8')).version),
  buildId: fingerprint(),
  protocolVersion: 1,
};

export function serviceVersionWarning(capabilities?: Partial<typeof serviceVersion>) {
  if (!capabilities?.protocolVersion || !capabilities.buildId) return 'SERVICE_VERSION_UNKNOWN';
  if (capabilities.protocolVersion !== serviceVersion.protocolVersion) return 'SERVICE_PROTOCOL_MISMATCH';
  if (capabilities.buildId !== serviceVersion.buildId || capabilities.version !== serviceVersion.version)
    return 'SERVICE_BUILD_MISMATCH';
}
