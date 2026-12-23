// Legacy checkpoint compatibility only. The original parser is part of the
// stored format. Never use it to plan a live turn or to judge a model reply.
import { isDeepStrictEqual } from 'node:util';
import type { Control, Platform, Selector, StepDevice, View } from '../../devices/types.js';
import { isAppIdentifier, uniqueSelector } from '../../execution/step-model.js';
import { bluetoothDefinition } from '../../features/bluetooth/task.js';
import type { SearchRequest } from '../../features/search/verified-search.js';
import { appNameMatches } from '../../skills/application.js';
import { FindingList, type FindingResult, type SavedFindings } from './findings.js';
import { conversationLanguage } from './i18n.js';
import { ItemCollection, type CollectedItem, type SavedItems } from './item-collection.js';
import { CollectionApp } from './collection-app.js';
import { conflictingQuery } from './collection-session.js';
import type { RankedSearch } from './item-request.js';
import type { Checkpoint as StoredCheckpoint } from './continuation.js';

// All proofs are supplied by the host after a successful readback, never by
// parsing model prose. App names are bound to an actual launch by the caller.
export type GoalProof = {
  search?: string;
  searchApp?: string;
  home?: string;
  launch?: { name: string; app: string };
};
type Checkpoint =
  | { kind: 'switch'; name: string; expected?: boolean }
  | { kind: 'search'; name: string; app?: string }
  | { kind: 'settings' | 'home' | 'app' | 'findings'; name: string };
type Progress = {
  completed: string[]; remaining: string[];
  count?: FindingList['count']; collection?: ItemCollection['progress'];
};
export type GoalSnapshot = Progress & {
  readings: (boolean | null)[]; findings?: SavedFindings | SavedItems; collectionApp?: GoalProof['launch'];
};
type Verification = { reason?: string; answer?: string; items?: CollectedItem[]; checks: { selector: Selector; node: Control }[] };

// An old worker could checkpoint before its first Back. Compare the full
// original request as well as the empty snapshot. An additional instruction
// can leave every stored field unchanged while disabling the old route.
// The caller must separately verify the lock and non-dispatch receipts.
export function isLegacyInitialCollection(state: StoredCheckpoint, platform: Platform): boolean {
  if (typeof state.request !== 'string' || !state.goals || 'collection' in state || state.lastAction !== undefined ||
      !isDeepStrictEqual(state.notes, []) || ('items' in state && !isDeepStrictEqual(state.items, [])) ||
      ('attempted' in state && !isDeepStrictEqual(state.attempted, []))) return false;
  const legacy = new ConversationGoals(state.request, platform);
  const initial = legacy.snapshot();
  if (!legacy.allowAutomaticRows || !initial?.collection || initial.remaining.length !== 2) return false;

  // A display name acquired its bundle ID at runtime. A literal bundle
  // already has an ID, and an unnamed search has no binding at this point.
  const name = legacy.collectionAppName;
  if (name && !initial.collectionApp) {
    const app = state.goals.collectionApp?.app;
    if (!isAppIdentifier(app)) return false;
    initial.collectionApp = { name, app };
  }
  return isDeepStrictEqual(initial, state.goals);
}

const key = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[\s_-]/g, '');
const unquote = (text: string) => text.trim().replace(
  /^(?:「([^」]+)」|“([^”]+)”|『([^』]+)』|"([^"]+)"|'([^']+)')$/u, '$1$2$3$4$5',
);

