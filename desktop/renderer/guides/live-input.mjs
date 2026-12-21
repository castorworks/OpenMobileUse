const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

// Track only this stretch of desktop input. Never read or infer the
// contents of the phone field before the user started typing.
export function createLiveInput(stream) {
  let text = '', cursor = 0, selected = false, replace = false;
  function edit(key, insert) {
    if (key === 'SelectAll') {
      selected = true;
      return;
    }
    if (insert || key === 'Backspace' || key === 'Delete') {
      if (selected) {
        text = '';
        cursor = 0;
        replace = true;
      } else if (key === 'Backspace' && cursor) {
        const start = graphemes.segment(text).containing(cursor - 1).index;
        text = text.slice(0, start) + text.slice(cursor);
        cursor = start;
      } else if (key === 'Delete' && cursor < text.length) {
        const length = graphemes.segment(text).containing(cursor).segment.length;
        text = text.slice(0, cursor) + text.slice(cursor + length);
      }
      if (insert) {
        text = text.slice(0, cursor) + insert + text.slice(cursor);
        cursor += insert.length;
      }
    } else if (key === 'Home' || (selected && key === 'ArrowLeft')) cursor = 0;
    else if (key === 'End' || (selected && key === 'ArrowRight')) cursor = text.length;
    else if (key === 'ArrowLeft' && cursor) cursor = graphemes.segment(text).containing(cursor - 1).index;
    else if (key === 'ArrowRight' && cursor < text.length)
      cursor += graphemes.segment(text).containing(cursor).segment.length;
    selected = false;
  }

  // IPC replies can arrive out of order. Consume them in dispatch order
  // and discard the edit history, including deleted text, as we go.
  const pending = [];
  function reserve(key) {
    const item = { key };
    pending.push(item);
    return (insert, failed) => {
      Object.assign(item, { done: true, insert, failed });
      while (pending[0]?.done) {
        const next = pending.shift();
        if (!next.failed) edit(next.key, next.insert);
      }
      return text ? { action: 'input', text, replace } : undefined;
    };
  }
  return { stream, reserve };
}
