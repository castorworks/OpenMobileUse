import type { GoalSnapshot } from './goals.js';

// Only the service creates this state. No screenshots, selectors, coordinates,
// tool arguments, model replies or observation tokens survive a handover.
export type Checkpoint = {
  request: string;
  goals?: GoalSnapshot;
  notes?: string[];
  attempted?: string[];
  lastAction?: string;
  review?: boolean;
};
export type Continuation = {
  previous?: Checkpoint;
  save(state: Checkpoint): void;
};
export function continuing(message: string) {
  return /^(?:继续(?:执行)?|continue|resume)[。！!.]?$/i.test(message.trim());
}
