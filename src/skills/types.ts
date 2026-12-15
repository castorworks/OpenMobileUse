export type ScreenState = {
  power: 'awake' | 'asleep' | 'unknown';
  lock: 'unlocked' | 'swipe' | 'authentication' | 'unknown';
};

export interface ScreenDriver {
  getLockState(): Promise<ScreenState>;
  wakeScreen?(signal?: AbortSignal): Promise<void>;
  dismissLockScreen?(signal?: AbortSignal): Promise<void>;
}
