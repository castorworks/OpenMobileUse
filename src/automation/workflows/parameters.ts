import { object } from '../../shared/validation.js';

export type SkillParameters = Record<string, { type: 'string'; maxLength: number }>;
export type SkillArguments = Record<string, string>;

const point = ['x', 'y'];
const path = ['fromX', 'fromY', 'toX', 'toY'];
const gestures = new Map<string, { action: string; fields: string[] }>([
  ['omu.long-press', { action: 'longPress', fields: point }],
  ['omu.double-tap', { action: 'doubleTap', fields: point }],
  ['omu.place-cursor', { action: 'placeCursor', fields: point }],
  ['omu.drag', { action: 'drag', fields: path }],
  ['omu.precise-swipe', { action: 'swipe', fields: [...path, 'durationMs'] }],
  ['omu.local-scroll', { action: 'swipe', fields: path }],
]);

export function isGestureSkill(id: string) {
  return gestures.has(id);
}

// Only trusted, versioned operations bind selectors or application names.
// Values are whole fields. A data value can never become an action or a key.
export const operationBindings = new Map<string, { action: string; fields: string[] }>([
  ['omu.find-in-list', { action: 'findInList', fields: ['label', 'direction'] }],
  ['omu.open-list-item', { action: 'openListItem', fields: ['label'] }],
  ['omu.swipe-row', { action: 'swipeRow', fields: ['label', 'direction'] }],
  ['omu.expand-section', { action: 'expandSection', fields: ['label'] }],
  ['omu.collapse-section', { action: 'collapseSection', fields: ['label'] }],
  ['omu.set-checked', { action: 'setChecked', fields: ['label', 'checked'] }],
  ['omu.select-multiple', { action: 'selectMultiple', fields: ['labels'] }],
  ['omu.open-picker', { action: 'openPicker', fields: ['label'] }],
  ['omu.choose-option', { action: 'chooseOption', fields: ['label'] }],
  ['omu.pick-option', { action: 'pickOption', fields: ['label', 'option'] }],
  ['omu.set-slider', { action: 'setSlider', fields: ['label', 'percent'] }],
  ['omu.fill-field', { action: 'fillField', fields: ['label', 'text'] }],
  ['omu.wait-for-text', { action: 'waitForText', fields: ['label'] }],
  ['omu.switch-app', { action: 'switchByName', fields: ['appName'] }],
  ['omu.handoff-text', { action: 'handoffText', fields: ['appName', 'label'] }],
]);

// CLI and workbench arguments are strings. Check decimal syntax before
// conversion so that whitespace, exponents and rounded values > 1 fail.
function validGestureParameter(name: string, value: string) {
  return name === 'durationMs'
    ? /^[1-9]\d{2,3}$/.test(value) && Number(value) <= 3000
    : (point.includes(name) || path.includes(name)) && /^(?:0(?:\.\d+)?|1(?:\.0+)?)$/.test(value);
}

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

export function validOperationText(key: string, value: unknown): value is string {
  if (typeof value !== 'string' || !value.trim() || value.length > 200 ||
      /[\p{Cc}\p{Cs}\u2028\u2029\uE000-\uE05D]/u.test(value)) return false;
  if (key !== 'labels') return true;
  const labels = value.split('|').map(label => label.trim());
  return labels.length >= 2 && labels.length <= 8 && !labels.includes('') && new Set(labels).size === labels.length;
}

