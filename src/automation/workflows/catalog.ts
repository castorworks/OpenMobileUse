import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Platform } from '../../devices/types.js';
import { isScriptPlatform, maxScriptSteps } from '../scripts/document.js';
import { object } from '../../shared/validation.js';
import { parseSkillInvocation, selectCandidates } from './discovery.js';
import { operationRequest, popupAction } from './operation-request.js';
import {
  isGestureSkill, operationBindings, parameterBindings, skillParameters, validateSkillArguments, type SkillArguments, type SkillParameters,
} from './parameters.js';

export type SkillSummary = {
  id: string; version: number; title: string; platforms: Platform[]; parameters?: SkillParameters;
};
export type SkillCandidate = SkillSummary & {
  description?: string;
  keywords?: string[];
  /** Host-only digest of this exact manifest. Never include in a model prompt. */
  fingerprint?: string;
  /** Host-bound arguments. Only bundled gestures can receive screen coordinates from chat. */
  skillArgs?: SkillArguments;
  /** Explicit device command parsed locally, independent of installed workflows. */
  localCommand?: { action: 'dismissPopup' | 'skipAd' } | { action: 'handoffText'; appName: string; label: string };
};
type Metadata = { stamp: string; candidate: SkillCandidate; compatible: Platform[] };
const manifestFields = new Set([
  'schemaVersion', 'id', 'version', 'title', 'platforms', 'steps', 'description', 'keywords', 'parameters',
]);
const maxCachedManifests = 1024;
const maxFileBytes = 1024 * 1024;
const maxExpandedBytes = 4 * maxFileBytes;
const maxDepth = 8;

function invalid(): never {
  throw Error('INVALID_SKILL');
}

function validId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-z][a-z0-9_.-]{0,63}$/.test(id);
}

function validVersion(version: unknown): version is number {
  return typeof version === 'number' && Number.isInteger(version) && version >= 1 && version <= 2147483647;
}

function validPlatforms(value: unknown): value is Platform[] {
  return Array.isArray(value) && value.length > 0 && value.every(isScriptPlatform) && new Set(value).size === value.length;
}

function validText(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length <= limit && !!value.trim() && !/[\p{Cc}\u2028\u2029]/u.test(value);
}

function metadataFields(raw: Record<string, unknown>) {
  const result: Pick<SkillCandidate, 'description' | 'keywords'> = {};
  if (raw.description !== undefined) {
    if (!validText(raw.description, 240)) invalid();
    result.description = raw.description.trim();
  }
  if (raw.keywords !== undefined) {
    if (!Array.isArray(raw.keywords) || raw.keywords.length < 1 || raw.keywords.length > 12) invalid();
    const keywords = raw.keywords.map(term => {
      if (!validText(term, 48)) invalid();
      return term.trim();
    });
    if (new Set(keywords.map(word => word.normalize('NFKC').toLowerCase())).size !== keywords.length) invalid();
    result.keywords = keywords;
  }
  return result;
}

function parseStep(value: unknown, parameters?: SkillParameters, builtin?: string, portable = false) {
  if (!object(value)) invalid();
  const { platforms, ...command } = value;
  if (platforms !== undefined && !validPlatforms(platforms)) invalid();
  if ('skillId' in command || 'skillVersion' in command) {
    const { skillId, skillVersion } = command;
    if (!validId(skillId) || !validVersion(skillVersion) || Object.keys(command).length !== 2) invalid();
    return { platforms, reference: { skillId, skillVersion } };
  }
  if (typeof command.action !== 'string' || !command.action.trim() || 'observation' in command || 'command' in command)
    invalid();
  return { platforms, command, bindings: parameterBindings(command, parameters, builtin, portable) };
}

