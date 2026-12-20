// Match the inline skill fields accepted by the service. An ID with an
// observed label can be turned into a text selector for a dynamic result.
export function bindingFields(step) {
  if (step.action === 'verifiedSearch') return ['query'];
  if (['input', 'inputFocused', 'fillField', 'tapScreenText', 'checkScreenText'].includes(step.action)) return ['text'];
  if (['tap', 'check', 'waitFor', 'findInList', 'openListItem', 'waitForText'].includes(step.action)) {
    const fields = [];
    if (step.within) fields.push('within');
    else if (step.label !== undefined || (step.id && step.reading?.label)) fields.push('label');
    if (step.action === 'check' && step.reading?.value !== undefined) fields.push('value');
    return fields;
  }
  return [];
}

export function fieldValue(step, field) {
  if (field === 'value') return step.reading.value;
  return step[field] ?? (field === 'label' ? step.reading?.label : undefined);
}

export function setField(step, field, value) {
  const previous = fieldValue(step, field);
  if (value === previous) return;
  if (field === 'value') {
    step.reading.value = value;
    return;
  }
  if (field === 'label') delete step.id;
  if (step.reading?.label !== undefined && (field === 'label' || (field === 'within' && step.reading.label === previous))) {
    delete step.reading.label;
    if (!Object.keys(step.reading).length) delete step.reading;
  }
  step[field] = value;
}

export function suggestions(steps) {
  const values = new Map(), used = new Set();
  for (const step of steps) {
    for (const field of bindingFields(step)) {
      const value = fieldValue(step, field);
      if (value?.param) used.add(value.param);
      if (typeof value !== 'string' || !value.trim() || value.length > 200) continue;
      if (!values.has(value)) values.set(value, []);
      values.get(value).push({ step, field });
    }
  }
  const matches = [];
  for (const [value, refs] of values) {
    if (!refs.some(({ step }) => ['input', 'inputFocused', 'verifiedSearch', 'fillField'].includes(step.action))) continue;
    const base = refs.length > 1 || refs.some(({ field }) => field === 'query') ? 'query' : 'text';
    let name = base;
    for (let i = 2; used.has(name); i++) name = base + i;
    if (used.size >= 8) break;
    used.add(name);
    matches.push({ value, name, count: refs.length, apply() {
      for (const { step, field } of refs) setField(step, field, { param: name });
      // Screen landmarks sampled after typing can echo the literal search.
      // Keep geometry and unrelated landmarks for coordinate-based actions.
      for (const step of steps) if (step.screen)
        step.screen.anchors = step.screen.anchors.filter(anchor => anchor.label !== value && anchor.id !== value);
    } });
  }
  return matches;
}

export function parameterKeys(steps) {
  const keys = new Set();
  for (const step of steps) for (const field of bindingFields(step)) {
    const name = fieldValue(step, field)?.param;
    if (name !== undefined) keys.add(name);
  }
  return keys;
}
