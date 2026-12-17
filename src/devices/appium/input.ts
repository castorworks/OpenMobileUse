import { setTimeout as sleep } from 'node:timers/promises';
import { isTransientObservation, reason } from '../../execution/observation.js';
import { hasWrittenValue, inputValue, type Control, type Step, type View } from '../../execution/step-model.js';
import { nodeXPath } from '../../perception/layout/native.js';
import type { AndroidAdapter } from '../android/adapter.js';
import type { IOSAdapter } from '../ios/adapter.js';
import { ActionRejected } from '../session.js';
import { AppiumError, lostElement, observed } from './protocol.js';

type Adapter = AndroidAdapter | IOSAdapter;

export async function dismissKeyboard(adapter: Adapter, signal?: AbortSignal) {
  const { device, session } = adapter;
  const visible = async () => {
    signal?.throwIfAborted();
    const shown = await session.mobile<unknown>('isKeyboardShown').catch(() => undefined);
    signal?.throwIfAborted();
    if (typeof shown !== 'boolean') return;
    const native = await adapter.screen.keyboardShown().catch(() => undefined);
    signal?.throwIfAborted();
    return shown === native ? shown : undefined;
  };
  signal?.throwIfAborted();
  const app = await device.foregroundApp();
  const shown = await visible();
  if (shown === undefined) throw Error('KEYBOARD_UNAVAILABLE');
  if (await device.foregroundApp() !== app) throw Error('STALE_OBSERVATION');
  signal?.throwIfAborted();
  if (!shown) return;
  let hidden = false;
  const verify = async () => {
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt) await sleep(150, undefined, { signal });
      if (await visible() === false) {
        hidden = await device.foregroundApp() === app;
        return hidden;
      }
    }
    return false;
  };
  // The Appium hideKeyboard helpers can fall back to Back or press Done.
  // Use one Escape and only retry reads, never navigation or submission.
  await session.dispatch('dismissKeyboard', async () => {
    try {
      await adapter.escape();
    } catch (error) {
      if (error instanceof AppiumError && (error.code === 'unsupported operation' || error.code === 'unknown command'))
        throw new ActionRejected('KEYBOARD_UNAVAILABLE');
      throw error;
    }
  }, verify);
  if (!hidden && !await verify()) throw Error('KEYBOARD_DISMISS_UNVERIFIED');
}

export async function writeInput(
  adapter: Adapter, url: string, view: View, field: Control,
  step: Extract<Step, { kind: 'input' }>, signal?: AbortSignal,
) {
  const { device, session } = adapter;
  const expected = inputValue(field.value ?? '', step);
  const readValue = () => adapter.readValue(url);
  const checkField = async () => {
    if ((await device.foregroundApp()) !== view.app || (await observed(readValue())) !== field.value)
      throw new Error('STALE_OBSERVATION');
    signal?.throwIfAborted();
  };
  await checkField();
  if (field.value === '' && expected === '') return;
  if (session.platform === 'android' && !field.focused) {
    await session.dispatch('tap', () => session.click(url));
    await device.checkLock();
    // Focusing may rebuild the editor. Revalidate its native write evidence
    // before using the old handle, even when both old and new fields are empty.
    const live = await session.elementURL({
      using: 'xpath', value: nodeXPath('android', view.app, field, step.selector.label, !field.id),
    });
    if (live !== url) throw Error('STALE_OBSERVATION');
    await checkField();
  }
  const sameId = (n: Control) => n.id === field.id && n.role === field.role;
  let referenceLost = false;
  const verified = async () => {
    if ((await device.foregroundApp()) !== view.app) return false;
    if (!referenceLost) {
      try {
        return (await readValue()) === expected;
      } catch (error) {
        if (!lostElement(error)) throw error;
        referenceLost = true;
      }
    }
    // A refreshed accessibility tree may assign a new element handle. Reconcile from
    // the tree only when the original field can still be identified unambiguously.
    if (field.id && view.controls.filter(sameId).length !== 1) return false;
    const fresh = await device.snapshot();
    if (fresh.app !== view.app || fresh.window !== view.window) return false;
    // With no stable ID, require the original bounds as well as the role and
    // value. A moved placeholder or a suggestion echoing the query is not proof.
    if (!field.id) return hasWrittenValue(view, fresh, field, undefined, expected);
    const hits = fresh.controls.filter(sameId);
    if (hits.length !== 1) return false;
    const current = hits[0];
    return (
      current.editable &&
      !current.secret &&
      current.value === expected &&
      nodeXPath(session.platform, fresh.app, current) === nodeXPath(session.platform, view.app, field)
    );
  };
  let confirmed = false;
  let sent = false;
  const confirmWritten = async () => {
    // A partial iOS clear must stay pending, even if autofill happens to
    // populate the expected value before the write was ever sent.
    if (!sent) return false;
    for (let i = 0; i < 3; i++) {
      signal?.throwIfAborted();
      try {
        if (await observed(verified())) {
          confirmed = true;
          return true;
        }
      } catch (error) {
        if (!isTransientObservation(reason(error))) throw error;
      }
      if (i < 2) await sleep(120, undefined, { signal });
    }
    return false;
  };
  await session.dispatch('input', async () => {
    // The live read already proved an empty editor is ready for typing.
    // A redundant clear can itself rebuild the field or trigger autofill.
    if ('clearValue' in adapter && field.value) {
      sent = !expected;
      try {
        await adapter.clearValue(url);
      } catch {
        throw Error('TEXT_DRIVER_ERROR');
      }
      if (!expected) return;
      try {
        signal?.throwIfAborted();
        await device.checkLock();
        url = await adapter.clearedEditor(url, view, field, signal);
        signal?.throwIfAborted();
      } catch {
        throw Error(signal?.aborted ? 'TEXT_DRIVER_ERROR' : 'FIELD_NOT_CLEARED');
      }
    }
    sent = true;
    try {
      await adapter.writeValue(url, expected);
    } catch {
      throw new Error('TEXT_DRIVER_ERROR');
    }
  }, confirmWritten);
  if (!confirmed && !(await confirmWritten())) throw new Error('INPUT_NOT_VERIFIED');
}
