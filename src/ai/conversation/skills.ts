import type { SkillCandidate } from '../../automation/workflows/catalog.js';
import type { Platform, StepDevice } from '../../devices/types.js';
import { tool } from '../tools/definitions.js';

type SkillResult = { steps: number; bluetooth?: boolean };
export type ConversationSkills = {
  discover(query: string): Promise<SkillCandidate[]>;
  run(skill: SkillCandidate, signal: AbortSignal, verify: () => Promise<void>,
    protect?: ProtectDevice): Promise<SkillResult>;
};
export type ProtectDevice = <T extends StepDevice>(device: T) => T;
export type SkillReceipt = SkillResult & { id: string; version: number; status: 'succeeded' };

export function skillSummary({ id, version, title, description }: SkillCandidate) {
  // Explicit projection keeps local fingerprints, matching terms and any
  // future host-only fields out of the provider's request and history.
  return { id, version, title: title.slice(0, 120), description: description?.slice(0, 240) };
}

export function skillTool(token: string, choices: SkillCandidate[]) {
  const entry = tool(token, 'run_skill', 'Run one listed workflow for the current request and return its verified result.', {
    skillId: [...new Set(choices.map(item => item.id))],
  });
  const schema = entry.function.parameters;
  schema.properties.skillVersion = { type: 'integer', enum: [...new Set(choices.map(item => item.version))] };
  schema.required.push('skillVersion');
  return entry;
}

// One instance per user turn. Never use model-generated text, prior turns or
// phone content as the discovery query. Each workflow can run at most once.
export class SkillTurn {
  private candidates?: SkillCandidate[];
  private readonly attempted = new Set<string>();
  last?: SkillReceipt;

  constructor(private readonly source?: ConversationSkills, private readonly protect?: ProtectDevice,
    prior: readonly string[] = []) {
    for (const id of prior) this.attempted.add(id);
  }

  get attemptedIds() { return [...this.attempted]; }

  async choices(query: string, platform: Platform) {
    if (!this.source) return [];
    this.candidates ??= (await this.source.discover(query))
      .filter(skill => skill.platforms.includes(platform)).slice(0, 5);
    return this.candidates.filter(skill => !this.attempted.has(skill.id));
  }

  async run(skill: SkillCandidate, signal: AbortSignal, verify: () => Promise<void>): Promise<SkillReceipt> {
    signal.throwIfAborted();
    if (!this.source || !this.candidates?.includes(skill) || this.attempted.has(skill.id))
      throw Error('TOOL_UNAVAILABLE');
    this.attempted.add(skill.id);
    const { steps, bluetooth } = await this.source.run(skill, signal, verify, this.protect);
    signal.throwIfAborted();
    this.last = { id: skill.id, version: skill.version, status: 'succeeded', steps, bluetooth };
    return this.last;
  }
}