async function readFileBytes(directory: string, filename: string) {
  if (!(await lstat(directory)).isDirectory()) invalid();
  const path = join(directory, filename);
  const info = await lstat(path);
  if (!info.isFile() || info.size > maxFileBytes) invalid();
  const flags = process.platform === 'win32' ? constants.O_RDONLY :
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const file = await open(path, flags);
  try {
    const opened = await file.stat();
    if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino) invalid();
    const data = Buffer.alloc(info.size + 1);
    const { bytesRead } = await file.read(data);
    if (bytesRead !== info.size) invalid();
    return data.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

export function parseSkillManifest(text: string, builtin?: string, portable = false) {
  const raw: unknown = JSON.parse(text, (key, value) => {
    if (key === '__proto__' || key === 'prototype' || key === 'constructor') invalid();
    return value;
  });
  if (!object(raw) || raw.schemaVersion !== 1 || !validId(raw.id) || !validVersion(raw.version) ||
      Object.keys(raw).some(key => !manifestFields.has(key)) || typeof raw.title !== 'string' || !raw.title.trim() ||
      !validPlatforms(raw.platforms) || !Array.isArray(raw.steps) || !raw.steps.length ||
      raw.steps.length > maxScriptSteps) invalid();
  const { id, version } = raw;
  const parameters = skillParameters(raw.parameters);
  if (builtin && (!parameters || raw.steps.length !== 1)) invalid();
  const steps = raw.steps.map(step => parseStep(step, parameters, builtin, portable));
  const summary: SkillSummary = { id, version, title: raw.title, platforms: raw.platforms };
  if (parameters) {
    // A platform branch must not silently discard a required value.
    for (const platform of summary.platforms) {
      const used = new Set(steps.filter(step => !step.platforms || step.platforms.includes(platform))
        .flatMap(step => step.bindings?.map(binding => binding.name) ?? []));
      if (Object.keys(parameters).some(key => !used.has(key))) invalid();
    }
    summary.parameters = parameters;
  }
  return { summary, ...metadataFields(raw), steps };
}

async function readSkill(directory: string, id: string, version: number, builtin?: string, expected?: string) {
  if (!validId(id) || !validVersion(version)) invalid();
  try {
    const data = await readFileBytes(directory, id + '@' + version + '.json');
    const fingerprint = createHash('sha256').update(data).digest('hex');
    if (expected !== undefined && expected !== fingerprint) throw Error('SKILL_CHANGED');
    const text = new TextDecoder('utf8', { fatal: true }).decode(data);
    const skill = parseSkillManifest(text, builtin);
    if (skill.summary.id !== id || skill.summary.version !== version) invalid();
    return { ...skill, fingerprint, bytesRead: data.length };
  } catch (error) {
    if (expected !== undefined) throw Error('SKILL_CHANGED');
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw Error('UNKNOWN_SKILL');
    invalid();
  }
}

async function readMetadata(directory: string, id: string, version: number, builtin?: string, cached?: Metadata): Promise<Metadata> {
  const file = await lstat(join(directory, id + '@' + version + '.json'), { bigint: true });
  if (!file.isFile() || file.size > maxFileBytes) invalid();
  const stamp = [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join('/');
  if (cached?.stamp === stamp) return cached;
  const { summary, steps, description, keywords, fingerprint } = await readSkill(directory, id, version, builtin);
  // Old titles have no length restriction. Bound only the discovery projection.
  const title = summary.title.trim().slice(0, 120).replace(/\p{Cs}$/u, '').replace(/\s+/g, ' ');
  const candidate = { ...summary, title, fingerprint, ...(description && { description }), ...(keywords && { keywords }) };
  const compatible = summary.platforms.filter(platform =>
    steps.some(step => !step.platforms || step.platforms.includes(platform)));
  return { stamp, candidate, compatible };
}

export class SkillCatalog {
  private readonly directory: string;
  private readonly bundled?: string | false;
  private metadata = new Map<string, Metadata>();

  constructor(directory: string, bundled?: string | false) {
    // POSIX lstat follows a directory symlink when the path ends in '/'.
    this.directory = resolve(directory);
    // A service with no presets still reserves omu.*. A standalone file
    // catalog (undefined) can inspect those IDs without privileged bindings.
    this.bundled = typeof bundled === 'string' ? resolve(bundled) : bundled;
  }

  private root(id: string) {
    return this.bundled !== undefined && id.startsWith('omu.') ? this.bundled : this.directory;
  }

  // A same-named user file in a standalone catalog has no extra binding privileges.
  private builtinBinding(id: string, version: number) {
    if (this.bundled && version === 1 && (isGestureSkill(id) || operationBindings.has(id) || id === 'omu.edit-menu')) return id;
  }

  private async *entries() {
    for (const directory of new Set([this.directory, this.bundled])) {
      if (!directory || !(await lstat(directory).catch(() => undefined))?.isDirectory()) continue;
      const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const match = /^([^@]+)@([1-9]\d*)\.json$/.exec(entry.name);
        if (!match || this.root(match[1]) !== directory) continue;
        const id = match[1], version = Number(match[2]);
        if (validId(id) && validVersion(version)) yield { directory, id, version };
      }
    }
  }

  async list(): Promise<SkillSummary[]> {
    const result: SkillSummary[] = [];
    for await (const { directory, id, version } of this.entries()) {
      const skill = await readSkill(directory, id, version, this.builtinBinding(id, version)).catch(() => undefined);
      if (skill) result.push(skill.summary);
    }
    return result.sort((a, b) => a.id === b.id ? b.version - a.version : a.id < b.id ? -1 : 1);
  }

  async discover(platform: Platform, query: string): Promise<SkillCandidate[]> {
    if (!isScriptPlatform(platform) || typeof query !== 'string') invalid();
    if (!query.trim()) return [];
    const invocation = parseSkillInvocation(query) ?? (this.bundled ? operationRequest(query) : undefined);
    if (invocation) {
      const { id, version, skillArgs } = invocation;
      const directory = this.root(id);
      if (!directory) return [];
      const builtin = this.builtinBinding(id, version);
      const entry = await readMetadata(directory, id, version, builtin).catch(() => undefined);
      if (!entry?.compatible.includes(platform)) return [];
      validateSkillArguments(entry.candidate.parameters, skillArgs, builtin);
      return [{ ...entry.candidate, ...(skillArgs && { skillArgs }) }];
    }
    const candidates: SkillCandidate[] = [];
    const refreshed = new Map<string, Metadata>();
    for await (const { directory, id, version } of this.entries()) {
      const key = id + '@' + version;
      const entry = await readMetadata(directory, id, version, this.builtinBinding(id, version), this.metadata.get(key))
        .catch(() => undefined);
      if (!entry) continue;
      if (refreshed.size < maxCachedManifests) refreshed.set(key, entry);
      // Only explicit local requests may get the scoped dialog exemption.
      // Never rank a popup action mentioned inside a question or prohibition.
      if (entry.compatible.includes(platform) && !(this.bundled && popupAction(id))) candidates.push(entry.candidate);
    }
    // Cache only validated metadata. No steps, referenced workflows or compiled
    // plans are retained. Callers cannot mutate future rankings through a result.
    this.metadata = refreshed;
    return structuredClone(selectCandidates(candidates, query, !!this.bundled));
  }

  async resolve(id: string, version: number, platform: Platform, fingerprint?: string, skillArgs?: SkillArguments): Promise<unknown> {
    if (!validId(id) || !validVersion(version) || !isScriptPlatform(platform)) invalid();
    // Cache only for this resolution. Count each occurrence against the budget,
    // including repeated references to the same immutable version.
    const cache = new Map<string, Awaited<ReturnType<typeof readSkill>>>();
    const stack = new Set<string>();
    const steps: unknown[] = [];
    let bytes = 0;
    const expand = async (name: string, revision: number): Promise<void> => {
      const key = name + '@' + revision;
      if (stack.size >= maxDepth || stack.has(key)) invalid();
      const directory = this.root(name);
      if (!directory) throw Error('UNKNOWN_SKILL');
      const builtin = this.builtinBinding(name, revision);
      const skill = cache.get(key) ?? await readSkill(directory, name, revision, builtin,
        stack.size === 0 ? fingerprint : undefined);
      cache.set(key, skill);
      bytes += skill.bytesRead;
      if (bytes > maxExpandedBytes) invalid();
      if (!skill.summary.platforms.includes(platform)) throw Error('SKILL_PLATFORM_MISMATCH');
      // A dependency has its own scope. Never forward user values implicitly.
      const args = validateSkillArguments(skill.summary.parameters, stack.size === 0 ? skillArgs : undefined, builtin);
      stack.add(key);
      const start = steps.length;
      for (const step of skill.steps) {
        if (step.platforms && !step.platforms.includes(platform)) continue;
        if (step.reference) await expand(step.reference.skillId, step.reference.skillVersion);
        else {
          if (steps.length >= maxScriptSteps) invalid();
          const command = { ...step.command };
          for (const { field, name } of step.bindings) {
            const value = args![name];
            bytes += Buffer.byteLength(JSON.stringify(value));
            if (bytes > maxExpandedBytes) invalid();
            command[field] = value;
          }
          steps.push(command);
        }
      }
      stack.delete(key);
      if (steps.length === start) throw Error('SKILL_PLATFORM_MISMATCH');
    };
    await expand(id, version);
    return { platform, steps };
  }
}
