import type { CommentCloseProof } from '../features/video/comment-panel.js';
import type { ScreenDriver } from '../skills/types.js';

export type Platform = 'harmony' | 'ios' | 'android';
export interface Target {
  platform: Platform;
  id: string;
  model: string;
  available: boolean;
  connection?: string;
  state?: string;
  issue?: string;
}

export type Point = { x: number; y: number };
export type Bounds = { x: number; y: number; width: number; height: number };
export type AndroidCard = { label: string; ancestor: string; bounds: Bounds };
export interface Control {
  id: string;
  labels: string[];
  role: string;
  bounds: Bounds;
  card?: AndroidCard;
  enabled: boolean;
  clickable?: boolean;
  focused: boolean;
  editable: boolean;
  secret: boolean;
  navigation?: boolean;
  checked?: boolean;
  value?: string;
}
export interface View {
  app: string;
  window: string;
  windowIdentity?: string;
  // Live evidence for one focused editor. Never a script selector.
  focusedEditorIdentity?: string;
  width: number;
  height: number;
  rotation: number;
  controls: Control[];
  layout: unknown;
}
export type Selector = {
  id?: string; label?: string; role?: string;
  within?: string; cardX?: number; cardY?: number;
};

export type LaunchStep = ({ kind: 'launch' } | { kind: 'switchApp' }) & {
  app: string; ability?: string; module?: string;
};
export type BackStep = { kind: 'back'; selector?: Selector };
export type WaitStep = {
  kind: 'waitFor';
  selector: Selector;
  state: 'visible' | 'hidden';
  timeoutMs: number;
};
export type CommandStep = Step | BackStep | WaitStep | LaunchStep | { kind: 'goHome' } | { kind: 'dismissKeyboard' };
export type Step =
  | { kind: 'tap'; selector: Selector }
  | { kind: 'tap'; point: Point }
  | { kind: 'swipe'; from: Point; to: Point; duration: number }
  | { kind: 'input'; selector: Selector; text: string; replace: boolean };
export type InstalledApp = { id: string; name?: string };
export interface StepDevice {
  readonly screen?: ScreenDriver;
  // Only an active automation session can opt into recovery. Raw drivers,
  // previews, diagnostics and observation-bound manual steps never do.
  resumeScreen?(): Promise<View>;
  isLocked?(): Promise<boolean>;
  listApps?(): Promise<InstalledApp[]>;
  snapshot(): Promise<View>;
  screenshot(): Promise<Buffer>;
  perform(step: Step, view: View, node?: Control, signal?: AbortSignal, verify?: () => Promise<boolean>):
    Promise<void | CommentCloseProof>;
  back(): Promise<void>;
  goHome?(signal?: AbortSignal): Promise<string>;
  dismissKeyboard?(signal?: AbortSignal): Promise<void>;
  launch(step: LaunchStep, guard?: (targetApp: string) => void, signal?: AbortSignal): Promise<string>;
  foregroundApp(): Promise<string>;
}
