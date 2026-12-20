import { ActionIntent } from '../../execution/intent.js';
import { swipeObservation, type StepDevice, type View } from '../../execution/step-model.js';

// Track observations for completion checks without filtering tools or intercepting actions.
export class ConversationPolicy {
  readonly intent: ActionIntent;
  private beforeTap?: string;

  constructor(request: string | { searchQuery: string }) {
    this.intent = new ActionIntent(request);
  }

  // Use the original driver as receiver, including for drivers with private
  // fields. Never modify the session shared with captures and manual control.
  protect = <T extends StepDevice>(device: T): T => {
    const perform: StepDevice['perform'] = async (step, view, node, signal, verify) => {
      const before = step.kind === 'tap' ? swipeObservation('', view).state : undefined;
      const result = await device.perform(step, view, node, signal, verify);
      this.beforeTap = before;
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
