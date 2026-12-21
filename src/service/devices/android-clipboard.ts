import { isUtf8 } from 'node:buffer';
import type { Socket } from 'node:net';
import { canInjectText, maxCopyBytes, maxPasteBytes, typingKeys, validTypingText, type ClipboardSender } from './live-preview.js';

// scrcpy 5.1 INJECT_KEYCODE uses Android KeyEvent codes. Home and End
// move the cursor within the field, not the phone's system navigation.
const keycodes: Record<typeof typingKeys[number], number> = {
  Backspace: 67, Delete: 112, Enter: 66, ArrowLeft: 21, ArrowRight: 22, ArrowUp: 19, ArrowDown: 20,
  Home: 122, End: 123, SelectAll: 29,
};

function keyPress(key: typeof typingKeys[number]) {
  if (!typingKeys.includes(key)) throw Error('INVALID_STEP');
  const data = Buffer.alloc(28);
  for (const offset of [0, 14]) {
    data[offset + 1] = offset ? 1 : 0; // ACTION_DOWN followed by ACTION_UP
    data.writeUInt32BE(keycodes[key], offset + 2);
    if (key === 'SelectAll') data.writeUInt32BE(0x1000, offset + 10); // META_CTRL_ON + A
  }
  return data;
}

function injectText(text: string) {
  const data = Buffer.alloc(5 + text.length);
  data[0] = 1;
  data.writeUInt32BE(text.length, 1);
  data.write(text, 5, 'ascii');
  return data;
}

// A scrcpy SET acknowledgement only confirms dispatch.
function paste(text: string, sequence: bigint) {
  const length = Buffer.byteLength(text);
  if (!length) throw Error('CLIPBOARD_EMPTY');
  if (length > maxPasteBytes) throw Error('CLIPBOARD_TOO_LARGE');
  const data = Buffer.alloc(14 + length);
  data[0] = 9;
  data.writeBigUInt64BE(sequence, 1);
  data[9] = 1; // Also inject KEYCODE_PASTE.
  data.writeUInt32BE(length, 10);
  data.write(text, 14);
  return data;
}

type Request = {
  sequence?: bigint;
  older: number;
  timer: NodeJS.Timeout;
  resolve(text?: string): void;
  reject(error: Error): void;
};

export class ScrcpyClipboard {
  private closed = false;
  private sequence = 0n;
  private unanswered = 0;
  private pending?: Request;
  private header?: Buffer;

  constructor(private readonly socket: Socket) {
    socket.on('readable', this.read);
  }

  readonly send: ClipboardSender = async command => {
    if (this.closed || this.pending || !this.socket.writable || this.socket.writableNeedDrain)
      throw Error('CLIPBOARD_UNAVAILABLE');
    let sequence: bigint | undefined, packet: Buffer;
    if (command.action === 'copy') {
      sequence = 0n;
      packet = Buffer.of(8, 1); // GET + COPY
    } else if (command.action === 'key') {
      packet = keyPress(command.key);
    } else if (command.action === 'type' || command.action === 'paste') {
      if (command.action === 'type' && !validTypingText(command.text)) throw Error('INVALID_INPUT_TEXT');
      // Android's virtual key map covers printable ASCII. Commit an IME
      // result as a single paste on the phone when it contains Unicode.
      if (command.action === 'type' && canInjectText(command.text)) packet = injectText(command.text);
      else {
        sequence = ++this.sequence;
        packet = paste(command.text, sequence);
      }
    } else throw Error('INVALID_STEP');
    return new Promise<string | undefined>((resolve, reject) => {
      const timer = setTimeout(() => this.finish(sequence === 0n ? 'CLIPBOARD_EMPTY' : 'CLIPBOARD_UNAVAILABLE'), 1500);
      const request = this.pending = { sequence, older: this.unanswered, timer, resolve, reject };
      if (sequence === 0n) this.unanswered++;
      try {
        // Key and text injection have no device ACK. Complete on the
        // socket write callback, even when the kernel applies backpressure.
        if (sequence === undefined) this.socket.write(packet, error => {
          if (this.pending === request) this.finish(error ? 'CLIPBOARD_UNAVAILABLE' : undefined);
        });
        else this.socket.write(packet);
      } catch { this.close(); }
    });
  };

  private finish(error?: string, text?: string) {
    const current = this.pending;
    if (!current) return;
    this.pending = undefined;
    clearTimeout(current.timer);
    if (error) current.reject(Error(error));
    else current.resolve(text);
  }

  private readonly read = () => {
    let confirm: Request | undefined;
    while (!this.closed) {
      // Read complete fields across TCP fragments. The 5-byte prefix holds
      // either a clipboard length or the upper half of the ACK sequence.
      const header = this.header ??= this.socket.read(5);
      if (!header) break;
      if (header.length !== 5 || header[0] > 1) return this.close();
      const size = header[0] === 1 ? 4 : header.readUInt32BE(1);
      if (size > maxCopyBytes) return this.close('CLIPBOARD_TOO_LARGE');
      const body: Buffer | null = size ? this.socket.read(size) : Buffer.alloc(0);
      if (!body) break;
      if (body.length !== size) return this.close();
      this.header = undefined;
      const current = this.pending;
      if (header[0] === 1) {
        if (current?.sequence && Buffer.concat([header, body]).readBigUInt64BE(1) === current.sequence) {
          this.unanswered = 0; // The FIFO reply queue has passed all earlier GETs.
          this.finish();
        }
        continue;
      }
      if (!this.unanswered) continue;
      this.unanswered--;
      if (current?.sequence !== 0n) continue;
      // GET has no sequence and an empty phone may send nothing. After
      // timeouts, at most one late reply can arrive per unanswered GET.
      // Discard that many before accepting text for the new request.
      if (current.older > 0) {
        current.older--;
        confirm = current;
      } else if (!body.length) this.finish('CLIPBOARD_EMPTY');
      else if (!isUtf8(body)) this.finish('CLIPBOARD_UNAVAILABLE');
      else this.finish(undefined, body.toString());
    }
    if (confirm && this.pending === confirm) {
      // A discarded reply may already have been fresh. Read again without
      // pressing COPY twice or modifying the phone's clipboard.
      this.unanswered++;
      try { this.socket.write(Buffer.of(8, 0)); }
      catch { this.close(); }
    }
  };

  close(error = 'CLIPBOARD_UNAVAILABLE') {
    if (this.closed) return;
    this.closed = true;
    this.finish(error);
    this.header = undefined;
    this.socket.off('readable', this.read);
    this.socket.resume();
  }
}
