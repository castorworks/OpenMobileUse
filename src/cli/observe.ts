import { parseArgs } from 'node:util';

export function observeArgs(args: string[]) {
  const { values } = parseArgs({ args, options: {
    icons: { type: 'boolean' },
    device: { type: 'string' }, json: { type: 'boolean' }, format: { type: 'string', default: 'compact' },
  } });
  if (values.format !== 'compact' && values.format !== 'json') throw Error('INVALID_OBSERVE_FORMAT');
  return values;
}

export function compactObservation(report: Record<string, unknown>) {
  const { runId, deviceId, status, app, stable, observationId, observedAt, blockedReason,
    screenState, visualFallback, controls } = report;
  if (!Array.isArray(controls)) throw Error('API_INVALID_RESPONSE');
  const elements = controls.flatMap(({ ref, role, labels, id, checked, enabled, editable, focused, secret, value, clickable }) => {
    if (secret) return [];
    if (!ref && !labels.length && !id && !value && checked === undefined && !editable) return [];
    return [{ ref, role, labels: labels.length ? labels : undefined, id: labels.length ? undefined : id,
      checked, clickable, value: value || undefined, disabled: !enabled || undefined,
      editable: editable || undefined, focused: focused || undefined }];
  });
  return { runId, deviceId, status, app, stable, observationId, observedAt, blockedReason,
    screenState, visualFallback, elements, icons: report.icons, iconStatus: report.iconStatus };
}
