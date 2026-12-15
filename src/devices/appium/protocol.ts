export type Locator = { using: string; value: string };
export const elementKey = 'element-6066-11e4-a52e-4f735466cecf';

export class AppiumError extends Error {
  constructor(readonly code: string | undefined, detail: string) {
    super('Appium: ' + detail);
  }
}
class IncompleteAppiumReply extends Error {}
export function lostElement(error: unknown) {
  return (
    error instanceof AppiumError &&
    (error.code === 'stale element reference' || error.code === 'no such element')
  );
}
// Only reads may turn a timeout or lost target into a request for a fresh observation.
export async function observed<T>(response: Promise<T>): Promise<T> {
  try {
    return await response;
  } catch (error) {
    if (lostElement(error)) throw new Error('STALE_OBSERVATION');
    if (error instanceof IncompleteAppiumReply) throw new Error('OBSERVATION_INCOMPLETE');
    if (error instanceof AppiumError && error.code === 'no such window')
      throw new Error('FOREGROUND_APP_UNAVAILABLE');
    if (error instanceof AppiumError && error.code === 'unable to capture screen')
      throw new Error('SCREENSHOT_UNAVAILABLE');
    if (
      (error instanceof AppiumError && error.code === 'timeout') ||
      (error instanceof DOMException && error.name === 'TimeoutError')
    )
      throw new Error('OBSERVATION_TIMEOUT');
    throw error;
  }
}
export async function request<T>(url: string, method: string, data?: unknown, timeout = 20000): Promise<T> {
  const signal = AbortSignal.timeout(timeout);
  const res = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: data === undefined ? undefined : JSON.stringify(data),
    signal,
  });
  let reply: { value: T & { message?: string; error?: string } } | undefined;
  try {
    reply = await res.json();
  } catch {
    if (res.ok) signal.throwIfAborted();
  }
  if (!reply || typeof reply !== 'object' || !Object.hasOwn(reply, 'value')) {
    if (!res.ok) throw new AppiumError(undefined, String(res.status));
    throw new IncompleteAppiumReply('Appium: incomplete response');
  }
  const { value } = reply;
  if (!res.ok || value?.error)
    throw new AppiumError(
      value?.error,
      (value?.message || value?.error || res.status).toString().split('\n')[0],
    );
  return value;
}
export function appiumEndpoint(value = process.env.OMU_APPIUM_URL || 'http://127.0.0.1:4723') {
  let base: URL;
  try {
    base = new URL(value);
  } catch {
    throw new Error('APPIUM_INVALID_URL');
  }
  if (
    !['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname) ||
    !['http:', 'https:'].includes(base.protocol) ||
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    base.port === '0'
  )
    throw new Error('APPIUM_INVALID_URL');
  return base;
}
