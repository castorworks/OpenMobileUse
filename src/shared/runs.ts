import type { Impact } from '../execution/intent.js';
import type { RecordingOptions } from '../service/recording/types.js';

export const kinds = ['capture', 'diagnose', 'step', 'chat', 'agent', 'replay'] as const;
export type RunKind = typeof kinds[number];
export type ActionConstraints = {
  mode?: 'observe' | 'read' | 'operate';
  forbiddenEffects?: readonly Impact[];
};

// Shared by the client and the scheduler. OpenAPI validates nested task,
// demonstration and step payloads before service-specific checks.
type ModelOptions = { modelProfile?: string; useImages?: boolean; screenRecording?: RecordingOptions };
type RunInputs = {
  capture: { includeLayout?: boolean; includeRefs?: boolean; includeIcons?: boolean; reconcilePendingActions?: boolean };
  diagnose: Record<string, never>;
  step: { step: Record<string, unknown>; observationId?: string; conversationId?: string; conversationETag?: string;
    recordSkill?: boolean; livePreview?: { id: string; width: number; height: number; frame: number } };
  chat: ModelOptions & { message: string; guideRef?: { id: string; version: number }; conversationId?: string;
    conversationETag?: string; constraints?: ActionConstraints; record?: boolean; maxContinuations?: number; maxModelCalls?: number };
  agent: ModelOptions & { repeat?: number } & ({ taskId: string } | { task: unknown });
  replay: { recording: unknown };
};
export type RunRequest = {
  deviceId: string;
  onBusy?: 'reject' | 'queue';
  startWithinMs?: number;
  timeoutMs?: number;
  preview?: boolean;
} & { [K in RunKind]: { kind: K; input: RunInputs[K] & Record<string, unknown> } }[RunKind];
