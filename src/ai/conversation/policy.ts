import { ActionIntent } from '../../execution/intent.js';
import { swipeObservation, type StepDevice, type View } from '../../execution/step-model.js';
import type { Tool } from '../loop/protocol.js';
import type { ConversationGoals } from './goals.js';
import { topControlAt, type screenControls, type inspectFrame } from './perception.js';

const passive = new Set(['finish', 'finish_visual', 'report_partial', 'wait', 'ask_user', 'inspect_screen', 'read_screen_text', 'save_finding', 'save_item']);

// Filter the options sent to the model, then independently check the actual
// destination at dispatch. OCR, visual actions and expanded skills all reach
// the same perform method. A model-supplied label is never an authorization.
export class ConversationPolicy {
  readonly intent: ActionIntent;
  private beforeTap?: string;
  private label?: string;
  private text?: string;

  constructor(request: string | { searchQuery: string }, private readonly goals: ConversationGoals) {
    this.intent = new ActionIntent(request);
  }

  filter(tools: Tool[], view: View, { targets }: ReturnType<typeof screenControls>,
    { screenText }: Awaited<ReturnType<typeof inspectFrame>>) {
    const { intent } = this;
    return tools.filter(({ function: fn }) => {
      if (intent.observeOnly) return passive.has(fn.name);
      if (intent.forbidInput && ['input_text', 'verified_search'].includes(fn.name)) return false;
      if (intent.readOnly && fn.name === 'pause_video_center') return false;
      if (fn.name !== 'tap' && fn.name !== 'back') return true;
      const field = fn.parameters.properties.target;
      if (field?.type !== 'string' || !field.enum) return true;
      field.enum = field.enum.filter(ref => {
        const node = targets.get(ref)?.node;
        const text = screenText.get(ref)?.text;
        return node ? intent.allowsTarget(node) && !this.goals.blocksTap(view, node) :
          !!text && intent.allowsTarget(text);
      });
      return field.enum.length > 0;
    });
  }

  async visual<T>(label: string, verifiedOCR: boolean, action: () => Promise<T>) {
    this.label = label;
    this.text = verifiedOCR ? label : undefined;
    try { return await action(); }
    finally { this.label = this.text = undefined; }
  }

  // Use the original driver as receiver, including for drivers with private
  // fields. Never modify the session shared with captures and manual control.
  protect = <T extends StepDevice>(device: T): T => {
    const perform: StepDevice['perform'] = async (step, view, node, signal, verify) => {
      const impact = this.intent.assertAction(step, view, node, this.label, this.text);
      const hit = step.kind === 'tap' && 'point' in step ? topControlAt(view, step.point) : node;
      if (step.kind === 'tap' && this.goals.blocksTap(view, hit)) throw Error('ACTION_NOT_AUTHORIZED');
      const before = step.kind === 'tap' ? swipeObservation('', view).state : undefined;
      const result = await device.perform(step, view, node, signal, verify);
      this.beforeTap = before;
      if (impact) {
        this.intent.markDispatched(impact);
        // Do not record, replay, or issue further writes after an external
        // effect. Driver acknowledgement does not prove business success.
        throw Error('ACTION_REVIEW_REQUIRED');
      }
      return result;
    };
    return new Proxy(device, {
      get(target, key) {
        if (key === 'perform') return perform;
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  };

  unchangedTap(view: View) {
    return this.beforeTap !== undefined && this.beforeTap === swipeObservation('', view).state;
  }
}
