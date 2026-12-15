import type { Platform } from '../../devices/types.js';
import { isAppIdentifier } from '../../execution/selectors.js';
import { object } from '../../shared/validation.js';

export const maxScriptSteps = 1000;
export function isScriptPlatform(value: unknown): value is Platform {
  return value === 'android' || value === 'ios' || value === 'harmony';
}

function flattenRecordedStep(item: unknown) {
  if (!object(item) || !isAppIdentifier(item.inApp) || !object(item.command) ||
    Object.keys(item).some(key => !['inApp', 'command', 'reading', 'screen'].includes(key)))
    throw Error('INVALID_SCRIPT');
  const { command, ...guards } = item;
  if (typeof command.action !== 'string' || ['route', 'waitFor'].includes(command.action) ||
    ['inApp', 'reading', 'screen', 'command', 'target', 'platforms', 'observation'].some(key => Object.hasOwn(command, key)))
    throw Error('INVALID_SCRIPT');
  return { ...command, ...guards };
}

export function readScriptEnvelope(raw: unknown, allowEmpty = false) {
  if (
    !object(raw) ||
    !Array.isArray(raw.steps) ||
    (!allowEmpty && !raw.steps.length) ||
    raw.steps.length > maxScriptSteps ||
    (raw.platform !== undefined && !isScriptPlatform(raw.platform))
  )
    throw new Error('INVALID_SCRIPT');
  if (raw.schemaVersion === 2) {
    if (!isScriptPlatform(raw.platform) || Object.keys(raw).some(key => !['schemaVersion', 'platform', 'steps'].includes(key)))
      throw Error('INVALID_SCRIPT');
    return { platform: raw.platform, steps: raw.steps.map(flattenRecordedStep) };
  }
  if (Object.keys(raw).some(key => !['platform', 'targets', 'steps'].includes(key)) ||
    raw.steps.some(step => object(step) && Object.hasOwn(step, 'command'))) throw Error('INVALID_SCRIPT');
  if (raw.targets !== undefined && !object(raw.targets)) throw Error('INVALID_SCRIPT_TARGETS');
  return {
    ...(raw.platform === undefined ? {} : { platform: raw.platform }),
    ...(raw.targets === undefined ? {} : { targets: raw.targets }),
    steps: raw.steps as unknown[],
  };
}

export function resolveScriptTarget(
  command: Record<string, unknown>,
  target: unknown,
  targets: Record<string, unknown> | undefined,
  platform: Platform,
) {
  if (target === undefined) return command;
  if (typeof target !== 'string' || !targets || !Object.hasOwn(targets, target))
    throw new Error('UNKNOWN_TARGET');
  const variants = targets[target];
  const selector = object(variants) ? variants[platform] : undefined;
  if (
    !object(selector) ||
    Object.keys(selector).some(
      (key) => !['id', 'label', 'role', 'within', 'cardX', 'cardY'].includes(key) || Object.hasOwn(command, key),
    )
  )
    throw new Error('INVALID_TARGET');
  return { ...command, ...selector };
}
