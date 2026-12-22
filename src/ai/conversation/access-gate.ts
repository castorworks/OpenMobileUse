import type { View } from '../../execution/step-model.js';

type ScreenText = ReadonlyMap<string, { text: string; x: number; y: number }>;
type Line = { text: string; y: number; field: boolean; ocr?: string };

// Compare complete UI prompts, never substrings in an article, a query or a review.
const key = (text: string) => text.normalize('NFKC').toLowerCase()
  .replace(/[\s,.:;!?，。；、/·-]+/gu, '').replace(/(?:按钮|button)$/u, '')
  .replace(/登[入錄]/gu, '登录').replace(/驗證/gu, '验证').replace(/验证碼/gu, '验证码');
const login = /^(?:(?:请|請|去|立即|马上|现在|一键|快捷|手机|手机号|验证码)?登录(?:注册|註冊)?|(?:sign|log)in(?:now)?)$/u;
const optional = /^(?:跳过|跳過|暂不登录|稍后登录|先逛逛|继续浏览|游客模式|游客访问|skip|notnow|maybelater|(?:browse|continue)asguest|continuewithout(?:signing|logging)in)$/u;
const required = /^(?:请先登录|需要先?登录|请登录后继续|(?:sign|log)inrequired|(?:please|youmust|youneedto)?(?:sign|log)intocontinue)$/u;
const viewPrompt = /^(?:请|請|您需|需要|需)?先?登录(?:后|後|以|再)?(?:才可|才能|方可|可|即可)?(?:查看|浏览|檢視|访问|閱讀|阅读|继续)(?:(?:全部|完整|更多|该|此|本|所有)?(?:评价|評價|评论|評論|留言|详情|詳情|页面|頁面|内容|內容|结果|结果列表|订单|消息|文章|笔记|视频|帖子|信息|資料|资讯|資訊)(?:信息|資訊|内容|详情|区)?)?$/u;
const englishViewPrompt = /^(?:please|youmust|youneedto)?(?:sign|log)into(?:view|see|read|access)(?:all|more|the|this|these|your)?(?:reviews?|comments?|ratings?|details|results?|pages?|content|information|posts?|messages?|orders?)(?:details|information)?$/u;
const account = /^(?:请输入)?(?:手机号(?:码)?|邮箱|账号|用户名|电子邮箱|(?:enter(?:your)?)?(?:phonenumber|mobilenumber|email(?:address)?|username))$/u;
const challenge = /^(?:请(?:先)?完成(?:安全|身份|人机|滑块)验证|请(?:向右)?(?:拖动|滑动)滑块(?:完成|进行)验证|请验证(?:您的?)?身份|(?:please)?(?:verifyyouridentity|completethesecuritycheck|completethecaptcha|verifyyouarehuman)|verificationrequired)$/u;
const verifyTitle = /^(?:验证(?:手机号(?:码)?|手機號(?:碼)?|身份|邮箱)|(?:手机|手机号|身份|安全|短信|人机|邮箱)验证|verify(?:your)?(?:phone(?:number)?|email)|(?:phone|security|identity|email)verification)$/u;
const code = /^(?:(?:短信|手机|邮箱|动态)?验证码|(?:sms|email|verification|security|onetime)code|otp|onetimepassword)$/u;
const requestCode = /^(?:(?:获取|发送|重新发送)(?:短信)?验证码|(?:send|resend|get)(?:verification)?code)$/u;
const enterCode = /^(?:(?:请|請)?(?:输入|輸入)(?:\d位)?(?:(?:短信|手机|邮箱)?验证码|(?:支付|登录)?密码)|(?:please)?enter(?:the|your)?(?:\ddigit)?(?:(?:verification|security|onetime|sms|email)code|passcode|password|pin))$/u;
const bareCredential = /^(?:验证码|密[码碼]|password|pin)$/u;
const password = /^(?:(?:支付|登录)?密[码碼]|password|passcode|pin)$/u;
const confirm = /^(?:确认|确认密码|确定|提交|继续|下一步|取消|验证|解锁|confirm|submit|continue|next|cancel|verify|unlock|ok)$/u;
const entryInstruction = /^(?:(?:请|請)?(?:输入|輸入|填写).{0,16}(?:验证码|密[码碼]|pin)|(?:please)?(?:enter|type).{0,24}(?:code|password|pin))/u;
const credentialValue = /^(?:\d{4,8}|[•●*]{3,})$|(?:验证码已发送|重新获取|重新发送|秒后重试|resendcode|codesentto)/u;

// A bare word from OCR can be a heading. Require nearby prose and rule out
// indications of a credential form before treating it as ordinary content.
function articleHeading(heading: Line, lines: Line[]) {
  if (!heading.ocr || !bareCredential.test(heading.text)) return false;
  const body = new Set<string>();
  let hasSentenceEnd = false;
  for (const line of lines) {
    if (line === heading) continue;
    if ([code, password, login, account, confirm, verifyTitle, requestCode, entryInstruction, credentialValue]
      .some(pattern => pattern.test(line.text)))
      return false;
    if (!line.ocr || line.y <= heading.y || line.y - heading.y > 0.35) continue;
    if ((line.ocr.match(/\p{Script=Han}/gu)?.length ?? 0) < 12 && (line.ocr.match(/\p{L}{2,}/gu)?.length ?? 0) < 6)
      continue;
    body.add(line.text);
    if (/[。！？.!?]\s*$/u.test(line.ocr)) hasSentenceEnd = true;
  }
  return hasSentenceEnd && body.size >= 2;
}

export function accessGate(view: View, screenText?: ScreenText): 'login' | 'verification' | undefined {
  const lines: Line[] = [];
  const fields = view.controls.filter(c => c.editable || c.secret);
  for (const node of view.controls) {
    if (node.secret) continue;
    for (const label of node.labels) {
      if (!label || (node.editable && label === node.value)) continue;
      lines.push({ text: key(label), y: (node.bounds.y + node.bounds.height / 2) / view.height, field: node.editable });
    }
  }
  for (const line of screenText?.values() ?? []) {
    const x = line.x * view.width, y = line.y * view.height;
    if (fields.some(({ bounds: b }) => x >= b.x && x < b.x + b.width && y >= b.y && y < b.y + b.height)) continue;
    lines.push({ text: key(line.text), y: line.y, field: false, ocr: line.text });
  }

  const nearby = (line: Line, pattern: RegExp) => lines.some(item =>
    !item.field && Math.abs(item.y - line.y) <= 0.35 && pattern.test(item.text));
  for (const line of lines) {
    if (challenge.test(line.text) || enterCode.test(line.text)) return 'verification';
    if (code.test(line.text) && (line.field || nearby(line, verifyTitle) || nearby(line, requestCode)))
      return 'verification';
    if (requestCode.test(line.text) && nearby(line, verifyTitle)) return 'verification';
    if (view.visualFallback && (password.test(line.text) || code.test(line.text)) &&
      (view.visualEditorInactive !== true || fields.length || !articleHeading(line, lines))) return 'verification';
  }

  // A navigation button or a promotion offering sign-in is not a wall.
  if (lines.some(line => !line.field && optional.test(line.text))) return;
  for (const line of lines) {
    if ((line.field || view.visualFallback) && account.test(line.text) && nearby(line, login)) return 'login';
    if (line.field) continue;
    if (required.test(line.text)) return 'login';
    if ((viewPrompt.test(line.text) || englishViewPrompt.test(line.text)) && nearby(line, login)) return 'login';
  }
}
