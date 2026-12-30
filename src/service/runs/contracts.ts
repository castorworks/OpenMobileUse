import type { NavigationAnchor } from '../../perception/image/matching.js';
import type { ModelProfile } from '../../ai/models/chat.js';
import type { Checkpoint } from '../../ai/conversation/continuation.js';
import type { ConversationGuide } from '../../ai/conversation/context.js';
import type { DemonstrationStep } from '../../automation/recording/step.js';
import type { Platform } from '../../devices/types.js';
import type { RunData, RunRow, TerminalStatus } from '../../storage/run-store.js';
import type { RunRequest } from '../../shared/runs.js';
export type { RunRequest };
import type { NativeDriverOptions, ServiceDevice, ServiceDrivers } from '../devices/drivers.js';
import type { RecordingCommand } from '../recording/commands.js';

export type ServicePrincipal = { subject: string; tokenId?: string };
export type GuideRef = Pick<ConversationGuide, 'id' | 'version'>;
type ConversationLink = {
  id: string;
  turn: number;
  dialogue?: { user: string; assistant?: string; reason?: string }[];
  remainingSteps?: number;
};
export interface RunResources {
  chatGuide?(principal: ServicePrincipal, platform: Platform, query: string, ref?: GuideRef): ConversationGuide | undefined;
  continuationTag?(principal: ServicePrincipal, id: string, turn: number): string | undefined;
  beginConversation?(principal: ServicePrincipal, request: RunRequest, runId: string): ConversationLink;
  conversationDialogue?(principal: ServicePrincipal, id: string, turn: number, contextBytes?: number):
    NonNullable<ConversationLink['dialogue']>;
  navigationAnchors?(principal: ServicePrincipal, id: string, app: string): NavigationAnchor[];
  previousCheckpoint?(principal: ServicePrincipal, id: string, turn: number): Checkpoint | undefined;
  checkpoint?(id: string, runId: string, state: Checkpoint): void;
  recordConversationStep?(item: { id: string; turn: number; runId: string; step: DemonstrationStep }): void;
  completeConversation?(item: {
    id: string; turn: number; runId: string; status: TerminalStatus;
    answer?: string; reason?: string; replyRequested?: boolean;
    guideRef?: Pick<ConversationGuide, 'id' | 'version' | 'name'>;
  }): number | undefined;
}
export type { ModelProfile } from '../../ai/models/chat.js';
export interface RunServiceOptions {
  data: RunData;
  artifactDir: string;
  drivers?: ServiceDrivers;
  driverOptions?: NativeDriverOptions;
  profiles?: ModelProfile[];
  resources?: RunResources;
  authorized?(principal: ServicePrincipal, request: RunRequest): boolean | void;
  authorizeRecording?(principal: ServicePrincipal, deviceId: string): void;
  limits?: Partial<{
    requestBytes: number; queuePerDevice: number; observationTtlMs: number;
    maximumTimeoutMs: number; defaultTimeoutMs: number; defaultMaxModelCalls: number;
    runRetentionMs: number; eventRetentionMs: number; screenshotRetentionMs: number; runHistoryLimit: number;
  }>;
}

export type RunLimits = Required<NonNullable<RunServiceOptions['limits']>>;

// Persist the serializable plan only. A fresh driver and signal are supplied
// after the scheduler claims a queued job and acquires all transport locks.
export type Job = {
  recordingCommand?: RecordingCommand;
  task?: unknown;
  modelProfile?: string;
  locatorProfile?: string;
  conversation?: ConversationLink;
};

export interface LiveRun {
  row: RunRow;
  request: RunRequest;
  job: Job;
  platform: Platform;
  device: ServiceDevice;
  signal: AbortSignal;
}

export function json<T>(value: string): T {
  return JSON.parse(value) as T;
}
