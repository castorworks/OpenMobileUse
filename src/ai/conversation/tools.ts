import { tool } from '../tools/definitions.js';
import type { Tool } from '../loop/protocol.js';
import type { Platform } from '../../devices/types.js';
import type { deviceCapabilities } from '../../perception/layout/native.js';
import type { singleSwipeRequest } from '../../features/video/single-swipe.js';
import type { screenControls, inspectFrame } from './perception.js';
import { launchIdPattern } from '../../skills/application.js';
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

// A lookup adds one single-use tap ref only after the target was checked.
export function locationTools(token: string, actions: Tool[], scope: LocationPolicy,
  canRequest: boolean, locatedRef?: string) {
  if (scope !== 'open') return actions;
  const tools = actions.slice();
  if (canRequest) {
    const lookup = textTool(token, 'locate',
      'Find one control by function directly on the current screenshot. Returns a possible tap ref without clicking.',
      'description', 100, {}, /\S/);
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
) {
  const { targets, tappable, fields, navigation } = nativeControls;
  const { frame, screenText, matched = new Map() } = captured;
  const swipe = tool(
    token,
    'swipe',
    'Swipe inside. Up shows lower rows. A note saves a finding.',
    {
      direction: swipeRequest?.direction ? [swipeRequest.direction] : ['up', 'down', 'left', 'right'],
    },
  );
  swipe.function.parameters.properties.note = { type: 'string', maxLength: 180 };
  const evidence: string[] = captured.dynamicRead ? [] : ['foreground'];
  evidence.push(...targets.keys(), ...screenText.keys());
  const tools: Tool[] = [
    textTool(token, 'launch_app', 'Open settings or a known installed package/bundle ID. No names.',
      'app', 200, {}, launchIdPattern),
    ...(swipeSpent ? [] : [swipe]),
    tool(token, 'wait', 'Wait for a pending UI change.'),
    textTool(token, 'stop_task', 'End in failure. Describe the blocker without requesting a reply.', 'message', 800),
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
  const textRefs = [...screenText].filter(([, line]) => !line.statusBar).map(([ref]) => ref);
  if (tappable.length || textRefs.length || navigationRefs.length)
    tools.push(
      tool(token, 'tap', 'Tap a current control, located target, matched navigation icon or OCR ref.', {
        target: [...tappable, ...navigationRefs, ...textRefs],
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
    // A detected form is a capability, not a decision to submit it.
    tools.push(textTool(token, 'verified_search',
      'Enter and verify query, then submit once. Inspect the next screen for the result.',
      'query', 200, {}, /\S/));
  }
  const refs = [...targets].filter(([, { node }]) => node.labels[0]?.trim() && !node.editable && !node.secret)
    .map(([ref]) => ref).concat([...screenText.keys()]);
  if (refs.length) {
    const finding = tool(token, 'save_finding',
      'Save exact text by ref. Prefer fresh native content for new results. Use also for independent labels in reading order.', { target: refs });
    tools.push(finding);
    const save = tool(token, 'save_item',
      'Save one item by title ref, with optional refs for its details and review text.', { target: refs });
    const fields = save.function.parameters.properties;
    const list = (maxItems: number) => ({
      type: 'array' as const, items: { type: 'string' as const, enum: refs }, uniqueItems: true as const, maxItems,
    });
    if (refs.length > 1) finding.function.parameters.properties.also = list(7);
    fields.details = list(8);
    fields.reviews = list(5);
    tools.push(save);
  }
  for (const { function: fn } of tools) {
    if (fn.name !== 'finish' && fn.name !== 'finish_visual') continue;
    fn.parameters.properties.completion = { type: 'string', enum: ['complete', 'review', 'partial', 'unverified'] };
    fn.parameters.properties.missing = { type: 'string', maxLength: 500 };
    fn.parameters.required.push('completion');
  }
  return tools;
}
