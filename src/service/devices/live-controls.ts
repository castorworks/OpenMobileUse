import { randomUUID } from 'node:crypto';
import type { Target, View } from '../../devices/types.js';
import { object } from '../../shared/validation.js';
import { ServiceError } from '../../storage/run-store.js';
import type { RunRequest, ServicePrincipal } from '../runs/contracts.js';
import type { BindPreviewTouch, ClipboardCommand, ClipboardSender, PreviewFrame, PreviewTouch, TouchSender } from './live-preview.js';

type ControlReference = { id: string; sequence: number; frame: number; width: number; height: number };
export type ClipboardInput = ControlReference & ClipboardCommand;
export type TouchInput = ControlReference & PreviewTouch & {
  gestureId: string;
  conversationId?: string; conversationETag?: string;
  recordSkill?: boolean;
};

export type TouchChannel = { send: TouchSender; clipboard?: ClipboardSender; signal: AbortSignal };

type Viewer = {
  deviceId: string;
  target: Target;
  principal: ServicePrincipal;
  signal: AbortSignal;
  frame: number;
  format?: PreviewFrame['format'];
  since: number;
  sent: number[];
  touch?: TouchChannel;
  sequence: number;
};

// Only the active connection can refer to this counter. There is no video,
// screenshot or durable observation in this table, including on a static phone.
export class LiveControls {
  private readonly viewers = new Map<string, Viewer>();

  open(deviceId: string, target: Target, principal: ServicePrincipal, signal: AbortSignal,
    notify?: (ready: boolean, clipboard: boolean) => void) {
    signal.throwIfAborted();
    const id = randomUUID();
    const viewer: Viewer = { deviceId, target, principal, signal, frame: 0, since: 0, sent: [], sequence: 0 };
    this.viewers.set(id, viewer);
    let channel: AbortController | undefined;
    const bind: BindPreviewTouch = (send, clipboard) => {
      channel?.abort();
      channel = undefined;
      viewer.touch = undefined;
      if (signal.aborted) return;
      if (send) {
        channel = new AbortController();
        viewer.touch = { send, clipboard, signal: channel.signal };
      }
      notify?.(!!send, !!viewer.touch?.clipboard);
    };
    signal.addEventListener('abort', () => {
      this.viewers.delete(id);
      channel?.abort();
    }, { once: true });
    return {
      id,
      bind: notify ? bind : undefined,
      sent(format: PreviewFrame['format']) {
        if (format !== 'h264' && viewer.format === 'h264' && viewer.touch) bind(undefined);
        viewer.frame++;
        if (format !== viewer.format) {
          viewer.since = viewer.frame;
          viewer.format = format;
        }
        viewer.sent[viewer.frame % 64] = performance.now();
      },
    };
  }

  channel(deviceId: string, principal: ServicePrincipal, input: TouchInput | ClipboardInput, target: Target) {
    // Releasing an existing contact needs no coordinates from an old picture.
    const reference = 'phase' in input && input.phase === 'cancel'
      ? { ...input, frame: this.viewers.get(input.id)?.frame ?? input.frame } : input;
    this.check({ deviceId, kind: 'step', input: { livePreview: reference } }, principal, target);
    const viewer = this.viewers.get(input.id)!;
    if (!viewer.touch || viewer.format !== 'h264') throw new ServiceError(409, 'NATIVE_TOUCH_UNAVAILABLE');
    if (!Number.isSafeInteger(input.sequence) || input.sequence <= viewer.sequence)
      throw new ServiceError(409, 'STALE_OBSERVATION');
    viewer.sequence = input.sequence;
    return viewer.touch;
  }

  // A capture already opens Appium when selecting the phone. Only that
  // viewer can reuse the transport, and only while its stream is still open.
  viewer(request: RunRequest, principal: ServicePrincipal, target: Target) {
    const reference = request.input.livePreview;
    const androidProbe = request.kind === 'diagnose' && target.platform === 'android';
    if (request.kind !== 'capture' && !androidProbe && !object(reference)) return;
    for (const [id, viewer] of this.viewers) {
      if (object(reference) && reference.id !== id) continue;
      if (viewer.deviceId === request.deviceId && viewer.target.id === target.id &&
          viewer.target.platform === target.platform && viewer.principal.subject === principal.subject &&
          viewer.principal.tokenId === principal.tokenId) return viewer.signal;
    }
  }

  check(request: RunRequest, principal: ServicePrincipal, target: Target, createdAt?: string) {
    const { livePreview: reference } = request.input;
    if (reference === undefined) return;
    if (!object(reference) || typeof reference.id !== 'string' || !Number.isSafeInteger(reference.frame) ||
        ![reference.width, reference.height].every(n => typeof n === 'number' && Number.isInteger(n) && n > 0 && n <= 16384))
      throw new ServiceError(422, 'INVALID_STEP');
    const viewer = this.viewers.get(reference.id);
    const frame = reference.frame as number;
    if (!viewer || viewer.deviceId !== request.deviceId || viewer.target.id !== target.id ||
        viewer.target.platform !== target.platform || viewer.principal.subject !== principal.subject ||
        viewer.principal.tokenId !== principal.tokenId || frame < 1 || frame < viewer.since || frame > viewer.frame)
      throw new ServiceError(409, 'STALE_OBSERVATION');
    // Admission allows a little decoder/network lag. The last frame remains
    // valid until superseded, even if no motion has occurred for minutes.
    if (!createdAt && frame !== viewer.frame &&
        (viewer.frame - frame >= 64 || performance.now() - viewer.sent[(frame + 1) % 64] > 1000))
      throw new ServiceError(409, 'STALE_OBSERVATION');
    // Session startup can take time. Never replay a delayed gesture after it.
    if (createdAt && Date.now() - Date.parse(createdAt) > 10_000)
      throw new ServiceError(409, 'STALE_OBSERVATION');
  }
}

// Compare aspect ratios, not pixel counts. Video encoders scale and round
// the short edge; iPhone actions use points while MJPEG uses pixels.
export function checkLiveGeometry(reference: unknown, view: View) {
  if (!object(reference)) throw Error('STALE_OBSERVATION');
  const scale = Number(reference.width) * view.height / (Number(reference.height) * view.width);
  if (!Number.isFinite(scale) || Math.abs(scale - 1) > 0.025) throw Error('STALE_OBSERVATION');
}
