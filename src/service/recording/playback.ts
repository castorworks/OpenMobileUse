import { setTimeout as sleep } from 'node:timers/promises';
import type { Dispatch } from '../../devices/session.js';
import type { Target } from '../../devices/types.js';
import { createPlayback } from '../../features/video/recording-playback.js';
import { openWechatChannels } from '../../automation/tasks/wechat-channels.js';
import type { ServiceDrivers } from '../devices/drivers.js';
import type { RunSessions } from '../runs/sessions.js';
import type { ScreenRecording } from './types.js';

export type Player = ReturnType<typeof createPlayback>;

// Only monitored recordings hold the foreground device session. On iOS the
// same lease keeps the WDA broadcaster alive, even for a plain timed capture.
export function requiresSession(value: ScreenRecording, target: Target) {
  return value.mode === 'video' || value.mode === 'live' || target.platform === 'ios';
}

export async function withPlayer(
  value: ScreenRecording, target: Target, signal: AbortSignal, drivers: ServiceDrivers,
  sessions: RunSessions, verify: () => void, work: (player?: Player) => Promise<void>,
  route?: 'wechatChannels',
) {
  if (!requiresSession(value, target)) return work();
  const { deviceId, id, mode } = value;
  await sessions.withLocks(deviceId, target, id, async dispatch => {
    const check = () => {
      signal.throwIfAborted();
      verify();
      if (sessions.hasPending(deviceId)) throw Error('PENDING_ACTION_REVIEW_REQUIRED');
    };
    let navigating = route === 'wechatChannels';
    const guarded: Dispatch = (kind, perform, confirm) => {
      check();
      const allowed = navigating ? ['launch', 'back', 'tap'] : ['tap', 'swipe'];
      if (mode !== 'video' || !allowed.includes(kind)) throw Error('ACTION_NOT_AUTHORIZED');
      return dispatch(kind, perform, confirm);
    };
    check();
    // An idle preview driver and the recording driver cannot share a port.
    await sessions.takeIdle(id, deviceId, guarded);
    check();
    const opened = await drivers.open(target, guarded, 'foreground', signal, value.durationSeconds + 120);
    try {
      sessions.rememberDriverSession(id, deviceId, opened.owned);
      check();
      if (navigating) {
        await openWechatChannels(opened.device, target.platform + ':' + deviceId, signal);
        navigating = false;
        check();
      }
      const player = mode === 'video' || mode === 'live'
        ? createPlayback(opened.device, target.platform + ':' + deviceId, mode, signal, undefined, value.sameAuthor) : undefined;
      if (!value.detectLoop) await player?.prepare(false, value.fromStart);
      check();
      await work(player);
    } finally {
      // RunSessions marks the device unavailable if it cannot close this
      // driver. Keep any already sealed media and the original stop reason.
      try { await sessions.closeDriverSession(id, deviceId, opened); }
      catch { value.cleanupError = 'DEVICE_SESSION_CLOSE_FAILED'; }
    }
  });
}

// Poll independently of frame arrival. A static end screen may stop producing
// video frames, and it must still stop the recorder.
export async function monitorPlayback(player: Player, value: ScreenRecording, signal: AbortSignal,
  started: () => void, ended: () => void) {
  if (value.fromStart && value.autoCrop && player.finder()) player.beginLoop();
  else if (value.fromStart) await player.prepare(true);
  signal.throwIfAborted();
  started();
  for (;;) {
    await sleep(value.mode === 'video' ? 750 : 2000, undefined, { signal });
    if (await player.ended()) {
      signal.throwIfAborted();
      ended();
      return;
    }
  }
}
