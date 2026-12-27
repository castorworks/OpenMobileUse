import { knownAppName, launchIdPattern } from './app-names.js';

// Shared by the task router and the workbench's resume affordance. Match
// only a complete phone navigation command, never an in-app homepage.
function instruction(text: string) {
  return text.trim().replace(/^(?:(?:请|帮我|麻烦|please\b)\s*)+/iu, '').replace(/[。！!.]$/u, '').trim();
}

export function isHomeCommand(text: string) {
  return /^(?:(?:返回到?|回到?|切换到|退出到)(?:手机|系统)?(?:桌面|主屏幕?)|(?:go|return) home|(?:go|return)(?: back)? to (?:the )?(?:phone['’]s )?home screen)$/iu.test(instruction(text));
}

export const settingsName = /^(?:设置|系统设置|settings)$/iu;

// "Close" can refer to a switch, panel or account. Bind bare requests only
// to known app names or a qualified identifier. Other names require an
// explicit app noun and must resolve on the device before leaving the app.
export function backgroundTarget(query: string) {
  const s = instruction(query);
  const match = /^(?:关闭|关掉|退出|最小化)\s*(.+)$/u.exec(s) ??
    /^(?:close|minimize|exit)\s+(.+)$/iu.exec(s) ??
    /^(?:把|将|让)?(.+?)\s*(?:退到|切到|放到)后台$/u.exec(s);
  if (!match) return;
  const target = match[1].trim();
  if (settingsName.test(target) || knownAppName(target) || launchIdPattern.test(target)) return target;
  const named = /^(?:应用(?:程序)?\s+|(?:the )?app\s+)(.+)$/iu.exec(target) ??
    /^(.+?)(?:应用(?:程序)?|\s+app)$/iu.exec(target);
  const name = named?.[1].trim();
  if (name && /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,79}$/u.test(name) &&
      !/^(?:当前|此|这个|所有|全部|后台|本|all|current|this|the|background)$/iu.test(name) &&
      !/然后|并且|不要|登录|进程|后台|强制|\b(?:and|then|process|force|not)\b/iu.test(name)) return name;
}
