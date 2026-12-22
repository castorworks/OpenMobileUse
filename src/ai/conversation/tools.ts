import { tool } from '../tools/definitions.js';
import type { Tool } from '../loop/protocol.js';
import type { Platform } from '../../devices/types.js';
import type { deviceCapabilities } from '../../perception/layout/native.js';
import type { singleSwipeRequest } from '../../features/video/single-swipe.js';
import type { screenControls, inspectFrame } from './perception.js';
import { launchIdPattern } from '../../skills/application.js';
import type { Control } from '../../devices/types.js';
import type { RankedSearch } from './item-request.js';
import type { LocationPolicy } from './locate.js';

function textTool(
  token: string,
  name: string,
  description: string,
  field: string,
  max: number,
  choices: Record<string, string[]> = {},
  pattern?: RegExp,
) {
  const t = tool(token, name, description, choices);
  t.function.parameters.properties[field] = { type: 'string', maxLength: max, pattern: pattern?.source };
  t.function.parameters.required.push(field);
  return t;
}

// Compose perception after the route has restricted actions. A scoped
// lookup authorizes only its host-supplied description and the resulting
// single-use ref, never raw coordinates, OCR text or an arbitrary tap.
export function locationTools(token: string, actions: Tool[], scope: LocationPolicy,
  canRequest: boolean, locatedRef?: string) {
  if (!scope) return actions;
  const tools = actions.slice();
  if (canRequest) {
    const lookup = textTool(token, 'locate',
      'Find one control by function directly on the current screenshot. Returns a possible tap ref without clicking.',
      'description', 100, {}, /\S/);
    if (scope !== 'open')
      lookup.function.parameters.properties.description = { type: 'string', enum: [scope.description] };
    tools.push(lookup);
  }
  if (locatedRef) {
    const tap = tools.find(t => t.function.name === 'tap');
    const field = tap?.function.parameters.properties.target;
    if (field?.type === 'string' && field.enum) field.enum.push(locatedRef);
    else if (!tap) tools.push(tool(token, 'tap', 'Tap this observation’s located control.', { target: [locatedRef] }));
  }
  return tools;
}

type DecisionState = {
  tryAlternative: boolean;
  focusedInput?: boolean;
  focusEditor?: boolean;
  capabilities: ReturnType<typeof deviceCapabilities>;
};

