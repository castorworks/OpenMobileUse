import { setTimeout as sleep } from 'node:timers/promises';
import { isTransientObservation, reason } from '../../execution/observation.js';
import { recordStep, type RecordedStep } from '../../automation/recording/step.js';
import { screenAvailable, uniqueSelector, type Control, type StepDevice, type View } from '../../execution/step-model.js';
import { readVideoDetails } from './player.js';

// A gesture mentioned as content (even unquoted) is not an action limit.
// Accept a command clause, optionally introduced by a location or a request.
function swipeCommand(before: string, after: string) {
  const lead = before.split(/[,，。；;.!?！？\n]|然后|接着|随后|\b(?:and|then)\b/iu).at(-1)!.trim()
    .replace(/^(?:(?:请你?|麻烦你?|帮我|给我|先|再|并且?|继续|(?:please|kindly|just|only|exactly|first|now)\b)\s*)+/iu, '');
  if (lead && (!/^在.{1,40}$/u.test(lead) || /搜|查找|输入|填写|查看|阅读|说明|解释|包含|不要|禁止|每/u.test(lead)))
    return false;
  return /^\s*(?:列表|页面)?\s*(?:$|[,，。；;.!！\n]|之后|后|再|然后|接着|随后|并|就|即可|吧|告诉我|看看|\b(?:and|then|on|in|to|for|please)\b)/iu.test(after);
}

