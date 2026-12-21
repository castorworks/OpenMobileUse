const editingKeys = new Set([
  'Backspace', 'Delete', 'Enter', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End',
]);

// Printable characters come from the host's text editor. Keydown is only
// for editing commands so that IME candidates and dead keys stay local.
export function bindLiveKeyboard(editor, { available, ready, shortcut, send }) {
  let composing = false;
  function reset() {
    composing = false;
    editor.value = '';
  }

  function focus(event) {
    if (!available() || !ready()) return;
    if (event) {
      event.preventDefault();
      editor.style.left = event.clientX + 'px';
      editor.style.top = event.clientY + 'px';
    }
    editor.focus({ preventScroll: true });
  }

  function commit(text) {
    reset();
    if (text && available() && ready()) return send({ action: 'type', text });
  }
  editor.onblur = reset;
  editor.addEventListener('compositionstart', () => { composing = available() && ready(); });
  editor.addEventListener('compositionend', event => {
    if (composing) commit(event.data);
    else reset();
  });
  editor.oninput = event => {
    if (composing || event.isComposing) return;
    // Some IMEs deliver a final composition input after compositionend.
    if (event.inputType === 'insertText' || event.inputType === 'insertReplacementText')
      return commit(event.data ?? editor.value);
    reset();
  };
  // Only the guarded shortcut bridge may transfer clipboard text.
  editor.onpaste = editor.oncopy = editor.oncut = editor.ondrop = event => event.preventDefault();
  editor.onkeydown = event => {
    if (composing || event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
    if (event.ctrlKey || event.metaKey) {
      if (event.key.toLowerCase() !== 'a' || event.ctrlKey === event.metaKey || event.altKey || event.shiftKey)
        return shortcut(event);
      event.preventDefault();
      if (!event.repeat && available() && ready()) return send({ action: 'key', key: 'SelectAll' });
      return;
    }
    if (event.altKey || !editingKeys.has(event.key)) return;
    event.preventDefault();
    if (event.shiftKey || (event.key === 'Enter' && event.repeat) || !available() || !ready()) return;
    return send({ action: 'key', key: event.key });
  };
  return {
    focus,
    sync() {
      editor.hidden = !available();
      if (editor.hidden || !ready()) reset();
    },
  };
}
