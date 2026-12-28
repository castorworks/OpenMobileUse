import type { NavigationAnchor } from '../../perception/image/matching.js';
import type { CollectedItem } from './item-collection.js';
import type { GoalSnapshot } from './legacy-goals.js';
import type { RankedSearch } from './item-request.js';
import type { SavedEvidence } from './evidence-notes.js';
import type { GoalPlan } from './goal-plan.js';
import type { ExecutionTrace } from './task-verifier.js';
import type { ActionConstraints } from './intent.js';

// Only the service creates this state. Plan summaries are untrusted text.
// Never restore a screenshot, executable action, target or observation token.
export type Checkpoint = {
  request: string;
  // A navigation-only checkpoint never grants permission to start a recorder.
  recordingPending?: 'explicit' | 'review';
  constraints?: ActionConstraints;
  collection?: RankedSearch;
  goals?: GoalSnapshot;
  notes?: string[];
  evidence?: SavedEvidence[];
  goalPlan?: GoalPlan;
  trace?: ExecutionTrace;
  wroteState?: boolean;
  items?: CollectedItem[];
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
