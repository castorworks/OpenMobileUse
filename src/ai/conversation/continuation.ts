import type { NavigationAnchor } from '../../perception/image/matching.js';
import type { GoalSnapshot } from './goals.js';
import type { RankedSearch } from './item-request.js';

// Only the service creates this state. No screenshots, selectors, coordinates,
// tool arguments, model replies or observation tokens survive a handover.
export type Checkpoint = {
  request: string;
  collection?: RankedSearch;
  goals?: GoalSnapshot;
  notes?: string[];
  attempted?: string[];
  lastAction?: string;
  review?: boolean;
};
export type Continuation = {
  previous?: Checkpoint;
  navigationAnchors?(app: string): NavigationAnchor[];
  save(state: Checkpoint): void;
};
export function continuationReply(message: string) {
  const reply = message.trim();
  if (/^(?:继续(?:执行)?|continue|resume)[。！!.]?$/i.test(reply)) return 'resume';
  if (/^(?:(?:手机)?(?:已(?:经)?解锁了?|解锁了)|(?:phone )?unlocked)[。！!.]?$/i.test(reply)) return 'unlock';
}

export function continuing(message: string, previousReason?: string) {
  const reply = continuationReply(message);
  // An unlock acknowledgement only answers a lock reported by the host.
  // Never infer permission to resume from a previous assistant message.
  return reply === 'resume' || (reply === 'unlock' &&
    (previousReason === 'DEVICE_LOCKED' || previousReason === 'DEVICE_AUTH_REQUIRED'));
}
