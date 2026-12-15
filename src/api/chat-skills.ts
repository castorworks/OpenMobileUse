import type { SkillCandidate, SkillCatalog } from '../automation/workflows/catalog.js';
import { parseSkillInvocation } from '../automation/workflows/discovery.js';
import type { Platform } from '../devices/types.js';
import { hasPermission, requirePermission, type ApiData, type Grant } from '../storage/api-data.js';

// A script title can contain private information. Only search for a name
// supplied by the user, never for text from a screen or a model response.
function scriptName(query: string) {
  const request = query.trim();
  const id = request.match(/\bscript:[a-f0-9-]{36}\b/i);
  if (id) return id[0];
  const match = request.match(/^(?:请\s*)?(?:帮我\s*)?(?:执行|运行|重放|回放|启动|播放)\s*(?:一下\s*)?(?:我的\s*)?(?:录制的?\s*)?脚本\s*[：:]?\s*(.+)$/iu)
    ?? request.match(/^(?:please\s+)?(?:run|execute|replay|play|start)\s+(?:(?:the|my)\s+)?(?:recorded\s+)?script\s*:?\s+(.+)$/iu)
    ?? request.match(/^(?:请\s*)?(?:帮我\s*)?(?:执行|运行|重放|回放|启动|播放)\s*(.+?)\s*脚本[。！!]?$/iu);
  if (!match) return;
  const name = match[1].trim().replace(/[。！!]$/u, '');
  return (name.match(/^[「『“"'](.+?)[」』”"']$/u)?.[1] ?? name).trim();
}

export async function discoverChatSkills(
  data: ApiData, grant: Grant, skills: SkillCatalog, platform: Platform, query: string,
): Promise<SkillCandidate[]> {
  if (!hasPermission(grant, 'scripts:read')) return [];
  if (parseSkillInvocation(query)) return skills.discover(platform, query);
  const name = scriptName(query);
  if (!name) return skills.discover(platform, query);
  const matches = data.namedScripts(grant, platform, name);
  // Never substitute a different workflow for an explicitly named recording.
  if (matches.length !== 1) return [];
  const [item] = matches;
  return [{ id: 'script:' + item.id, version: item.revision, title: item.title, platforms: [platform] }];
}

export async function resolveChatSkill(
  data: ApiData, grant: Grant, skills: SkillCatalog, platform: Platform, candidate: SkillCandidate,
): Promise<unknown> {
  requirePermission(grant, 'scripts:read');
  const { id, version, fingerprint } = candidate;
  if (id.startsWith('script:')) return data.recordedScript(grant, platform, id.slice(7), version);
  return skills.resolve(id, version, platform, fingerprint, candidate.skillArgs);
}
