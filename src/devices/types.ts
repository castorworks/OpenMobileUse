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
  // Native evidence that this editor is rendering a placeholder, not input.
  showingHint?: boolean;
  navigation?: boolean;
  checked?: boolean;
  value?: string;
}
export interface View {
  app: string;
  window: string;
  windowIdentity?: string;
  // An Android screenshot with no native hierarchy. Ordinary conversation
  // gestures use this frame directly. Replay and API steps still check pixels.
  visualFallback?: { fingerprint: string };
  // Display pixels reserved by Android, verified on both sides of the PNG.
  visualStatusBarHeight?: number;
  // Recognition only, in action coordinates. Zero vetoes an ambiguous inset.
  // This hint never authorizes a gesture or changes the visual fingerprint.
  recognitionStatusBarHeight?: number;
  // Android confirmed a hidden keyboard and no active editor around this frame.
  visualEditorInactive?: boolean;
  // Normalized bounds of an autoplay preview excluded from the stable pixels.
  visualMotion?: { left: number; top: number; right: number; bottom: number };
  // Live evidence for one focused editor, valid only for this observation.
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
export type EditCommand = 'selectAll' | 'copy' | 'cut' | 'paste';
export type CommandStep = Step | BackStep | WaitStep | LaunchStep | { kind: 'goHome' } | { kind: 'dismissKeyboard' }
  | { kind: 'placeCursor'; point: Point }
  | { kind: 'editMenu'; commandName: EditCommand };
export type Step =
  | { kind: 'recentApps' }
  | { kind: 'tap'; selector: Selector }
  | { kind: 'tap'; point: Point }
  | { kind: 'longPress'; point: Point; duration: number }
  | { kind: 'doubleTap'; point: Point }
  | { kind: 'drag'; from: Point; to: Point; duration: number }
  | { kind: 'swipe'; from: Point; to: Point; duration: number }
  | { kind: 'input'; selector: Selector; text: string; replace: boolean };
export type InstalledApp = { id: string; name?: string };
// A live IME identity is valid only for the current observation. Record only
// the stable field attributes, never the window token or editor instance.
export type FocusedEditor = {
  window: string; fieldId: string; inputType: number;
  identity: string; cursor: number;
};
export type EditorTarget = { window: string; id: string; point: Point };
export interface FocusedInput {
  locate?(view: View, signal: AbortSignal): Promise<EditorTarget | undefined>;
  read(view: View, signal: AbortSignal): Promise<FocusedEditor | undefined>;
  insert(view: View, editor: FocusedEditor, text: string, signal: AbortSignal): Promise<void>;
}
export interface StepDevice {
  readonly focusedInput?: FocusedInput;
  readonly screen?: ScreenDriver;
  // Only an active automation session can opt into recovery. Raw drivers,
  // previews, diagnostics and observation-bound manual steps never do.
  resumeScreen?(): Promise<View>;
  isLocked?(): Promise<boolean>;
  listApps?(options?: { includeNames?: boolean }): Promise<InstalledApp[]>;
  snapshot(): Promise<View>;
  screenshot(): Promise<Buffer>;
  perform(step: Step, view: View, node?: Control, signal?: AbortSignal, verify?: () => Promise<boolean>):
    Promise<void | CommentCloseProof>;
  back(signal?: AbortSignal): Promise<void>;
  goHome?(signal?: AbortSignal): Promise<string>;
  dismissKeyboard?(signal?: AbortSignal): Promise<void>;
  launch(step: LaunchStep, guard?: (targetApp: string) => void, signal?: AbortSignal): Promise<string>;
  foregroundApp(): Promise<string>;
}
