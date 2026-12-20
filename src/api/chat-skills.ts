import type { SkillCandidate, SkillCatalog } from '../automation/workflows/catalog.js';
import { parseSkillInvocation, scriptName } from '../automation/workflows/discovery.js';
import { localOperation, popupAction } from '../automation/workflows/operation-request.js';
import { isSkillArguments, validOperationText } from '../automation/workflows/parameters.js';
import type { Platform } from '../devices/types.js';
import { hasPermission, requirePermission, type ApiData, type Grant } from '../storage/api-data.js';

// Bind edit data only from an explicit, complete user instruction. A quote
// containing another skill name is payload and must not influence ranking.
function editRequest(request: string) {
  const text = request.trim().replace(/^(?:请\s*|帮我\s*|please\s+)+/i, '');
  const edit = /^(?:(?:在|向|将|把)?(?:当前)?(?:聚焦的?)?(?:输入框|文本框|搜索框)?(?:的?内容)?(?:末尾|结尾)?\s*)(追加(?:文字|文本)?|继续输入|接着输入|替换为|替换成|改成|改为|append(?: text)?|replace(?: text)? with)\s*(?:「([^」]+)」|“([^”]+)”|"([^"]+)"|『([^』]+)』)[。.!！]?$/iu.exec(text);
  if (edit) {
    const value = edit[2] ?? edit[3] ?? edit[4] ?? edit[5];
    if (!isSkillArguments({ text: value })) return;
    const append = /^(?:追加|继续|接着|append)/i.test(edit[1]);
    return { id: append ? 'omu.append-text' : 'omu.replace-text', args: { text: value } };
  }
  const menu = /^(?:(?:在)?(?:当前)?(?:文字)?编辑菜单(?:中|里)?\s*)?(?:点击|选择|点按|tap\s+)?(?:「|“|")?(全选|复制|剪切|粘贴|select all|copy|cut|paste)(?:」|”|")?[。.!！]?$/iu.exec(text);
  if (menu) {
    const commands: Record<string, string> = { 全选: 'selectAll', 复制: 'copy', 剪切: 'cut', 粘贴: 'paste', 'select all': 'selectAll' };
    const label = menu[1].toLowerCase();
    const command = commands[label] ?? label;
    return { id: 'omu.edit-menu', args: { command } };
  }
}

export async function discoverChatSkills(
  data: ApiData, grant: Grant, skills: SkillCatalog, platform: Platform, query: string,
): Promise<SkillCandidate[]> {
  if (!hasPermission(grant, 'scripts:read')) return [];
  // These literal phone commands run locally even on a host with no skill
  // files. An explicit "run id@version" still requires an installed manifest.
  const local = localOperation(query);
  if (local) {
    const { id, version } = local;
    const action = popupAction(id);
    if (action) return [{ id, version, title: action, platforms: [platform], localCommand: { action } }];
    const { appName, label } = local.skillArgs ?? {};
    if (id !== 'omu.handoff-text' || !validOperationText('appName', appName) || !validOperationText('label', label))
      throw Error('INVALID_SKILL_ARGUMENTS');
    return [{ id, version, title: 'handoffText', platforms: [platform],
      localCommand: { action: 'handoffText', appName, label } }];
  }
  if (parseSkillInvocation(query)) return skills.discover(platform, query);
  const name = scriptName(query);
  if (!name) {
    const edit = editRequest(query);
    if (edit) {
      const matches = await skills.discover(platform, 'run ' + edit.id + '@1 ' + JSON.stringify(edit.args));
      if (matches.length) return matches;
    }
    return skills.discover(platform, query);
  }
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
  if (candidate.localCommand) return { platform, steps: [candidate.localCommand] };
  return skills.resolve(id, version, platform, fingerprint, candidate.skillArgs);
}
