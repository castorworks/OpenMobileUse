import { object } from '../../shared/validation.js';

export type SkillParameters = Record<string, { type: 'string'; maxLength: number }>;
export type SkillArguments = Record<string, string>;

function parameterName(key: string) {
  return /^[a-z][a-zA-Z0-9_]{0,31}$/.test(key) && key !== 'constructor' && key !== 'prototype';
}

export function skillParameters(value: unknown): SkillParameters | undefined {
  if (value === undefined) return;
  if (!object(value) || !Object.keys(value).length || Object.keys(value).length > 8) throw Error('INVALID_SKILL');
  const parameters: SkillParameters = {};
  for (const [key, spec] of Object.entries(value)) {
    if (!parameterName(key) || !object(spec) || Object.keys(spec).length !== 2 || spec.type !== 'string' ||
        typeof spec.maxLength !== 'number' || !Number.isInteger(spec.maxLength) ||
        spec.maxLength < 1 || spec.maxLength > 200) throw Error('INVALID_SKILL');
    parameters[key] = { type: 'string', maxLength: spec.maxLength };
  }
  return parameters;
}

export function isSkillArguments(value: unknown): value is SkillArguments {
  return object(value) && Object.keys(value).length > 0 && Object.keys(value).length <= 8 &&
    Object.entries(value).every(([key, text]) => parameterName(key) && typeof text === 'string' &&
      !!text.trim() && text.length <= 200 && !/[\p{Cc}\p{Cs}\u2028\u2029]/u.test(text));
}

export function validateSkillArguments(parameters?: SkillParameters, args?: SkillArguments) {
  if (parameters === undefined && args === undefined) return;
  if (!parameters || !isSkillArguments(args) || Object.keys(parameters).length !== Object.keys(args).length ||
      Object.entries(args).some(([key, value]) => !Object.hasOwn(parameters, key) || value.length > parameters[key].maxLength))
    throw Error('INVALID_SKILL_ARGUMENTS');
}

// Whole values only. No interpolation in IDs, selectors, guards, app names or skill references.
export function parameterBinding(command: Record<string, unknown>, parameters?: SkillParameters) {
  let binding: { field: string; name: string } | undefined;
  for (const [field, value] of Object.entries(command)) {
    if (!object(value) || !Object.hasOwn(value, 'param')) continue;
    const permitted = (command.action === 'input' && field === 'text') ||
      (command.action === 'verifiedSearch' && field === 'query');
    if (!permitted || !parameters || Object.keys(value).length !== 1 || typeof value.param !== 'string' ||
        !Object.hasOwn(parameters, value.param)) throw Error('INVALID_SKILL');
    binding = { field, name: value.param };
  }
  return binding;
}
