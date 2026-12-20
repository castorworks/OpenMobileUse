import type { NavigationAnchor } from '../../perception/image/matching.js';
import type { ModelProfile } from '../../ai/models/chat.js';
import type { Checkpoint } from '../../ai/conversation/continuation.js';
import type { PortableStep } from '../../automation/runner.js';
import type { SkillCandidate } from '../../automation/workflows/catalog.js';
import type { Platform } from '../../devices/types.js';
import type { RunData, RunKind, RunRow, TerminalStatus } from '../../storage/run-store.js';
import type { NativeDriverOptions, ServiceDevice, ServiceDrivers } from '../devices/drivers.js';

export type RunRequest = {
  deviceId: string;
  kind: RunKind;
  input: Record<string, unknown>;
  onBusy?: 'reject' | 'queue';
  startWithinMs?: number;
  timeoutMs?: number;
  preview?: boolean;
};
export type ServicePrincipal = { subject: string; tokenId?: string };
type ConversationLink = {
  id: string;
  turn: number;
  dialogue?: { user: string; assistant?: string; reason?: string }[];
  remainingSteps?: number;
};
export interface RunResources {
  chatSkills?(principal: ServicePrincipal, platform: Platform): {
    discover(query: string): Promise<SkillCandidate[]>;
    resolve(candidate: SkillCandidate): Promise<unknown>;
  } | undefined;
  resolveSkill?(id: string, version: number, platform: Platform, skillArgs?: Record<string, string>): Promise<unknown>;
  resolveScript?(principal: ServicePrincipal, id: string, etag?: string): unknown;
  scriptTitle?(principal: ServicePrincipal, id: string): string;
  beginConversation?(principal: ServicePrincipal, request: RunRequest, runId: string): ConversationLink;
  conversationDialogue?(principal: ServicePrincipal, id: string, turn: number, contextBytes?: number):
    NonNullable<ConversationLink['dialogue']>;
  navigationAnchors?(principal: ServicePrincipal, id: string, app: string): NavigationAnchor[];
  previousCheckpoint?(principal: ServicePrincipal, id: string, turn: number): Checkpoint | undefined;
  checkpoint?(id: string, runId: string, state: Checkpoint): void;
  recordConversationStep?(item: { id: string; turn: number; runId: string; step: PortableStep }): void;
  completeConversation?(item: {
    id: string; turn: number; runId: string; status: TerminalStatus;
    answer?: string; reason?: string; replyRequested?: boolean;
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
  limits?: Partial<{
    requestBytes: number; queuePerDevice: number; observationTtlMs: number;
    maximumTimeoutMs: number; defaultTimeoutMs: number;
    runRetentionMs: number; eventRetentionMs: number; screenshotRetentionMs: number; runHistoryLimit: number;
  }>;
}

export type RunLimits = Required<NonNullable<RunServiceOptions['limits']>>;

// Persist the serializable plan only. A fresh driver and signal are supplied
// after the scheduler claims a queued job and acquires all transport locks.
export type Job = {
  inlineSkill?: boolean;
  script?: unknown;
  task?: unknown;
  modelProfile?: string;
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
