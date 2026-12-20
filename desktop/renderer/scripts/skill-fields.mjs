import { element } from '../components/dom.mjs';
import { t, describe } from '../i18n/index.mjs';

const gestures = new Set([
  'omu.long-press', 'omu.double-tap', 'omu.place-cursor', 'omu.drag', 'omu.precise-swipe', 'omu.local-scroll',
]);
const coordinateLabels = {
  x: 'skillPointX', y: 'skillPointY', fromX: 'skillFromX', fromY: 'skillFromY', toX: 'skillToX', toY: 'skillToY',
};
export const editCommands = { selectAll: 'skillSelectAll', copy: 'skillCopy', cut: 'skillCut', paste: 'skillPaste' };
const operationFields = {
  'omu.find-in-list': { label: 'skillListText', direction: 'skillDirection' },
  'omu.open-list-item': { label: 'skillRowLabel' },
  'omu.swipe-row': { label: 'skillRowLabel', direction: 'skillDirection' },
  'omu.expand-section': { label: 'skillSectionLabel' },
  'omu.collapse-section': { label: 'skillSectionLabel' },
  'omu.set-checked': { label: 'skillControlLabel', checked: 'skillChecked' },
  'omu.select-multiple': { labels: 'skillLabels' },
  'omu.open-picker': { label: 'skillPickerLabel' },
  'omu.choose-option': { label: 'skillOptionLabel' },
  'omu.pick-option': { label: 'skillPickerLabel', option: 'skillOptionLabel' },
  'omu.set-slider': { label: 'skillSliderLabel', percent: 'skillPercent' },
  'omu.fill-field': { label: 'skillFieldLabel', text: 'skillParameterText' },
  'omu.wait-for-text': { label: 'skillWaitLabel' },
  'omu.switch-app': { appName: 'skillAppName' },
  'omu.handoff-text': { appName: 'skillAppName', label: 'skillTargetField' },
};

function choicesFor(id, key) {
  if (id === 'omu.edit-menu' && key === 'command') return { '': 'skillChooseCommand', ...editCommands };
  if (id === 'omu.find-in-list' && key === 'direction')
    return { '': 'skillChooseDirection', up: 'skillSwipeUp', down: 'skillSwipeDown' };
  if (id === 'omu.swipe-row' && key === 'direction')
    return { '': 'skillChooseDirection', left: 'skillSwipeLeft', right: 'skillSwipeRight' };
  if (id === 'omu.set-checked' && key === 'checked')
    return { '': 'skillChooseState', true: 'skillCheckedOn', false: 'skillCheckedOff' };
}

function choiceSelect(choices) {
  const select = element('select');
  for (const [value, key] of Object.entries(choices)) {
    const option = element('option', t(key));
    option.value = value;
    select.append(option);
  }
  return select;
}

function validateText(value, max, operationKey) {
  if (operationKey === 'percent' && !/^(?:0|[1-9]\d?|100)$/.test(value)) return t('skillInvalidPercent');
  if (!value.trim() || value.length > max || /[\p{Cc}\p{Cs}\u2028\u2029]/u.test(value) ||
      (operationKey && /[\uE000-\uE05D]/u.test(value))) return describe('INVALID_SKILL_ARGUMENTS');
  if (operationKey === 'labels') {
    const labels = value.split('|').map(s => s.trim());
    if (labels.length < 2 || labels.length > 8 || labels.includes('') || new Set(labels).size !== labels.length)
      return t('skillLabelsHint');
  }
  return '';
}

function fieldLabel(key, max, gesture, choices, field) {
  if (gesture) return t(coordinateLabels[key] ?? 'skillDurationMs');
  if (choices) return t(field ?? 'skillEditCommand');
  if (field && key === 'percent') return t(field);
  const generic = key === 'query' ? 'skillParameterQuery' : key === 'text' ? 'skillParameterText' : undefined;
  const name = field || generic ? t(field ?? generic) : key;
  return t('skillParameter', { name, max });
}

function gestureValidation(inputs, specs) {
  const fields = Object.fromEntries(inputs);
  function validate() {
    let valid = true;
    for (const [name, spec] of specs) {
      const input = fields[name];
      // Match the service's decimal syntax, without coercing whitespace or exponents.
      const pattern = name === 'durationMs' ? /^(?:[1-9]\d{2}|[12]\d{3}|3000)$/ : /^(?:0(?:\.\d+)?|1(?:\.0+)?)$/;
      const ok = input.value.length <= spec.maxLength && pattern.test(input.value);
      if (!ok) valid = false;
      input.setCustomValidity(!input.value || ok ? ''
        : t(name === 'durationMs' ? 'skillInvalidDuration' : 'skillInvalidCoordinate'));
    }
    if (valid && fields.fromX && fields.fromY && fields.toX && fields.toY &&
        Number(fields.fromX.value) === Number(fields.toX.value) && Number(fields.fromY.value) === Number(fields.toY.value))
      fields.toY.setCustomValidity(t('skillSamePoint'));
  }
  for (const [, input] of inputs) input.oninput = validate;
}

// Keep values as strings all the way through the desktop bridge. Custom
// skills may have the same parameter names without the built-in semantics.
export function skillFields(fields, entry, specs) {
  const id = !entry.skill && entry.version === 1 ? entry.id : undefined;
  const gesture = gestures.has(id);
  fields.className = gesture ? 'gesture-fields' : '';
  if (gesture) {
    const hint = id === 'omu.place-cursor' ? 'skillCursorCoordinates' : 'skillCoordinates';
    fields.append(element('p', t(hint), 'hint'));
  }
  if (id === 'omu.handoff-text') fields.append(element('p', t('skillHandoffHint'), 'hint'));
  if (id === 'omu.select-multiple') fields.append(element('p', t('skillLabelsHint'), 'hint'));
  const inputs = specs.map(([key, spec]) => {
    const choices = choicesFor(id, key);
    const field = operationFields[id]?.[key];
    const label = element('label', fieldLabel(key, spec.maxLength, gesture, choices, field));
    const input = choices ? choiceSelect(choices) : element('input');
    input.required = true;
    input.spellcheck = false;
    if (gesture) input.inputMode = key === 'durationMs' ? 'numeric' : 'decimal';
    else if (!choices) {
      if (field && key === 'percent') input.inputMode = 'numeric';
      input.oninput = () => input.setCustomValidity(validateText(input.value, spec.maxLength, field && key));
    }
    label.append(input);
    fields.append(label);
    return [key, input];
  });
  if (gesture) gestureValidation(inputs, specs);
  return inputs;
}
