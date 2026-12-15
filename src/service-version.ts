import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';

// Compute once when this process loads the service. An already running daemon
// must keep reporting its original build after the files on disk are replaced.
function fingerprint() {
  const root = new URL('./', import.meta.url);
  const hash = createHash('sha256');
  const modules = readdirSync(root).filter(name => name.endsWith('.js')).sort();
  for (const name of [...modules, '../docs/openapi.yaml']) {
    hash.update(name).update('\0').update(readFileSync(new URL(name, root))).update('\0');
  }
  return hash.digest('hex').slice(0, 24);
}

export const serviceVersion = {
  version: String(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version),
  buildId: fingerprint(),
  protocolVersion: 1,
};

export function serviceVersionWarning(capabilities?: Partial<typeof serviceVersion>) {
  if (!capabilities?.protocolVersion || !capabilities.buildId) return 'SERVICE_VERSION_UNKNOWN';
  if (capabilities.protocolVersion !== serviceVersion.protocolVersion) return 'SERVICE_PROTOCOL_MISMATCH';
  if (capabilities.buildId !== serviceVersion.buildId || capabilities.version !== serviceVersion.version)
    return 'SERVICE_BUILD_MISMATCH';
}
