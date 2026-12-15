import type { ScreenDriver, ScreenState } from './types.js';

export async function getLockState(screen: ScreenDriver): Promise<ScreenState> {
  try {
    return await screen.getLockState();
  } catch {
    return { power: 'unknown', lock: 'unknown' };
  }
}

export function checkScreenState(state: ScreenState) {
  if (state.lock === 'authentication') throw Error('DEVICE_AUTH_REQUIRED');
  if (state.power === 'asleep' || state.lock === 'swipe') throw Error('DEVICE_LOCKED');
}
