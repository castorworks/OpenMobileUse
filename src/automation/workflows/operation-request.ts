import type { SkillInvocation } from './discovery.js';

export function popupAction(id?: string) {
  if (id === 'omu.dismiss-popup') return 'dismissPopup';
  if (id === 'omu.skip-ad') return 'skipAd';
}

function instruction(query: string) {
  return query.trim().replace(/^(?:(?:请|帮我|麻烦|please\b)\s*)+/iu, '').replace(/[。！!.]$/u, '').trim();
}

// A single complete literal can contain words like "send" or a skill ID.
// Do not infer any additional operation from that data.
function literal(raw: string) {
  const s = raw.trim();
  const quoted = /^(?:「([^」]+)」|『([^』]+)』|“([^”]+)”|"([^"]+)")$/u.exec(s);
  if (quoted) return quoted[1] ?? quoted[2] ?? quoted[3] ?? quoted[4];
  if (!s || /[「」『』“”"?!？！，。；,;]|然后|并且|并提交|接着|之后|不要|禁止|如何|是否|\b(?:then|and|without|not|never)\b/iu.test(s))
    return;
  return s;
}

// These requests never need a provider. Keep handoff values on the device
// and never expose an otherwise blocked dialog to a general model turn.
export function localOperation(query: string): SkillInvocation | undefined {
  const s = instruction(query);
  if (/^(?:关闭(?:当前)?(?:应用内|提示)?弹窗|(?:dismiss|close) (?:the )?(?:in-app )?pop-?up)$/iu.test(s))
    return { id: 'omu.dismiss-popup', version: 1 };
  if (/^(?:跳过(?:开屏)?广告|skip (?:the )?(?:ad|advertisement))$/iu.test(s))
    return { id: 'omu.skip-ad', version: 1 };
  const match = /^(?:(?:把|将)当前输入框(?:的)?(?:文字|内容)(?:填入|复制到|转到)|跨应用填入)\s*(.+?)\s*的\s*(.+?)\s*(?:输入框)?$/u.exec(s) ??
    /^transfer (?:the )?(?:current|focused) text to (.+?) in (.+)$/iu.exec(s);
  if (match) {
    const english = /^transfer/i.test(s);
    const appName = literal(match[english ? 2 : 1]), label = literal(match[english ? 1 : 2]);
    if (appName && label) return { id: 'omu.handoff-text', version: 1, skillArgs: { appName, label } };
  }
}

// Only user-supplied names and values can bind a built-in operation. The
// model chooses the operation by ID and version and cannot change its data.
export function operationRequest(query: string): SkillInvocation | undefined {
  const s = instruction(query);
  const make = (name: string, skillArgs: Record<string, string>): SkillInvocation =>
    ({ id: 'omu.' + name, version: 1, skillArgs });
  const named = (name: string, raw: string, extra: Record<string, string> = {}) => {
    const label = literal(raw);
    if (label) return make(name, { label, ...extra });
  };
  const find = /^在?(?:当前)?列表[中里内]?(向上|向下)?(?:查找|寻找|找到|找)\s*(.+)$/u.exec(s) ??
    /^find (?:(above|below) )?(.+?) in (?:the )?list$/iu.exec(s) ??
    /^find in (?:the )?list (?:(above|below) )?(.+)$/iu.exec(s);
  if (find) return named('find-in-list', find[2], { direction: /^(?:向上|above)$/i.test(find[1]) ? 'down' : 'up' });
  const row = /^(?:向|往)?(左|右)滑(?:动)?(?:列表项|列表行|行)\s*(.+)$/u.exec(s) ??
    /^swipe (left|right) (?:on )?(?:the )?(?:row|item) (.+)$/iu.exec(s);
  if (row) return named('swipe-row', row[2], { direction: /^(?:左|left)$/i.test(row[1]) ? 'left' : 'right' });
  const multi = /^(?:勾选多个选项|多选|check multiple)\s*(.+)$/iu.exec(s);
  if (multi) {
    const names = multi[1].split(/[|、]/u).map(literal);
    if (names.length >= 2 && names.every(Boolean)) return make('select-multiple', { labels: names.join('|') });
    return;
  }
  // "Check Bluetooth" asks for a reading. Require an explicit control
  // or a quoted label before offering a write for the English verb.
  const check = /^(取消勾选|勾选|选中单选项|打开开关|关闭开关|check (?:the )?checkbox |check (?=["“「『])|uncheck (?:checkbox )?|turn (?:on|off) switch )\s*(.+)$/iu.exec(s);
  if (check) return named('set-checked', check[2], { checked: String(!/取消|关闭|uncheck|turn off/i.test(check[1])) });
  const slider = /^(?:(?:将|把)?(?:滑块)?(.+?)(?:滑块)?(?:调到|调至|设为)|set slider (.+?) to )\s*(\d{1,3})\s*[%％]$/iu.exec(s);
  if (slider && /滑块|slider/i.test(s)) return named('set-slider', slider[1] ?? slider[2], { percent: slider[3] });
  const fill = /^(?:在)?(?:输入框)?(.+?)(?:输入框)?(?:中|里)?(?:填入|填写)\s*(.+)$/u.exec(s) ??
    /^fill (?:field )?(.+?) with (.+)$/iu.exec(s);
  if (fill && (/输入框|^fill /iu.test(s) || /^在[“「『"]/.test(s))) {
    const text = literal(fill[2]);
    if (text) return named('fill-field', fill[1], { text });
    return;
  }
  const pick = /^(?:在)?(.+?)下拉框(?:中|里)?选择\s*(.+)$/u.exec(s) ??
    /^choose (.+?) from (?:the )?(.+?) (?:dropdown|picker)$/iu.exec(s);
  if (pick) {
    const english = /^choose/i.test(s);
    const option = literal(pick[english ? 1 : 2]);
    if (option) return named('pick-option', pick[english ? 2 : 1], { option });
    return;
  }
  const app = /^(?:切换到|切到|切换应用到|switch to (?:app )?)\s*(.+)$/iu.exec(s);
  if (app) {
    const appName = literal(app[1]);
    if (appName) return make('switch-app', { appName });
    return;
  }
  const single: [string, RegExp][] = [
    ['open-list-item', /^(?:打开列表项|点击列表项|open (?:list item|row) )\s*(.+)$/iu],
    ['expand-section', /^(?:展开分组|展开列表|expand section )\s*(.+)$/iu],
    ['collapse-section', /^(?:收起分组|折叠分组|折叠列表|collapse section )\s*(.+)$/iu],
    ['open-picker', /^(?:打开下拉框|打开选择器|open (?:picker|dropdown) )\s*(.+)$/iu],
    ['choose-option', /^(?:选择选项|选择日期|选择时间|choose option |select option )\s*(.+)$/iu],
    ['wait-for-text', /^(?:等待文字|等待文本|wait for text )\s*(.+?)(?:出现)?$/iu],
  ];
  for (const [name, pattern] of single) {
    const match = pattern.exec(s);
    if (match) return named(name, match[1]);
  }
}