export function conversationTools(
  token: string, platform: Platform,
  nativeControls: ReturnType<typeof screenControls>, captured: Awaited<ReturnType<typeof inspectFrame>>,
  { swipeRequest, player, form, sendImage, inspectScreen, useNativeView, swipeSpent,
    capabilities, tryAlternative, focusedInput, focusEditor }:
    DecisionState & {
      swipeRequest: ReturnType<typeof singleSwipeRequest>; player: boolean; form: boolean;
      sendImage: boolean; inspectScreen: boolean; useNativeView: boolean; swipeSpent: boolean;
    },
  findingTargets: string[] = [],
  collection?: { active?: string; needsReviews: boolean },
) {
  const { targets, tappable, fields, navigation } = nativeControls;
  const { frame, screenText, matched = new Map() } = captured;
  const swipe = tool(
    token,
    'swipe',
    'Swipe inside. Up shows lower rows. A note saves a finding.',
    {
      direction: swipeRequest && !swipeRequest.anyDirection ? ['up'] : ['up', 'down', 'left', 'right'],
    },
  );
  if (collection) swipe.function.description = 'Move the finger once. Save visible items before moving.';
  else swipe.function.parameters.properties.note = { type: 'string', maxLength: 180 };
  const evidence = ['foreground'];
  evidence.push(...targets.keys(), ...screenText.keys());
  let tools: Tool[] = [
    textTool(token, 'launch_app', 'Open settings or a known installed package/bundle ID. No names.',
      'app', 200, {}, launchIdPattern),
    ...(swipeSpent ? [] : [swipe]),
    tool(token, 'wait', 'Wait for a pending UI change.'),
    textTool(token, 'ask_user', 'Request a missing decision or manual action.', 'message', 800),
  ];
  if (evidence.length)
    tools.push(textTool(token, 'finish', 'Report the result and cite current proof.', 'message', 1000, { evidence }));
  if (capabilities.installedApps)
    tools.push(textTool(token, 'open_app_by_name', 'Open a uniquely matching installed app by exact display name.',
      'name', 100, {}, /^[^\s\x00-\x1f\x7f][^\x00-\x1f\x7f]*$/));
  if (capabilities.home)
    tools.push(tool(token, 'home', 'Return to the phone’s home screen and verify it.', {}));
  if (capabilities.dismissKeyboard)
    tools.push(tool(token, 'dismiss_keyboard', 'Hide the software keyboard without submitting text.', {}));
  if (player)
    tools.push(tool(token, 'pause_video_center', 'Only for an explicit centre-tap pause. Check playback before and after one tap.'));
  if (capabilities.screenshot && (!inspectScreen || useNativeView || (sendImage && !frame)))
    tools.push(
      tool(
        token,
        sendImage ? 'inspect_screen' : 'read_screen_text',
        sendImage
          ? 'Request a screenshot to read page content or understand the overall layout.'
          : 'Read labels drawn in the current app using local screenshot OCR.',
      ),
    );
  if (frame) {
    const tap = textTool(
      token,
      'tap_visual',
      'Tap a distinctive visible label or icon at its normalized centre.',
      'label',
      100,
    );
    const finish = textTool(
      token,
      'finish_visual',
      'Report the result and point to distinguishing visual evidence.',
      'message',
      1000,
    );
    for (const visual of tryAlternative ? [finish] : [tap, finish]) {
      for (const axis of ['x', 'y']) {
        visual.function.parameters.required.push(axis);
        visual.function.parameters.properties[axis] = { type: 'number', minimum: 0, maximum: 1 };
      }
      tools.push(visual);
    }
  }
  const navigationRefs = [...matched].filter(([, target]) => !target.located).map(([ref]) => ref);
  if (tappable.length || screenText.size || navigationRefs.length)
    tools.push(
      tool(token, 'tap', 'Tap a current control, located target, matched navigation icon or OCR ref.', {
        target: [...tappable, ...navigationRefs, ...screenText.keys()],
      }),
    );
  if (fields.length)
    tools.push(
      textTool(token, 'input_text', 'Replace an ordinary field with the exact requested text. Does not submit.', 'text', 2000, {
        target: fields,
      }),
    );
  if (focusEditor)
    tools.push(tool(token, 'focus_editor', 'Focus the single visible Android text box at visibleEditor without typing.'));
  if (focusedInput && !fields.length)
    tools.push(textTool(token, 'input_focused',
      'Insert the complete requested text at the current Android cursor in one operation. Does not submit or clear.', 'text', 2000));
  if (platform !== 'ios' || navigation.length)
    tools.push(
      platform === 'ios'
        ? tool(token, 'back', 'Choose the parent page button.', { target: navigation })
        : tool(token, 'back', 'Back once. Check which layer closed.'),
    );
  if (form) {
    // A raw tap on this form could submit an old query or choose an autocomplete suggestion.
    tools = tools.filter(t => !['tap', 'tap_visual', 'input_text', 'input_focused'].includes(t.function.name));
    tools.push(tool(token, 'verified_search', 'Verify the exact query, submit once and read results. report ends the task. continue allows follow-up steps.', {
      next: ['report', 'continue'],
    }));
  }
  if (findingTargets.length) tools.push(tool(token, 'save_finding',
    'Verify and save one matching item by its title ref, without changing the screen.', { target: findingTargets }));
  if (collection) {
    const refs = [...targets].filter(([, { node }]) => node.labels[0]?.trim() && !node.editable && !node.secret)
      .map(([ref]) => ref).concat([...screenText.keys()]);
    if (refs.length) {
      const save = tool(token, 'save_item',
        'Save one item. target = title ref or active_item on its detail page. details = refs for its attributes. reviews = refs for actual review text. Never pass copied text.',
        { target: collection.active ? ['active_item', ...refs] : refs });
      const fields = save.function.parameters.properties;
      const list = (maxItems: number) => ({
        type: 'array' as const, items: { type: 'string' as const, enum: refs }, uniqueItems: true as const, maxItems,
      });
      fields.details = list(8);
      if (collection.needsReviews) fields.reviews = list(5);
      tools.push(save);
    }
  }
  if (swipeRequest?.reportOnly) {
    tools = tools.filter(t => ['swipe', 'wait', 'inspect_screen', 'read_screen_text', 'finish', 'finish_visual', 'ask_user'].includes(t.function.name));
  }
  return tools;
}

// A ranked plan authorizes navigation in one app. The model can change the
// route, but only the verified search and ordered row reader can enter text,
// submit a query, attribute a title to a rank or declare completion.
export function rankedRecoveryTools(tools: Tool[], plan: RankedSearch, inApp: boolean,
  searched: boolean, seekEarlier: boolean, native: ReturnType<typeof screenControls>, entry?: Control) {
  return tools.filter(({ function: fn }) => {
    const fields = fn.parameters.properties;
    if (['wait', 'inspect_screen', 'read_screen_text'].includes(fn.name)) return true;
    if (!inApp) {
      const key = fn.name === 'launch_app' && launchIdPattern.test(plan.app) ? 'app' :
        fn.name === 'open_app_by_name' ? 'name' : undefined;
      if (!key) return false;
      fields[key] = { type: 'string', enum: [plan.app] };
      return true;
    }
    if (fn.name === 'swipe') {
      if (!searched) return false;
      fields.direction = { type: 'string', enum: seekEarlier ? ['down'] : ['up', 'down'] };
      return true;
    }
    if (!searched && fn.name === 'verified_search') {
      fields.next = { type: 'string', enum: ['continue'] };
      return true;
    }
    if (fn.name === 'tap' && entry && !searched && fields.target.type === 'string') {
      const refs = fields.target.enum?.filter(ref => native.targets.get(ref)?.node === entry);
      if (!refs?.length) return false;
      fields.target.enum = refs;
      return true;
    }
    return !seekEarlier && (fn.name === 'back' || fn.name === 'dismiss_keyboard');
  });
}
