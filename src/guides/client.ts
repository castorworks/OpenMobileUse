import type { FileHandle } from 'node:fs/promises';
import type { ApiClient } from '../api/client.js';
import { guideRequest } from './evidence.js';
import { maxGuideBytes, parseGuide } from './document.js';

export async function readGuide(handle: FileHandle) {
  const info = await handle.stat();
  if (!info.isFile() || info.size > maxGuideBytes) throw Error('INVALID_GUIDE');
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(await handle.readFile()); }
  catch { throw Error('INVALID_GUIDE'); }
  return parseGuide(text).markdown;
}

export async function requestGuideDraft(api: ApiClient, goal: string, recording: unknown,
  options: { modelProfile?: string; language: string; signal?: AbortSignal }) {
  const { modelProfile, language, signal } = options;
  const body = { ...guideRequest(goal, recording), modelProfile, language };
  const { markdown } = await api.json<{ markdown: string }>('/api/guides/learn',
    { method: 'POST', body, signal, timeoutMs: 65000 });
  return { markdown: parseGuide(markdown).markdown };
}
