import { once } from 'node:events';
import { createConnection, type Socket } from 'node:net';
import type { View } from '../../devices/types.js';
import { ScrcpyClipboard } from './android-clipboard.js';
import type { BindPreviewTouch, PreviewTouch } from './live-preview.js';

export function androidTouchView(windows: string, displayOnly = false): View {
  // The encoder's virtual display may be listed first. Replay always uses
  // the focused device display, never the downscaled video dimensions.
  const display = windows.split(/(?=^[ \t]*Display: mDisplayId=)/m)
    .find(section => /^[ \t]*Display: mDisplayId=0\b/.test(section)) ?? '';
  const app = /mCurrentFocus=Window\{[^}\n]*?\s([\w.]+)\//.exec(display)?.[1] ?? '';
  const size = /DisplayFrames\s+w=(\d+)\s+h=(\d+)\s+r=(?:ROTATION_)?(\d+)/.exec(display);
  if (!size || !Number(size[1]) || !Number(size[2]))
    throw Error(displayOnly ? 'DISPLAY_GEOMETRY_UNAVAILABLE' : 'TOUCH_RECORDING_UNAVAILABLE');
  if (!displayOnly && !app) throw Error('TOUCH_RECORDING_UNAVAILABLE');
  const angle = Number(size[3]);
  return { app, window: app, width: Number(size[1]), height: Number(size[2]),
    rotation: angle < 4 ? angle * 90 : angle, controls: [], layout: undefined };
}

// scrcpy 5.1 app/src/control_msg.c, INJECT_TOUCH_EVENT. The position belongs
// to the decoded video. The device maps it to the display and rejects events
// whose screen size no longer matches after rotation.
function packet({ phase, x, y, width, height }: PreviewTouch) {
  const action = ['down', 'up', 'move', 'cancel'].indexOf(phase);
  if (action < 0 || ![x, y].every(value => Number.isFinite(value) && value >= 0 && value <= 1) ||
      ![width, height].every(value => Number.isInteger(value) && value > 0 && value <= 16384))
    throw Error('INVALID_STEP');
  const data = Buffer.alloc(32);
  data[0] = 2;
  data[1] = action;
  data.writeBigInt64BE(-2n, 2); // SC_POINTER_ID_GENERIC_FINGER
  data.writeUInt32BE(Math.round(x * (width - 1)), 10);
  data.writeUInt32BE(Math.round(y * (height - 1)), 14);
  data.writeUInt16BE(width, 18);
  data.writeUInt16BE(height, 20);
  if (phase === 'down' || phase === 'move') data.writeUInt16BE(0xffff, 22);
  // Finger events leave the action button and mouse button mask at zero.
  return data;
}

export class ScrcpyTouch {
  private socket?: Socket;
  private clipboard?: ScrcpyClipboard;
  private video?: Socket;
  private enabled = false;
  private closed = false;
  private held?: PreviewTouch;

  constructor(private readonly bind: BindPreviewTouch, private readonly signal: AbortSignal) {
    signal.addEventListener('abort', this.close, { once: true });
  }

  async connect(port: number, video: Socket, startup: AbortSignal) {
    startup.throwIfAborted();
    this.video = video;
    video.once('close', this.close);
    // The video socket already consumed the one dummy byte. With audio
    // disabled, the second connection to this same forward is control.
    const socket = this.socket = createConnection({ host: '127.0.0.1', port });
    socket.setNoDelay(true);
    socket.on('error', this.close);
    socket.once('end', this.close);
    socket.once('close', this.close);
    this.clipboard = new ScrcpyClipboard(socket);
    await once(socket, 'connect', { signal: startup });
    startup.throwIfAborted();
  }

  // ADB can accept TCP before the remote endpoint accepts control. The
  // first actual picture proves the server finished accepting both sockets.
  enable() {
    if (this.closed || !this.socket?.writable) throw Error('NATIVE_TOUCH_UNAVAILABLE');
    if (this.enabled) return;
    this.enabled = true;
    this.bind(this.send, this.clipboard?.send);
  }

  private readonly send = (event: PreviewTouch) => {
    const socket = this.socket;
    if (!this.enabled || !socket?.writable || socket.writableNeedDrain) {
      this.close();
      throw Error('NATIVE_TOUCH_UNAVAILABLE');
    }
    if (event.phase === 'cancel' && !this.held) return;
    if (event.phase === 'down' ? this.held : !this.held) throw Error('INVALID_STEP');
    if (this.held && (event.width !== this.held.width || event.height !== this.held.height)) {
      this.send({ ...this.held, phase: 'cancel' });
      throw Error('STALE_OBSERVATION');
    }
    const data = packet(event);
    try {
      // scrcpy has no touch acknowledgement. Never retry a write on another
      // connection, even if this socket closes before its write drains.
      socket.write(data);
      this.held = event.phase === 'down' || event.phase === 'move' ? { ...event } : undefined;
    } catch {
      this.close();
      throw Error('NATIVE_TOUCH_UNAVAILABLE');
    }
  };

  readonly close = () => {
    if (this.closed) return;
    this.closed = true;
    this.enabled = false;
    this.clipboard?.close();
    this.signal.removeEventListener('abort', this.close);
    const socket = this.socket;
    try {
      if (socket?.writable && !socket.connecting) {
        // ACTION_CANCEL abandons the gesture without committing a tap.
        if (this.held) socket.write(packet({ ...this.held, phase: 'cancel' }));
        socket.setTimeout(250, () => socket.destroy());
        socket.destroySoon();
      } else socket?.destroy();
    } catch { socket?.destroy(); }
    this.held = undefined;
    this.bind(undefined);
    this.video?.destroy();
  };
}