// Quoted literals are opaque. A command inside a search term or app name
// must not allocate a new goal or authorize a switch change.
function clauses(request: string) {
  const parts: string[] = [];
  let start = 0;
  const separator = new RegExp([
    /「[^」]*」|“[^”]*”|『[^』]*』|"[^"]*"|(?<!\w)'[^']*'/,
    /[，。；;！？!?\n]|,(?!\d{3}\b)|\.(?=\s|$)/,
    /然后|接着|随后|(?:之后|并且?|再)(?=\s*(?:打开|关闭|开启|启用|禁用|搜索|返回|回到|查看|读取|读出|看看|告诉|点击|点开|浏览|总结|显示|找|收集|整理|列出|获取|提取|摘录|采集|记录|汇总|把|将))/,
    /\s+(?:and\s+then|then|and(?=\s+(?:turn|switch|enable|disable|return|go|open|launch|read|check|search|tell|tap|summarize|show|find|list|collect|extract|record)\b))\s+/,
  ].map(pattern => pattern.source).join('|'), 'giu');
  for (const match of request.matchAll(separator)) {
    if (/^[「“『"']/u.test(match[0])) continue;
    parts.push(request.slice(start, match.index));
    start = match.index! + match[0].length;
  }
  parts.push(request.slice(start));
  return parts.map(s => s.trim().replace(/^(?:(?:麻烦|请|帮我|先|再|please\b|and\b)\s*)+/i, '')).filter(Boolean);
}

function asksToSubmit(after: string) {
  return /^[\s，,。；;、]*(?:(?:之?后|然后|再|并且|并|接着|随后)\s*)*(?:点(?:击)?|按(?:下)?|执行|发起|提交)?\s*[「“"]?搜(?:索|一下)(?!框|栏|词|结果)/u.test(after) ||
    /^[\s,;.]*(?:(?:and|then)\s+)*(?:(?:click|press|submit)\s+(?:the\s+)?)?["']?search\b/i.test(after);
}

function negatedEdit(prefix: string) {
  const clause = prefix.split(/[，,。；;！？!?\n]/u).at(-1) ?? '';
  return /不要|不用|禁止|不需要|别(?:把|将|在|去|$)|\b(?:do not|don't|never)\b/i.test(clause);
}

export function requestedSearch(text: string): SearchRequest | undefined {
  if (!/搜|\bsearch\b/i.test(text)) return;
  const verb = /(?:(?:替换|改|换)[成为]|输入(?:关键词|搜索词)?|\breplace\b[^\n,;]{1,100}?\bwith\s+|\b(?:enter|type)\s+)/gi;
  const queries = new Set<string>();
  for (const match of text.matchAll(verb)) {
    if (negatedEdit(text.slice(0, match.index))) continue;
    const rest = text.slice(match.index! + match[0].length).trimStart();
    const quoted = /^(?:「([^」]+)」|“([^”]+)”|『([^』]+)』|"([^"]+)"|'([^']+)')/u.exec(rest);
    const bare = quoted ? null :
      /^([^，,。；;！？!?\n「“"'」”]+?)(?=\s*(?:[,，。；;]|然后|再(?:点|按|提交|搜)|并(?:点击|搜索)|\s+(?:then|and)\b))/i.exec(rest);
    const literal = (quoted?.slice(1).find(Boolean) ?? bare?.[1])?.trim();
    if (!literal || literal.length > 200) continue;
    // Merely editing a search box does not authorize submitting its contents.
    if (asksToSubmit(rest.slice((quoted ?? bare)![0].length))) queries.add(literal);
  }
  if (queries.size !== 1) return;
  return { query: [...queries][0], firstResult: /(?:第[一1]|首)(?:条|个|项|条搜索|个搜索).{0,8}结果|\bfirst\s+(?:search\s+)?result\b/i.test(text) };
}

const videoChannelPrefix = /^(?:使用|用|在)\s*(?:微信\s*)?视频号(?:里|中|内)?\s*(?:搜索(?:一下)?|搜一下|搜)/u;

function directSearch(part: string) {
  const channel = videoChannelPrefix.exec(part);
  const prefix = channel ?? /^(?:(?:在[\p{L}\p{N}._-]{1,30}?\s*)?(?:搜索(?:一下|下(?=[\s「“『"']))?|搜一下|搜)|search\s+(?:for\b\s*)?)/iu.exec(part);
  if (!prefix) return;
  const literal = part.slice(prefix[0].length).trim();
  if (/^(?:框|栏|键|按钮|结果|记录|历史|建议|词|bar\b|button\b|box\b|results?\b|history\b)/i.test(literal)) return;
  // The channel and the trailing noun describe the search scope. Match
  // them before unquoting so a literal containing that wording stays intact.
  // In “用视频号搜索优质内容” the scope is already known and 内容 is literal.
  const scoped = channel ? undefined : /^(?:微信\s*)?视频号\s*的\s*(.+?)(?:内容)?$/u.exec(literal);
  const query = unquote(scoped?.[1] ?? literal).trim();
  if (query && query.length <= 200) return query;
}

export function conversationSearch(request: string): SearchRequest | undefined {
  const explicit = requestedSearch(request);
  if (explicit) return explicit;
  if (/(?:不要|别|不用|不|勿)(?:点击?|按)?(?:搜索?|提交)|\b(?:don't|do not|never)\s+(?:submit|search)\b/i.test(request)) return;
  const queries = clauses(request).map(part => directSearch(part)).filter((q): q is string => !!q);
  if (queries.length === 1) return {
    query: queries[0],
    firstResult: /(?:第[一1]|首)(?:条|个|项).{0,8}结果|\bfirst\s+(?:search\s+)?result\b/i.test(request),
  };
}

const setting = /(?:模式|开关|蓝牙|移动数据|定位服务|自动亮度|手电筒|勿扰|蓝光过滤|wifi|wlan|bluetooth|mode|switch|toggle|cellulardata|flashlight)$/i;
function switchGoal(part: string): Checkpoint | undefined {
  const command = part.replace(/^(?:只(?:需|要)?|仅|just\s+|only\s+)/i, '').trim();
  const read = /^(?:查看|看看|检查|读取?|确认|告诉我|查询|read\s+|check\s+|show\s+|tell me\s+|is\s+)(.+)$/i.exec(command);
  const question = /(?:是什么状态|状态(?:如何|怎么样)?|是否(?:已|是)?(?:打开|开启|关闭|启用|禁用|开着|关着)|开没开|[开关](?:了|着)?吗|\b(?:status|state|enabled|disabled|on|off))$/i;
  const reading = read?.[1] ?? (!/^(?:set|turn|switch)\b/i.test(command) && question.test(command) ? command : undefined);
  let name: string | undefined, expected: boolean | undefined;
  if (reading) {
    name = reading.replace(/^(?:the\s+)?(?:status|state)\s+of\s+/i, '')
      .replace(/^(?:the\s+|当前|现在)/i, '').replace(question, '')
      .replace(/(?:的|当前|现在|(?:turned|switched)\s+)$/i, '').trim();
    if (!setting.test(key(unquote(name))) && !/(?:通知|notifications?)$/i.test(name) &&
      !/(?:是否(?:已|是)?(?:打开|开启|关闭|启用|禁用|开着|关着)|开没开|[开关](?:了|着)?吗|\b(?:enabled|disabled|on|off))$/i.test(reading)) return;
  } else {
    const prefix = /^(打开|开启|启用|关闭|关掉|禁用|enable\s+|disable\s+|(?:turn|switch)\s+(?:on|off)\s+)(.+)$/i.exec(command);
    const suffix = /^(?:把|将|(?:turn|switch|set)\s+)?(.+?)(?:设置?为|设成|切换到|\s+to)?(打开|开启|启用|关闭|关掉|禁用|\s+on|\s+off)$/i.exec(command);
    if (!prefix && !suffix) return;
    const verb = (prefix?.[1] ?? suffix![2]).trim();
    name = (prefix?.[2] ?? suffix![1]).trim().replace(/^the\s+/i, '');
    // “打开” and “关闭” also describe pages, apps and dialogs.
    if (/^(打开|关闭|关掉)$/.test(verb) && !setting.test(key(unquote(name)))) return;
    expected = /^(?:打开|开启|启用|enable|(?:turn|switch)\s+on|on)$/i.test(verb);
  }
  name = unquote(name.replace(/(?:的?开关| switch| toggle)$/i, '')).trim();
  if (!name || name.length > 80 || /(?:不要|别|不许|禁止|(?:do not|don't|never)\b)/i.test(name)) return;
  return { kind: 'switch', name, expected };
}

function navigation(part: string): Checkpoint | undefined {
  if (/^(?:(?:返回到?|回到?|退出到)(?:手机)?(?:桌面|主屏幕)|(?:go|return)(?: back)?(?: to(?: the)?)? home(?: screen)?)$/i.test(part))
    return { kind: 'home', name: part };
  const match = /^(打开|进入|启动|返回到?|回到?|(?:open|launch|return to|go to)\s+)(.+)$/i.exec(part);
  if (!match) return;
  const name = unquote(match[2].replace(/^(?:the\s+|手机)/i, ''));
  if (/^(?:(?:系统)?设置(?:首页|应用)?|(?:system )?settings(?: app)?)$/i.test(name))
    return { kind: 'settings', name: part };
  // Don't assume an arbitrary "open ..." target is an app. The same verb is
  // used for an in-app tab, search result, or even the keyboard.
  if (name.length <= 100 && (/^(?:[a-z][\w-]*\.)+[\w-]+$/i.test(name) ||
    /^(?:相册|图库|日历|微信|抖音|小红书|photos|gallery|calendar|wechat|douyin|rednote)$/i.test(name) ||
    /(?:应用| app)$/i.test(name) || /^(?:启动|launch)/i.test(match[1])))
    return { kind: 'app', name: unquote(name.replace(/(?:应用| app)$/i, '')) };
}

function collectionSource(location: string | undefined, previous: string | undefined) {
  const target = location ?? /^(?:打开|启动|(?:open|launch)\s+)(.+)$/i.exec(previous ?? '')?.[1];
  if (!target) return;
  const name = unquote(target.trim().replace(/^(?:the\s+|手机)/i, '')
    .replace(/(?:应用| app|(?<=\p{Script=Han})app)$/iu, '')).trim();
  if (!name || name.length > 100 || /^(?:搜索(?:框|栏|页|页面|按钮)?|键盘|(?:search(?: bar| box| page)?|keyboard))$/i.test(name)) return;
  return name;
}

function plan(request: string | RankedSearch, zh: boolean) {
  const goals: Checkpoint[] = [];
  if (typeof request !== 'string') {
    const { app, query, limit } = request;
    goals.push({ kind: 'search', name: query, app }, {
      kind: 'findings', name: zh ? '前 ' + limit + ' 个结果的名称' : 'First ' + limit + ' result titles',
    });
    return { goals, collection: ItemCollection.rankedTitles(limit, zh, request.format !== 'text'), collectionAppName: app };
  }
  const search = conversationSearch(request);
  let collection: FindingList | ItemCollection | undefined;
  let source: string | undefined;
  const parts = clauses(request);
  for (const [index, part] of parts.entries()) {
    if (search && (directSearch(part) === search.query || (/输入|替换|改成|换成|\b(?:enter|type|replace)\b/i.test(part) &&
      part.includes(search.query))) && !goals.some(g => g.kind === 'search')) {
      const location = /^在(.{1,30}?)(?:上|里|中)?\s*搜/u.exec(part)?.[1];
      const origin = location ? navigation('打开' + location) : goals.at(-1);
      source = collectionSource(location, parts[index - 1]) ?? (origin?.kind === 'app' ? origin.name : undefined);
      goals.push({ kind: 'search', name: search.query, app: origin?.kind === 'app' ? origin.name : undefined });
    } else {
      const goal = navigation(part) ?? switchGoal(part);
      if (goal) goals.push(goal);
      else if (!collection) {
        collection = FindingList.from(part, request, zh) ?? ItemCollection.from(parts.slice(index), zh, request);
        if (collection) goals.push({ kind: 'findings', name: part });
      }
    }
  }
  // An unrecognized "open X" remains ambiguous on its own. A search
  // immediately followed by a ranked collection must preserve its source.
  const searchIndex = goals.findIndex(goal => goal.kind === 'search');
  const goal = goals[searchIndex];
  if (collection instanceof ItemCollection && goal?.kind === 'search' && goals[searchIndex + 1]?.kind === 'findings') {
    goal.app = source;
    return { goals, collection, collectionAppName: source };
  }
  return { goals, collection };
}

function names(node: Control, name: string) {
  const label = key(name);
  return [...node.labels, node.card?.label, node.id.split('/').at(-1)].some(text =>
    text && key(text).replace(/(?:开关|switch|toggle)$/i, '') === label);
}

const toggle = (node: Control) => !node.editable && !node.secret &&
  (typeof node.checked === 'boolean' || /(?:Switch(?:Compat)?|Toggle(?:Button)?|CheckBox)$/i.test(node.role));
function read(view: View, name: string) {
  const [node, duplicate] = view.controls.filter(c => toggle(c) && names(c, name));
  if (node && !duplicate && typeof node.checked === 'boolean' && uniqueSelector(view, node)) return node;
}

/** @deprecated Historical snapshot format. Use isLegacyInitialCollection for recovery. */
export class ConversationGoals {
  private readonly goals: Checkpoint[];
  private readonly collection?: FindingList | ItemCollection;
  private readonly collectionApp?: CollectionApp;
  private readonly labels: string[];
  private readonly zh: boolean;
  private readonly readings: (boolean | null)[];
  private completed = 0;

  constructor(request: string | RankedSearch, private readonly platform: Platform, previous?: unknown) {
    this.zh = typeof request === 'string' ? conversationLanguage([{ user: request }]) === 'zh-CN'
      : /\p{Script=Han}/u.test(request.app + request.query);
    const parsed = plan(request, this.zh);
    this.goals = parsed.goals;
    this.collection = parsed.collection;
    if (parsed.collectionAppName) this.collectionApp = new CollectionApp(parsed.collectionAppName, platform);
    this.labels = this.goals.map(g => {
      if (g.kind === 'search') return this.zh ? '搜索「' + g.name + '」' : 'Search for “' + g.name + '”';
      if (g.kind === 'app') return (this.zh ? '打开' : 'Open ') + g.name;
      if (g.kind !== 'switch') return g.name;
      return (this.zh ? (g.expected === undefined ? '查看' : g.expected ? '开启' : '关闭')
        : (g.expected === undefined ? 'Check ' : g.expected ? 'Turn on ' : 'Turn off ')) + g.name;
    });
    this.readings = this.goals.map(() => null);
    // Resume only a validated prefix of the same locally parsed plan. Never
    // restore device refs, selectors, or the final state of the phone.
    const prior = previous as Partial<GoalSnapshot> | undefined;
    if (Array.isArray(prior?.completed) && Array.isArray(prior.remaining) && Array.isArray(prior.readings) &&
      JSON.stringify([...prior.completed, ...prior.remaining]) === JSON.stringify(this.labels)) {
      const saved = prior.findings;
      if (this.collection instanceof ItemCollection) {
        // A prior search proof and its app binding must resume together.
        // Never keep the proof while accepting new items from any app.
        if (!saved || typeof saved !== 'object' || !('kind' in saved) ||
            saved.kind !== 'items' || (this.collectionApp && !this.collectionApp.restore(prior.collectionApp, saved.app)) ||
            (!this.collectionApp && prior.collectionApp) || !this.collection.restore(saved)) return;
      } else if (saved && typeof saved === 'object' && !('kind' in saved)) this.collection?.restore(saved);
      for (let i = 0; i < Math.min(prior.completed.length, this.goals.length - 1); i++) {
        const g = this.goals[i], value = prior.readings[i];
        if (g.kind === 'findings' && !this.collection?.done) break;
        if (g.kind === 'switch') {
          if (typeof value !== 'boolean' || (g.expected !== undefined && value !== g.expected)) break;
          this.readings[i] = value;
        }
        this.completed++;
      }
    }
  }

  get progress(): Progress | undefined {
    if (this.labels.length) return {
      completed: this.labels.slice(0, this.completed), remaining: this.labels.slice(this.completed),
      ...(this.collection && { count: this.collection.count }),
      ...(this.collection instanceof ItemCollection && { collection: this.collection.progress }),
    };
  }

  snapshot(): GoalSnapshot | undefined {
    const progress = this.progress;
    const app = this.collectionApp?.snapshot();
    if (progress) return { ...progress, readings: this.readings.slice(), findings: this.collection?.snapshot(),
      ...(app && { collectionApp: app }) };
  }

  get collectionAppName() {
    if (this.collectionApp) return this.collectionApp.name;
    if (this.collection instanceof ItemCollection) return this.collection.sourceApp || undefined;
  }

  async checkCollectionApp(view: View, device: StepDevice, signal: AbortSignal, proof: GoalProof = {}) {
    if (this.collection instanceof ItemCollection && this.collection.sourceApp && !this.collection.done &&
        this.collection.sourceApp !== view.app) return false;
    if (!this.collectionApp || this.collection?.done) return true;
    return this.collectionApp.check(view, device, signal, proof.launch);
  }

  collectionMoved(view: View, action: string, target?: Control, home?: string) {
    this.collectionApp?.moved(view, action, target, home);
  }

  get findings(): string[] { return this.collection?.lines ?? []; }

  get verifiedPrefix() {
    return this.collection instanceof ItemCollection ? this.collection.verifiedPrefix : [];
  }

  get allowAutomaticRows() {
    return this.collection instanceof ItemCollection && this.collection.allowAutomaticRows &&
      this.goals.every(g => g.kind === 'search' || g.kind === 'findings' ||
        (g.kind === 'app' && g.name === this.collectionApp?.name));
  }

  get collectionProgress() {
    if (this.goals[this.completed]?.kind === 'findings' && this.collection instanceof ItemCollection)
      return this.collection.progress;
  }

  switchChecks(view: View) {
    const checks: Verification['checks'] = [];
    for (const goal of this.goals.slice(0, this.completed)) {
      if (goal.kind !== 'switch') continue;
      const node = read(view, goal.name);
      const selector = node && uniqueSelector(view, node);
      if (selector && node) checks.push({ node, selector });
    }
    return checks;
  }

  get completedSearch(): string | undefined {
    return this.goals.slice(0, this.completed).find(g => g.kind === 'search')?.name;
  }

  findingTargets(view: View, targets: ReadonlyMap<string, { node: Control }>): string[] {
    if (this.goals[this.completed]?.kind !== 'findings' || !(this.collection instanceof FindingList)) return [];
    return this.collection.targets(view, targets);
  }

  saveFinding(view: View, node: Control, fresh: View): FindingResult {
    if (!(this.collection instanceof FindingList) || this.goals[this.completed]?.kind !== 'findings')
      return { outcome: 'FINDING_UNVERIFIED', checks: [] };
    const result = this.collection.save(view, node, fresh);
    if (this.collection.done) this.completed++;
    return result;
  }

  saveItem(view: View, title: Control | string, details: Control[], reviews: Control[], fresh: View): FindingResult {
    if (!(this.collection instanceof ItemCollection) || this.goals[this.completed]?.kind !== 'findings')
      return { outcome: 'FINDING_UNVERIFIED', checks: [] };
    const query = this.completedSearch;
    if (query && typeof title !== 'string' && (conflictingQuery(view, query) || conflictingQuery(fresh, query)))
      return { outcome: 'FINDING_UNVERIFIED', issue: 'item_source', checks: [] };
    const result = this.collection.save(view, title, details, reviews, fresh);
    if (this.collection.done) this.completed++;
    return result;
  }

  completeItemTitle(view: View, listed: string, node: Control, fresh: View): FindingResult {
    if (!(this.collection instanceof ItemCollection) || this.goals[this.completed]?.kind !== 'findings')
      return { outcome: 'FINDING_UNVERIFIED', checks: [] };
    const result = this.collection.completeTitle(view, listed, node, fresh);
    if (this.collection.done) this.completed++;
    return result;
  }

  observe(view: View, proof: GoalProof = {}) {
    const inCollectionApp = this.collectionApp?.observe(view, proof.launch) ?? true;
    const inSettings = view.app === bluetoothDefinition.apps[this.platform] ||
      (proof.launch?.app === view.app && /^(?:settings|设置|系统设置)$/i.test(proof.launch.name));
    const matchesApp = (name: string, app = view.app) => {
      if (this.collectionApp?.name === name) return inCollectionApp && app === view.app;
      return app === name || appNameMatches(this.platform, app, name) ||
        (proof.launch?.app === app && key(proof.launch.name) === key(name)) ||
        (app === view.app && view.controls.some(c => c.role === 'XCUIElementTypeApplication' &&
          c.labels.some(l => key(l) === key(name))));
    };
    for (let i = 0; i < this.goals.length; i++) {
      const goal = this.goals[i];
      const historical = i < this.completed && i < this.goals.length - 1;
      if (goal.kind === 'switch') {
        const measured = read(view, goal.name)?.checked;
        if (historical && measured === undefined) continue;
        this.readings[i] = measured ?? null;
        if (measured === undefined || (goal.expected !== undefined && measured !== goal.expected)) {
          this.completed = i;
          return;
        }
      } else if (!historical) {
        let satisfied: boolean;
        if (goal.kind === 'findings') satisfied = !!this.collection?.done;
        else if (goal.kind === 'home') satisfied = proof.home === view.app;
        else if (goal.kind === 'settings') satisfied = inSettings;
        else if (goal.kind === 'search') satisfied = i < this.completed ||
          (proof.search === goal.name && (!goal.app || matchesApp(goal.app, proof.searchApp)));
        else satisfied = matchesApp(goal.name);
        if (!satisfied) {
          this.completed = i;
          return;
        }
        if ((goal.kind === 'search' || goal.kind === 'app') && this.goals[i + 1]?.kind === 'findings')
          this.collection?.bind(goal.kind === 'search' ? proof.searchApp ?? view.app : view.app);
      }
      this.completed = Math.max(this.completed, i + 1);
    }
  }

  verify(view: View, proof?: GoalProof): Verification {
    this.observe(view, proof);
    const pending = this.goals[this.completed];
    if (pending) {
      if ((pending.kind === 'search' || pending.kind === 'findings') &&
          this.collectionApp && !this.collectionApp.observe(view, proof?.launch)) {
        const name = this.collectionApp.name;
        const answer = this.zh ? '尚未确认前台应用是“' + name + '”。' : 'I could not confirm “' + name + '” is in the foreground.';
        return { reason: 'APP_NOT_FOREGROUND', answer, checks: [] };
      }
      if (pending.kind === 'findings' && this.collection) {
        const { collected, required } = this.collection.count;
        const answer = this.zh ? '已核实 ' + collected + '/' + required + ' 条符合条件的内容。'
          : 'I verified ' + collected + ' of ' + required + ' requested items.';
        return { reason: 'FINDINGS_INCOMPLETE', answer, checks: [] };
      }
      if (pending.kind === 'switch' && this.readings[this.completed] !== null) {
        const on = this.readings[this.completed];
        const answer = pending.name + (this.zh ? (on ? '仍处于开启状态。' : '仍处于关闭状态。')
          : (on ? ' is still on.' : ' is still off.'));
        return { reason: 'SWITCH_STATE_UNVERIFIED', answer, checks: [] };
      }
      const reason = pending.kind === 'switch' ? 'SWITCH_STATE_UNVERIFIED' : pending.kind === 'search' ?
        'SEARCH_NOT_SUBMITTED' : 'APP_NOT_FOREGROUND';
      const label = this.labels[this.completed];
      const answer = this.zh ? '尚未核实“' + label + '”。' : 'I could not verify “' + label + '”.';
      return { reason, answer, checks: [] };
    }
    const checks = this.switchChecks(view);
    const facts: string[] = [];
    this.goals.forEach((goal, index) => {
      if (goal.kind !== 'switch') return;
      const on = this.readings[index];
      facts.push(goal.name + (this.zh ? (on ? '处于开启状态。' : '处于关闭状态。') : (on ? ' is on.' : ' is off.')));
    });
    const items = this.collection instanceof ItemCollection ? this.collection.resultItems : undefined;
    if (items && !facts.length && this.collection instanceof ItemCollection && this.collection.jsonNames)
      return { checks, items, answer: JSON.stringify(items.map(item => item.title)) };
    if (this.collection) facts.push(this.findings.join('\n'));
    return { checks, items, answer: facts.length ? facts.join(this.zh ? '' : ' ') : undefined };
  }
}
