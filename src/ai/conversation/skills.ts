import type { SkillCandidate } from '../../automation/workflows/catalog.js';
import { isGestureSkill, validateSkillArguments, type SkillArguments } from '../../automation/workflows/parameters.js';
import type { Platform, StepDevice, View } from '../../devices/types.js';
import { pointInView, containsPoint, visibleCenter } from '../../execution/selectors.js';
import type { screenControls } from './perception.js';
import { tool } from '../tools/definitions.js';

type SkillResult = { steps: number; bluetooth?: boolean; home?: string; launch?: { name: string; app: string }; needsScreen?: boolean };
export type ConversationSkills = {
  local?: Pick<SkillCandidate, 'id' | 'version'>;
  discover(query: string): Promise<SkillCandidate[]>;
  run(skill: SkillCandidate, signal: AbortSignal, verify: () => Promise<View | void>,
    protect?: ProtectDevice): Promise<SkillResult>;
};
export type ProtectDevice = <T extends StepDevice>(device: T) => T;
export type SkillReceipt = Omit<SkillResult, 'home' | 'launch'> & { id: string; version: number; status: 'succeeded' };

function gestureFields(skill: SkillCandidate) {
  return isGestureSkill(skill.id) && !skill.skillArgs ? Object.keys(skill.parameters ?? {}) : [];
}

export function skillSummary(skill: SkillCandidate) {
  const { id, version, title, description } = skill;
  const fields = gestureFields(skill);
  // Explicit projection keeps local fingerprints, matching terms and any
  // future host-only fields out of the provider's request and history.
  return { id, version, title: title.slice(0, 120), description: description?.slice(0, 240),
    ...(fields.length && { gestureFields: fields }) };
}

export function skillTool(token: string, choices: SkillCandidate[]) {
  const entry = tool(token, 'run_skill', 'Run one listed workflow for the current request, then check the new screen.', {
    skillId: [...new Set(choices.map(item => item.id))],
  });
  const schema = entry.function.parameters;
  schema.properties.skillVersion = { type: 'integer', enum: [...new Set(choices.map(item => item.version))] };
  schema.required.push('skillVersion');
  const fields = choices.map(gestureFields);
  for (const name of new Set(fields.flat())) {
    schema.properties[name] = name === 'durationMs' ? { type: 'integer', minimum: 100, maximum: 3000 } :
      { type: 'number', minimum: 0, maximum: 1 };
    if (fields.every(keys => keys.includes(name))) schema.required.push(name);
  }
  return entry;
}

// Only these built-in touch skills accept model-selected geometry. Text,
// selectors and menu commands must never be taken from a model's arguments.
export function gestureArguments(skill: SkillCandidate, call: Record<string, unknown>, view: View,
  visible: { ref: string }[], targets: ReturnType<typeof screenControls>['targets'], hasImage: boolean) {
  const fields = gestureFields(skill);
  const supplied = Object.keys(call).filter(k => !['observationId', 'skillId', 'skillVersion'].includes(k));
  if (supplied.length !== fields.length || supplied.some(key => !fields.includes(key))) return false;
  if (!fields.length) return;
  const args: SkillArguments = {};
  for (const key of fields) {
    const value = call[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) return false;
    args[key] = String(value);
  }
  try { validateSkillArguments(skill.parameters, args, skill.id); } catch { return false; }
  const points = 'x' in args ? [{ x: +args.x, y: +args.y }] :
    [{ x: +args.fromX, y: +args.fromY }, { x: +args.toX, y: +args.toY }];
  const pixels = points.map(p => pointInView(view, p));
  if (pixels.length === 2 && pixels[0].x === pixels[1].x && pixels[0].y === pixels[1].y) return false;
  // Without a screenshot, never let the model guess a point outside
  // visible controls, including controls removed by context trimming.
  const nodes = visible.flatMap(({ ref }) => targets.get(ref)?.node ?? []).filter(n => n.enabled);
  if (!hasImage && pixels.some(p => !nodes.some(n => containsPoint(n.bounds, p)))) return false;
  if (skill.id === 'omu.local-scroll' && !hasImage &&
      !nodes.some(n => pixels.every(p => containsPoint(n.bounds, p)))) return false;
  return args;
}

export function gestureControls(view: View, { controls, targets }: ReturnType<typeof screenControls>) {
  const ratio = (v: number, size: number) => +Math.min(1, Math.max(0, v / Math.max(1, size - 1))).toFixed(5);
  return controls.map(control => {
    const b = targets.get(control.ref)!.node.bounds;
    if (b.x + b.width <= 0 || b.y + b.height <= 0 || b.x >= view.width || b.y >= view.height) return control;
    const center = visibleCenter(view, b);
    return { ...control, x: ratio(center.x, view.width), y: ratio(center.y, view.height),
      rect: [ratio(b.x, view.width), ratio(b.y, view.height),
        ratio(b.x + b.width - 1, view.width), ratio(b.y + b.height - 1, view.height)] };
  });
}

// One instance per user turn. Never use model-generated text, prior turns or
// phone content as the discovery query. Each workflow can run at most once.
export class SkillTurn {
  private candidates?: SkillCandidate[];
  private readonly attempted = new Set<string>();
  last?: SkillReceipt;
  // Keep the verified launcher ID out of model-facing receipts.
  lastHome?: string;
  lastLaunch?: SkillResult['launch'];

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

  async run(skill: SkillCandidate, signal: AbortSignal, verify: () => Promise<View | void>,
    geometry?: SkillArguments): Promise<SkillReceipt> {
    signal.throwIfAborted();
    if (!this.source || !this.candidates?.includes(skill) || this.attempted.has(skill.id))
      throw Error('TOOL_UNAVAILABLE');
    if (geometry && (!isGestureSkill(skill.id) || skill.skillArgs)) throw Error('INVALID_SKILL_ARGUMENTS');
    const bound = geometry ? { ...skill, skillArgs: geometry } : skill;
    this.attempted.add(skill.id);
    const { steps, bluetooth, home, launch, needsScreen } = await this.source.run(bound, signal, verify, this.protect);
    signal.throwIfAborted();
    this.lastHome = home;
    this.lastLaunch = launch;
    this.last = { id: skill.id, version: skill.version, status: 'succeeded', steps, bluetooth,
      ...(needsScreen && { needsScreen }) };
    return this.last;
  }
}
