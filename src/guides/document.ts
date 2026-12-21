import { parseDocument, stringify } from 'yaml';
import type { Platform } from '../devices/types.js';
import { ApiError } from '../storage/api-data.js';

export const maxGuideBytes = 16 * 1024;
const frontmatter = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*\n/;

export interface GuideDocument {
  name: string;
  description: string;
  platforms: Platform[];
  keywords: string[];
  markdown: string;
}

function invalid(): never {
  throw new ApiError(422, 'INVALID_GUIDE');
}

function field(value: unknown, limit: number) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > limit ||
      /[\p{Cc}\p{Cs}\u2028\u2029]/u.test(value.trim())) invalid();
  return value.trim();
}

// Only the four data fields below can influence discovery. YAML maps stay
// maps so that even malformed keys cannot become object properties.
function metadata(header: string) {
  try {
    const doc = parseDocument(header, { stringKeys: true, merge: false, resolveKnownTags: false });
    if (doc.errors.length || doc.warnings.length) invalid();
    const data: unknown = doc.toJS({ mapAsMap: true, maxAliasCount: 0 });
    if (!(data instanceof Map) ||
        [...data.keys()].some(key => !['name', 'description', 'platforms', 'keywords'].includes(key))) invalid();
    return data;
  } catch {
    invalid();
  }
}

function readDocument(markdown: string, platform?: Platform): GuideDocument {
  if (typeof markdown !== 'string' || Buffer.byteLength(markdown) > maxGuideBytes) invalid();
  markdown = markdown.replace(/^\uFEFF/, '').replaceAll('\r\n', '\n');
  if (/[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Cs}\u202a-\u202e\u2066-\u2069]/u.test(markdown)) invalid();
  const match = frontmatter.exec(markdown);
  if (!match || Buffer.byteLength(match[1]) > 4096 || !markdown.slice(match[0].length).trim()) invalid();
  const data = metadata(match[1]);
  const platforms: unknown = platform ? [platform] :
    data.has('platforms') ? data.get('platforms') : ['android', 'harmony', 'ios'];
  if (!Array.isArray(platforms) || !platforms.length || !platforms.every(isPhonePlatform) ||
      new Set(platforms).size !== platforms.length) invalid();
  const terms: unknown = data.has('keywords') ? data.get('keywords') : [];
  if (!Array.isArray(terms) || terms.length > 16) invalid();
  const keywords = terms.map(term => field(term, 50));
  if (new Set(keywords).size !== keywords.length) invalid();
  const name = field(data.get('name'), 100), description = field(data.get('description'), 500);
  // A demonstration supplies the platform. A model may omit the field,
  // spell it "Android", or propose platforms it never observed.
  const proposed = data.get('platforms');
  if (platform && !(Array.isArray(proposed) && proposed.length === 1 && proposed[0] === platform)) {
    const header = stringify({ name, description, platforms, keywords }, { lineWidth: 0 });
    return parseGuide('---\n' + header + '---\n' + markdown.slice(match[0].length));
  }
  return { name, description, platforms, keywords, markdown };
}

export function parseGuide(markdown: string): GuideDocument {
  return readDocument(markdown);
}

// Some providers wrap a complete answer in a preamble or a Markdown
// fence. Unwrap only model output, never an imported or edited file.
export function learnedDocument(markdown: string, platform: Platform) {
  const text = markdown.replaceAll('\r\n', '\n').trim();
  if (frontmatter.test(text)) return readDocument(text, platform);
  const fences = [...text.matchAll(/^[ \t]*```([^\n]*)$/gm)];
  if (fences.length) {
    if (fences.length !== 2 || !/^(markdown|md)?$/i.test(fences[0][1].trim()) || fences[1][1].trim()) invalid();
    return readDocument(text.slice(fences[0].index + fences[0][0].length, fences[1].index).trim(), platform);
  }
  const start = text.search(/^---[ \t]*$/m);
  if (start < 0) invalid();
  return readDocument(text.slice(start), platform);
}

export function isPhonePlatform(value: unknown): value is Platform {
  return value === 'android' || value === 'ios' || value === 'harmony';
}
