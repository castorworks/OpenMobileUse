import { setTimeout as sleep } from 'node:timers/promises';
import type { FocusedEditor, FocusedInput, View } from '../types.js';
import { sensitiveText } from '../../execution/field-safety.js';
import { androidEditorTarget } from './editor-target.js';
import type { AndroidAdapter } from './adapter.js';

// dumpsys also contains a history of *previous* editors. Only inspect live
// EditorInfo blocks and require the keyboard to belong to the foreground app.
export function androidEditor(dump: string, view: View, readback = false): FocusedEditor | undefined {
  if (!view.window || view.controls.some(c => c.secret) || /\bmInputStarted=false\b/.test(dump)) return;
  // Switching back to the user's IME can hide its keyboard. An active
  // connection can still report selection, but cannot authorize a new write.
  const shown = /\bmInputShown=true\b/.test(dump) && !/\b(?:mInputViewStarted|mDecorViewVisible)=false\b/.test(dump);
  if (!shown && !(readback && /\bmServedInputConnectionWrapper=(?!null)\S+/.test(dump))) return;
  const owner = /^\s*mCurFocusedWindow=(\S+)/m.exec(dump)?.[1];
  if (!owner || owner === 'null') return;
  const blocks = [...dump.matchAll(/^[ \t]*(mInputEditorInfo|mCurrentTextBoxAttribute|mCurEditorInfo):[ \t]*\r?\n((?:[ \t]+[^\n]*\n?){1,10})/gm)];
  const block = blocks.find(m => m[1] === 'mInputEditorInfo') ?? blocks[0];
  if (!block) return;
  const info = block[2];
  const field = /^[ \t]*packageName=(\S+) fieldId=(-?\d+|0x[\da-f]+)\b/im.exec(info);
  const type = Number(/^[ \t]*inputType=(\S+)/m.exec(info)?.[1]);
  if (!field || field[1] !== view.app || !Number.isSafeInteger(type) || type <= 0 ||
      (type & 15) !== 1 || [0x81, 0x91, 0xe1].includes(type & 0xfff) ||
      sensitiveText.test(info.split('\n').filter(l => /\b(?:hintText|fieldName|label)=/.test(l)).join(' '))) return;
  const selection = /^\s*mCursorSelStart=(-?\d+) mCursorSelEnd=(-?\d+)/m.exec(dump) ??
    /^\s*initialSelStart=(-?\d+) initialSelEnd=(-?\d+)/m.exec(info);
  if (!selection || selection[1] !== selection[2] || Number(selection[1]) < 0) return;
  const served = /^\s*mServedView=(\S+)/m.exec(dump)?.[1];
  return { window: view.window, fieldId: field[2], inputType: type,
    identity: JSON.stringify([view.app, view.window, owner, served, field[2], type]), cursor: Number(selection[1]) };
}

export function androidFocusedInput(adapter: AndroidAdapter): FocusedInput {
  const read = async (view: View, signal: AbortSignal, readback = false) => {
    signal.throwIfAborted();
    const dump = await adapter.shell(['dumpsys', 'input_method'], 4000).catch(() => '');
    signal.throwIfAborted();
    return androidEditor(dump, view, readback);
  };
  return {
    read,
    async locate(view, signal) {
      signal.throwIfAborted();
      const dump = await adapter.shell(['dumpsys', 'activity', 'top'], 4000).catch(() => '');
      signal.throwIfAborted();
      return androidEditorTarget(dump, view);
    },
    async insert(view, editor, text, signal) {
      const ime = 'io.appium.settings/.UnicodeIME';
      const enabled = await adapter.shell(['ime', 'list', '-s'], 4000);
      const wasEnabled = enabled.split(/\r?\n/).includes(ime);
      await adapter.device.checkLock();
      const current = await read(view, signal);
      if (!current || current.identity !== editor.identity || current.cursor !== editor.cursor ||
          await adapter.device.foregroundApp() !== view.app) throw Error('STALE_OBSERVATION');
      signal.throwIfAborted();
      // UiAutomator2's Unicode IME commits the string without using the
      // clipboard, pressing Enter or depending on a WebDriver element ID.
      await adapter.session.dispatch('input', async () => {
        try {
          if (await adapter.session.mobile<boolean>('type', { text }) === false) throw Error('INPUT_NOT_VERIFIED');
        } finally {
          // Appium restores the default keyboard but leaves its helper enabled.
          if (!wasEnabled) await adapter.shell(['ime', 'disable', ime], 4000);
        }
      });
      // A transport receipt isn't a readback. Check cursor movement after
      // the original IME returns. Never retry the write on an uncertain result.
      for (const delay of [100, 200, 400, 700]) {
        await sleep(delay, undefined, { signal });
        const after = await read(view, signal, true);
        if (after && after.identity !== editor.identity) break;
        if (after?.cursor === editor.cursor + text.length &&
            await adapter.device.foregroundApp().catch(() => undefined) === view.app) return;
      }
      throw Error('INPUT_NOT_VERIFIED');
    },
  };
}