// Only a request made by the user can allocate a one-swipe limit. Reading a
// caption on screen, a model note, or an earlier turn must not allocate one.
export function singleSwipeRequest(instruction: string) {
  const command = instruction.normalize('NFKC').trim()
    .replace(/^(?:「([^」]+)」|“([^”]+)”|"([^"]+)")$/u, '$1$2$3');
  const text = command.replace(/「[^」]*」|“[^”]*”|"[^"]*"|『[^』]*』|'[^']*'/gu, ' ')
    .replace(/(?:只|仅)(?:做|执行|进行|允许)?\s*[一1]次\s*((?:(?:向|往|朝)?[上下左右])?(?:滑动?|划动?))/gu, '只$1一次');
  const gesture = /(?:(只(?:需|能|要|准|允许)?|仅(?:限|允许)?|最多)\s*)?(?:(?:向|往|朝)?([上下左右])\s*)?(?:滑动?|划动?|滚动)\s*(?:屏幕|画面)?\s*[一1]\s*[次下遍]|\b(?:swipe|scroll)(?:\s+(up|down|left|right)(?:wards?)?)?\s+(?:(?:only|exactly|just)\s+)?(?:once|one time|1 time)\b/gi;
  const matches = [...text.matchAll(gesture)].filter(m =>
    swipeCommand(text.slice(0, m.index), text.slice(m.index! + m[0].length)));
  if (matches.length !== 1) return;
  const m = matches[0], prefix = text.slice(0, m.index), tail = text.slice(m.index! + m[0].length);
  if (/(?:不要|别|禁止|不用|每(?:条|次|个)(?:作品|视频)?(?:都)?)\s*$|\b(?:do not|don't|never)(?:\s+(?:only|just))?\s*$/i.test(prefix) ||
      /为什么|为何|什么叫|解释|\b(?:explain|why)\b/i.test(prefix.split(/[.,;!?，。；！？\n]/u).at(-1) ?? '') ||
      /\bfor (?:each|every)\b/i.test(tail) ||
      /^\s*(?:或|到|至|or\b|to\b)\s*(?:[两二三\d]|tw[oi])/i.test(tail)) return;
  // A sequence of gestures does not impose a single-gesture budget.
  if (!m[1] && /(?:再|接着|继续)\s*(?:向|往|朝)?[上下左右]?滑(?:动)?\s*(?:[两二三四五多\d]|若干)次/.test(tail)) return;
  if (/(?:^|[，,。；;\s])(?:(?:再|然后|接着|随后|并)\s*再?)?(?:向|往|朝)?[上下左右](?:滑|划|滚动|翻)|\b(?:and|then)\s+(?:swipe|scroll)\b/i.test(tail))
    return;
  const directions: Record<string, string> = { 上: 'up', 下: 'down', 左: 'left', 右: 'right' };
  const direction = directions[m[2]] ?? m[3]?.toLowerCase();
  // Compare visible metadata when available. The model interprets the change.
  return { direction, anyDirection: !direction, english: !/\p{Script=Han}/u.test(text), compare: true };
}

type Request = NonNullable<ReturnType<typeof singleSwipeRequest>>;
type Item = { title?: string; author?: string };
export type SwipeStart = { app: string; window: string; windowIdentity?: string; item: Item };

function itemFields(view: View) {
  const details = readVideoDetails(view);
  // A sheet in the real player can expose background labels in its tree.
  if (!details && typeof view.layout === 'string' && view.app === 'com.ss.android.ugc.aweme') return {};
  const field = (ids: RegExp, observed?: string) => {
    if (details && !observed) return;
    const hits = view.controls.filter(c => !c.secret && !c.editable && c.enabled &&
      ids.test(c.id.split('/').at(-1) ?? '') && /Text/i.test(c.role) &&
      c.labels[0]?.trim() && !/^\d+:[\d:/\s.]+$/.test(c.labels[0].trim()) && (!observed || c.labels[0].trim() === observed));
    return hits.length === 1 ? hits[0] : undefined;
  };
  return {
    title: field(/^(?:caption|desc|video_(?:caption|title|description)|media_title)$/, details?.title),
    author: field(details ? /^(?:author|user_name|title)$/ : /^(?:author|user_name)$/, details?.author),
  };
}

function values(fields: { title?: Control; author?: Control }): Item {
  return { title: fields.title?.labels[0].trim(), author: fields.author?.labels[0].trim() };
}

export function swipeStart(view: View, compare: boolean): SwipeStart {
  const item = compare ? values(itemFields(view)) : {};
  return { app: view.app, window: view.window, windowIdentity: view.windowIdentity, item };
}

export function visibleSwipeItem(view: View, start: SwipeStart) {
  if (view.app !== start.app || view.window !== start.window || view.windowIdentity !== start.windowIdentity) return;
  screenAvailable(view);
  return describe(values(itemFields(view)));
}

function comparison(a: Item, b: Item) {
  if ((a.title && b.title && a.title !== b.title) || (a.author && b.author && a.author !== b.author)) return 'changed';
  if ((a.title || a.author) && a.title === b.title && a.author === b.author) return 'same';
}

function describe(item: Item) {
  return [item.author, item.title && '《' + item.title + '》'].filter(Boolean).join(' ');
}

export function unverifiedSwipe(request: Request) {
  return { status: 'failed', reason: 'SWIPE_RESULT_UNCONFIRMED',
    answer: request.english ? 'The phone acknowledged one swipe. A stable comparison was unavailable.'
      : '已收到一次滑动的手机回执，未能稳定核对前后画面。' };
}

export async function verifySingleSwipe(device: StepDevice, start: SwipeStart, request: Request,
  first: View, signal: AbortSignal) {
  signal.throwIfAborted();
  const checks: RecordedStep[] = [];
  screenAvailable(first);
  const receipt = request.english ? 'The phone acknowledged one swipe.' : '已收到一次滑动的手机回执。';
  // Without a baseline, extra reads cannot resolve a lost receipt. Return
  // promptly so the model can use other evidence on the new screen.
  if (!request.compare || (!start.item.title && !start.item.author))
    return { view: first, checks, result: { status: 'succeeded', answer: receipt } };
  let previous: Item | undefined;
  let latest = first;
  // A transient read can erase the first observation of an incoming item.
  // Reserve two more reads only for outcomes that would still need review.
  const normalReads = 4, maxReads = normalReads + 2;
  for (let i = 0; i < maxReads; i++) {
    if (i) await sleep(220, undefined, { signal });
    try {
      const view = i ? await device.snapshot() : first;
      signal.throwIfAborted();
      if (i) screenAvailable(view);
      latest = view;
      if (view.app !== start.app || view.window !== start.window || view.windowIdentity !== start.windowIdentity) break;
      const fields = itemFields(view), item = values(fields);
      const outcome = comparison(start.item, item);
      const stable = previous && item.title === previous.title && item.author === previous.author;
      previous = item;
      // Give an outgoing card time to leave, even if the first two reads still show it.
      if (!outcome || !stable || (outcome === 'same' && i + 1 < normalReads)) continue;
      for (const node of [fields.title, fields.author]) {
        if (!node) continue;
        const selector = uniqueSelector(view, node);
        if (selector) checks.push(recordStep(view, { action: 'check', ...selector }, node));
      }
      // A changed pair of readings can also be used to reconcile a lost
      // driver response. Describe only the observations in this case.
      const answer = request.english
        ? 'Before the swipe I read ' + describe(start.item) + '. After the swipe I read ' + describe(item) + '.'
        : (outcome === 'same' ? '前后读到的作品信息相同。' : '') +
          '滑动前为' + describe(start.item) + '，滑动后为' + describe(item) + '。';
      return { view, checks, changed: outcome === 'changed', result: { status: 'succeeded', answer } };
    } catch (error) {
      signal.throwIfAborted();
      previous = undefined;
      if (!isTransientObservation(reason(error))) throw error;
    }
  }
  return { view: latest, checks, result: unverifiedSwipe(request) };
}
