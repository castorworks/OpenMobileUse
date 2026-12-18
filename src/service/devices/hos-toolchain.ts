import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hdcToolchain } from '../../host/toolchain.js';

const helper = fileURLToPath(new URL('./hos/HosPreview.java', import.meta.url));
const java = process.platform === 'win32' ? 'java.exe' : 'java';
export const hosSdkPath = join(homedir(), '.openmobileuse', 'harmony', 'hosScrcpy-1.0.20-beta.jar');
export const hosSdkSize = 18_862_456;

function file(path: string, mode = constants.R_OK) {
  if (!isAbsolute(path)) return false;
  try {
    accessSync(path, mode);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function hasHosSdk() {
  // Use only the standalone SDK. DevEco's private plugin may be older than
  // the phone OS, and a wildcard could load unrelated code from Downloads.
  const jar = process.env.HOSCRCPY_JAR || hosSdkPath;
  if (!/\.jar$/i.test(jar) || jar.includes(delimiter) || !isAbsolute(jar)) return false;
  try {
    const info = statSync(jar);
    return info.isFile() && (process.env.HOSCRCPY_JAR ? info.size > 0 : info.size === hosSdkSize);
  } catch { return false; }
}

export function hosToolchain() {
  const env = process.env;
  if (!hasHosSdk() || !file(helper)) return;
  const jar = env.HOSCRCPY_JAR || hosSdkPath;
  const { executable: hdc, available } = hdcToolchain();
  if (!available) return;
  // hdcToolchain resolves both standard DevEco installations and HDC_PATH.
  // Never guess an IDE root from a standalone hdc binary.
  const dir = dirname(hdc);
  const root = dir.toLowerCase().endsWith(sep + join('sdk', 'default', 'openharmony', 'toolchains'))
    ? resolve(dir, '..', '..', '..', '..') : undefined;
  const candidates = env.HOSCRCPY_JAVA ? [env.HOSCRCPY_JAVA] : [
    ...(root ? [join(root, 'jbr', 'Contents', 'Home', 'bin', java), join(root, 'jbr', 'bin', java)] : []),
    ...(env.JAVA_HOME ? [join(env.JAVA_HOME, 'bin', java)] : []),
    ...(env.PATH || '').split(delimiter).map(dir => join(dir.replace(/^"(.*)"$/, '$1'), java)),
  ];
  const executable = candidates.find(path => file(path, constants.X_OK));
  if (executable) return {
    executable, hdc,
    args: ['-Djava.awt.headless=true', '-Dfile.encoding=UTF-8', '-cp', jar, helper],
  };
}