export function validateSkillArguments(parameters?: SkillParameters, args?: SkillArguments, builtin?: string) {
  if (parameters === undefined && args === undefined) return;
  if (!parameters || !isSkillArguments(args) || Object.keys(parameters).length !== Object.keys(args).length ||
      Object.entries(args).some(([key, value]) => !Object.hasOwn(parameters, key) || value.length > parameters[key].maxLength))
    throw Error('INVALID_SKILL_ARGUMENTS');
  if (builtin === 'omu.edit-menu' && !['selectAll', 'copy', 'cut', 'paste'].includes(args.command))
    throw Error('INVALID_SKILL_ARGUMENTS');
  if (builtin && operationBindings.has(builtin)) {
    if (Object.entries(args).some(([key, value]) => !validOperationText(key, value))) throw Error('INVALID_SKILL_ARGUMENTS');
    const values: Record<string, string | boolean | number> = { ...args };
    if ('percent' in args) {
      if (!/^(?:0|[1-9]\d?|100)$/.test(args.percent)) throw Error('INVALID_SKILL_ARGUMENTS');
      values.percent = Number(args.percent);
    }
    if ('checked' in args) {
      if (!['true', 'false'].includes(args.checked)) throw Error('INVALID_SKILL_ARGUMENTS');
      values.checked = args.checked === 'true';
    }
    if ('direction' in args && !(builtin === 'omu.find-in-list' ? ['up', 'down'] : ['left', 'right']).includes(args.direction))
      throw Error('INVALID_SKILL_ARGUMENTS');
    return values;
  }
  if (!builtin || !isGestureSkill(builtin)) return args;

  const values: Record<string, number> = {};
  for (const [name, value] of Object.entries(args)) {
    if (!validGestureParameter(name, value)) throw Error('INVALID_SKILL_ARGUMENTS');
    values[name] = Number(value);
  }
  if ('fromX' in values && values.fromX === values.toX && values.fromY === values.toY)
    throw Error('INVALID_SKILL_ARGUMENTS');
  return values;
}

// Inline skill text arguments may also identify a search result or assertion.
// Keep IDs, packages, gesture coordinates and references literal.
export function parameterBindings(command: Record<string, unknown>, parameters?: SkillParameters, builtin?: string, portable = false) {
  const gesture = builtin ? gestures.get(builtin) : undefined;
  const operation = builtin ? operationBindings.get(builtin) : undefined;
  const bindings: { field: string; name: string }[] = [];
  if (portable && command.action === 'check' && object(command.reading) && object(command.reading.value)) {
    const value = command.reading.value;
    if (!parameters || Object.keys(value).length !== 1 || typeof value.param !== 'string' ||
        !Object.hasOwn(parameters, value.param)) throw Error('INVALID_SKILL');
    bindings.push({ field: 'reading.value', name: value.param });
  }
  for (const [field, value] of Object.entries(command)) {
    if (!object(value) || !Object.hasOwn(value, 'param')) continue;
    const scoped = gesture ?? operation;
    const action = String(command.action);
    const visibleText = portable && (
      (field === 'label' && ['tap', 'check', 'waitFor', 'findInList', 'openListItem', 'waitForText'].includes(action)) ||
      (field === 'within' && ['tap', 'check', 'waitFor'].includes(action)) ||
      (field === 'text' && ['tapScreenText', 'checkScreenText'].includes(action)));
    const permitted = scoped
      ? command.action === scoped.action && scoped.fields.includes(field) && value.param === field
      : builtin === 'omu.edit-menu'
        ? command.action === 'editMenu' && field === 'commandName' && value.param === 'command'
        : visibleText || (['input', 'inputFocused', 'fillField'].includes(action) && field === 'text') ||
          (action === 'verifiedSearch' && field === 'query');
    if (!permitted || !parameters || Object.keys(value).length !== 1 || typeof value.param !== 'string' ||
        !Object.hasOwn(parameters, value.param)) throw Error('INVALID_SKILL');
    bindings.push({ field, name: value.param });
  }
  if ((gesture && bindings.length !== gesture.fields.length) ||
      (operation && (bindings.length !== operation.fields.length || Object.keys(command).length !== bindings.length + 1)) ||
      (builtin === 'omu.edit-menu' && bindings.length !== 1) ||
      (builtin === 'omu.local-scroll' && command.durationMs !== 350)) throw Error('INVALID_SKILL');
  return bindings;
}
