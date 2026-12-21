export type PreviewTouch = {
  phase: 'down' | 'move' | 'up' | 'cancel';
  x: number;
  y: number;
  width: number;
  height: number;
};

// MOVE is fire-and-forget. A driver that queues a release behind earlier
// samples returns a promise until the release has reached the transport.
export type TouchSender = (event: PreviewTouch) => void | Promise<void>;
export const typingKeys = [
  'Backspace', 'Delete', 'Enter', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'SelectAll',
] as const;
export type KeyboardCommand = { action: 'type'; text: string } | { action: 'key'; key: typeof typingKeys[number] };
export type ClipboardCommand = { action: 'copy' } | { action: 'paste'; text: string } | KeyboardCommand;

// scrcpy 5.1 INJECT_TEXT. Control keys must be submitted explicitly.
export const maxTypingBytes = 300;
export function canInjectText(text: string): boolean {
  return /^[ -~]+$/.test(text);
}

export function validTypingText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= maxTypingBytes &&
    !/[\p{Cc}\p{Cs}]/u.test(value);
}

// scrcpy 5.1 caps messages, including each direction's header, at 256 KiB.
export const maxPasteBytes = (1 << 18) - 14;
export const maxCopyBytes = (1 << 18) - 5;
export type ClipboardSender = (command: ClipboardCommand) => Promise<string | undefined>;
export type BindPreviewTouch = (send: TouchSender | undefined, clipboard?: ClipboardSender) => void;

// Live gestures refer to the displayed frame by number. Its bytes never
// become a verified observation or a recording step.
export type PreviewFrame = {
  format: 'jpeg' | 'png' | 'h264';
  data: Buffer;
  keyFrame?: boolean;
};
