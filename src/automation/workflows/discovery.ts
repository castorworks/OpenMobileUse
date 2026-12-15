import type { SkillCandidate } from './catalog.js';
import { isSkillArguments, type SkillArguments } from './parameters.js';

export type SkillInvocation = { id: string; version: number; skillArgs?: SkillArguments };

// A data value can contain other skill IDs or names of personal scripts.
// Parse it before discovery and never rank candidates using the JSON body.
export function parseSkillInvocation(query: string): SkillInvocation | undefined {
  const match = /^(?:运行\s*|[Rr][Uu][Nn]\s+)([a-z][a-z0-9_.-]{0,63})@([0-9]+)([\s\S]*)$/.exec(query.trim());
  if (!match) return;
  const [, id, revision, rest] = match;
  const body = rest.trim();
  // Preserve compound requests ("run x@1 and ...") for ordinary planning.
  // Invalid JSON argument types must not fall back to that path.
  if (body && !/^(?:\{|\[|"|true\b|false\b|null\b|-?\d)/.test(body)) return;
  const version = Number(revision);
  if (revision.startsWith('0') || version > 2147483647) throw Error('INVALID_SKILL_ARGUMENTS');
  if (!body) return { id, version };
  let skillArgs: unknown;
  try { skillArgs = JSON.parse(body); } catch { throw Error('INVALID_SKILL_ARGUMENTS'); }
  if (!isSkillArguments(skillArgs)) throw Error('INVALID_SKILL_ARGUMENTS');
  return { id, version, skillArgs };
}

const maxResults = 5;
const words = new Intl.Segmenter('zh', { granularity: 'word' });
const generic = new Set([
  'the', 'and', 'for', 'this', 'that', 'please', 'can', 'you', 'my', 'is', 'it', 'on', 'to', 'in',
  'open', 'launch', 'go', 'check', 'show', 'view', 'run', 'use', 'return', 'get', 'find', 'tell',
  'settings', 'device', 'phone', 'system', 'app', 'page', 'status', 'skill', 'omu',
  '打开', '查看', '看看', '检查', '帮忙', '帮我', '一下', '进入', '运行', '执行', '使用', '返回',
  '设置', '手机', '系统', '应用', '页面', '状态', '技能', '设备', '一个', '当前', '开关',
]);

function normalize(text: string) {
  return text.normalize('NFKC').toLowerCase()
    .replace(/(?<=\p{Script=Han})\s+(?=\p{Script=Han})/gu, '')
    .replace(/(?<=\p{Script=Han})(?:上|里|中|我)?的(?=\p{Script=Han})/gu, '')
    .replace(/\b(?:the|my|your)\b/gu, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

// Keep Latin words whole ("art" must not match "cart"). Chinese keywords
// also work inside a longer sentence without separators.
function contains(text: string, phrase: string) {
  const left = /^\p{Script=Han}/u.test(phrase) ? '' : ' ';
  const right = /\p{Script=Han}$/u.test(phrase) ? '' : ' ';
  return (' ' + text + ' ').includes(left + phrase + right);
}

function meaningful(text: string) {
  return [...text].length > 1 && !generic.has(text) && /\p{L}/u.test(text);
}

function rank(skill: SkillCandidate, query: string, topics: string[], ids: Set<string>) {
  if (ids.has(skill.id) && meaningful(skill.id)) return 1000;
  const title = normalize(skill.title);
  const keywords = skill.keywords?.map(normalize) ?? [];
  if (title === query) return 900;
  if (keywords.includes(query)) return 850;
  let score = 0;
  for (const phrase of [title, ...keywords]) {
    if (meaningful(phrase) && contains(query, phrase)) score = Math.max(score, 500 + phrase.length);
  }
  if (score) return score;
  const description = skill.description ? normalize(skill.description) : '';
  if (description === query) return 200;
  if (!topics.length) return 0;
  // Legacy manifests may have only an ID and a title. Require the whole
  // subject of the request rather than matching an incidental shared word.
  const subject = normalize(skill.id + ' ' + title);
  if (topics.every(topic => contains(subject, topic))) return 300;
  if (topics.every(topic => contains(description, topic))) return 100;
  return 0;
}

export function selectCandidates(candidates: SkillCandidate[], request: string): SkillCandidate[] {
  const text = request.normalize('NFKC').toLowerCase().trim();
  const pins = new Set(Array.from(text.matchAll(/(?<![a-z0-9_.-])[a-z][a-z0-9_.-]*@[a-z0-9_.-]+/g),
    match => match[0].replace(/\.$/, '')));
  if (pins.size) {
    // An absent or incompatible exact revision must never silently select
    // another revision or another skill with similar keywords.
    const revisions = new Map(candidates.filter(skill => !skill.parameters)
      .map(skill => [skill.id + '@' + skill.version, skill]));
    return [...pins].flatMap(pin => revisions.get(pin) ?? []).slice(0, maxResults);
  }
  const query = normalize(text);
  if ([...query].length < 2) return [];
  const ids = new Set(Array.from(text.matchAll(/[a-z][a-z0-9_.-]*/g), match => match[0].replace(/\.$/, '')));
  const topics = [...new Set(Array.from(words.segment(query), entry => entry.segment).filter(meaningful))];
  const latest = new Map<string, SkillCandidate>();
  for (const skill of candidates) {
    const current = latest.get(skill.id);
    if (!current || current.version < skill.version) latest.set(skill.id, skill);
  }
  return Array.from(latest.values(), skill => ({ skill, score: rank(skill, query, topics, ids) }))
    .filter(item => !item.skill.parameters && item.score > 0)
    .sort((a, b) => b.score - a.score || (a.skill.id < b.skill.id ? -1 : 1))
    .slice(0, maxResults)
    .map(item => item.skill);
}
