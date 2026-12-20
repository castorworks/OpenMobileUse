import { randomUUID } from 'node:crypto';
import { object } from '../../shared/validation.js';
import type { Platform } from '../../devices/types.js';
import { compileScript } from '../runner.js';
import { isScriptPlatform } from '../scripts/document.js';
import { parseSkillManifest } from './catalog.js';
import { validateSkillArguments, type SkillArguments } from './parameters.js';

export const portableSkillBytes = 8 * 1024 * 1024;

// Inline manifests are untrusted, including those named after bundled skills.
// They cannot load other files, inherit bundled binding rights or resolve IDs.
function portable(raw: unknown) {
  const text = JSON.stringify(raw);
  if (!text || Buffer.byteLength(text) > portableSkillBytes) throw Error('INVALID_SKILL');
  const manifest = parseSkillManifest(text, undefined, true);
  const { summary, steps } = manifest;
  if (summary.title.length > 120 || /[\p{Cc}\u2028\u2029]/u.test(summary.title) ||
      steps.some(s => s.reference || s.platforms?.some(p => !summary.platforms.includes(p)))) throw Error('INVALID_SKILL');
  return manifest;
}

function expand(skill: ReturnType<typeof portable>, platform: Platform, args?: SkillArguments) {
  if (!skill.summary.platforms.includes(platform)) throw Error('SKILL_PLATFORM_MISMATCH');
  const values = validateSkillArguments(skill.summary.parameters, args);
  const steps = skill.steps.filter(s => !s.platforms || s.platforms.includes(platform)).map(step => {
    const command = { ...step.command };
    for (const { field, name } of step.bindings ?? []) {
      if (field === 'reading.value' && object(command.reading))
        command.reading = { ...command.reading, value: values![name] };
      else command[field] = values![name];
    }
    return command;
  });
  if (!steps.length) throw Error('SKILL_PLATFORM_MISMATCH');
  return { platform, steps };
}

// Only the selected platform reaches a device. The editor validates all
// declared variants with sample strings before offering the file for export.
export async function resolvePortableSkill(raw: unknown, platform: Platform, args?: SkillArguments) {
  const script = expand(portable(raw), platform, args);
  await compileScript(script, platform);
  return script;
}

export async function validatePortableSkill(raw: unknown) {
  const skill = portable(raw);
  const { parameters } = skill.summary;
  const samples = parameters && Object.fromEntries(Object.keys(parameters).map(name => [name, 'x']));
  for (const platform of skill.summary.platforms) await compileScript(expand(skill, platform, samples), platform);
  return skill.summary;
}

// Conversation recordings contain the confirmed actions for one device.
export async function draftFromConversation(recording: unknown, title: string) {
  if (!object(recording) || !isScriptPlatform(recording.platform) || !Array.isArray(recording.steps) ||
      Object.keys(recording).some(key => key !== 'platform' && key !== 'steps')) throw Error('INVALID_SKILL');
  const skill = {
    schemaVersion: 1, id: 'mobile-' + randomUUID().slice(0, 8), version: 1,
    title: title.replace(/\s+/gu, ' ').trim().slice(0, 120), platforms: [recording.platform], steps: recording.steps,
  };
  await validatePortableSkill(skill);
  return skill;
}
