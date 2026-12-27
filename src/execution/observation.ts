import { AsyncLocalStorage } from 'node:async_hooks';
import timers from 'node:timers/promises';
import type { StepDevice } from '../devices/types.js';

export function reason(error: unknown) {
  return /^[A-Z][A-Z_0-9]*(?=:|$)/.exec((error as Error)?.message)?.[0] || 'DEVICE_ERROR';
}

export function isTransientObservation(code: string) {
  return [
    'STALE_OBSERVATION',
    'FOREGROUND_WINDOW_AMBIGUOUS',
    'FOREGROUND_APP_UNAVAILABLE',
    'HDC_LAYOUT_UNAVAILABLE',
    'LAYOUT_UNAVAILABLE',
    'OBSERVATION_TIMEOUT',
    'OBSERVATION_INCOMPLETE',
    'DISPLAY_GEOMETRY_UNAVAILABLE',
    'DISPLAY_ROTATION_UNAVAILABLE',
    'SCREENSHOT_UNAVAILABLE',
    'SCREENSHOT_GEOMETRY_MISMATCH',
    'INVALID_PNG',
  ].includes(code);
}

// These target checks reject the requested gesture or text edit before it is sent.
export function isTargetUnavailable(code: string) {
  return [
    'ELEMENT_NOT_FOUND',
    'AMBIGUOUS_ELEMENT',
    'AMBIGUOUS_OR_MISSING_ELEMENT',
    'ELEMENT_DISABLED',
    'ELEMENT_OUTSIDE_SCREEN',
    'NO_FOCUSED_FIELD',
    'NAVIGATION_BUTTON_REQUIRED',
    'INPUT_TARGET_CHANGED',
    'INPUT_FOCUS_UNCONFIRMED',
    'SWIPE_BASELINE_UNAVAILABLE',
    'SCREEN_TEXT_NOT_UNIQUE_OR_MISSING',
    'VISUAL_TARGET_UNCLEAR',
  ].includes(code);
}

// Retry reads only. Callers validate the returned observation before acting on it.
export async function readObservation<T>(
  read: () => Promise<T>,
  signal?: AbortSignal,
  retryDelays: readonly number[] = [200, 400],
  retryable: (code: string) => boolean = isTransientObservation,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try {
      const observation = signal ? await withObservationSignal(signal, read) : await read();
      signal?.throwIfAborted();
      return observation;
    } catch (error) {
      signal?.throwIfAborted();
      if (attempt >= retryDelays.length || !retryable(reason(error))) throw error;
      await timers.setTimeout(retryDelays[attempt], undefined, { signal });
    }
  }
}

type ObservationChecks = {
  signal?: AbortSignal;
  report?: (code: string, check: string) => void;
  connectionFailure?: (error: unknown) => Promise<string | undefined>;
};

// Run-scoped, never attached to a reused driver or a serialized observation.
// Only read transports opt into the signal. Dispatch and receipts keep their
// own cancellation semantics.
const checks = new AsyncLocalStorage<ObservationChecks>();

export function withObservationReporter<T>(report: NonNullable<ObservationChecks['report']>, run: () => Promise<T>) {
  return checks.run({ report }, run);
}

export function observationSignal() {
  return checks.getStore()?.signal;
}

export function withObservationSignal<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T> {
  const outer = checks.getStore();
  if (outer?.signal === signal) {
    signal.throwIfAborted();
    return read();
  }
  const effective = outer?.signal ? AbortSignal.any([outer.signal, signal]) : signal;
  effective.throwIfAborted();
  return checks.run({ ...outer, signal: effective }, read);
}

// Fixed identifiers only. Never log screen text, window titles or raw errors.
export function reportObservationCheck(code: string, check: string) {
  checks.getStore()?.report?.(code, check);
}

export function observationFailure(code: string, check: string) {
  reportObservationCheck(code, check);
  return Error(code);
}

export function androidVisualCheck(error: unknown) {
  return error instanceof Error ? /^[A-Z][A-Z_0-9]*: (ANDROID_VISUAL_[A-Z_0-9]+)$/.exec(error.message)?.[1] : undefined;
}

async function checkedRead<T>(read: () => Promise<T>, { signal, report, connectionFailure }: ObservationChecks): Promise<T> {
  let delay = 200;
  for (;;) {
    signal?.throwIfAborted();
    try {
      const view = signal ? await withObservationSignal(signal, read) : await read();
      signal?.throwIfAborted();
      return view;
    } catch (error) {
      signal?.throwIfAborted();
      observationSignal()?.throwIfAborted();
      const code = reason(error);
      if (connectionFailure && (code === 'DEVICE_ERROR' || code === 'OBSERVATION_INCOMPLETE' ||
          code === 'OBSERVATION_TIMEOUT' || code === 'SCREENSHOT_UNAVAILABLE')) {
        const disconnected = await connectionFailure(error);
        signal?.throwIfAborted();
        observationSignal()?.throwIfAborted();
        if (disconnected) throw observationFailure(disconnected, 'DEVICE_CONNECTION');
      }
      const check = androidVisualCheck(error);
      if (!check) throw error;
      report?.(code, check);
      if (!signal || code !== 'OBSERVATION_INCOMPLETE') throw error;
      try {
        await timers.setTimeout(delay, undefined, { signal });
      } finally {
        signal.throwIfAborted();
      }
      delay = Math.min(delay * 2, 15_000);
    }
  }
}

// Scope continuous retries to task reads. Writes and their receipts keep their
// original dispatch rules, and standalone observations keep finite retries.
export function withObservationChecks<T extends StepDevice>(device: T, options: ObservationChecks): T {
  return new Proxy(device, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      if (key === 'snapshot' || (options.connectionFailure && (key === 'screenshot' || key === 'foregroundApp')))
        return (...args: unknown[]) => checkedRead(() => Reflect.apply(value, target, args), options);
      return value.bind(target);
    },
  });
}
