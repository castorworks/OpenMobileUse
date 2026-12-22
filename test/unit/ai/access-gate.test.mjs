import assert from 'node:assert/strict';
import test from 'node:test';
import { accessGate } from '../../../dist/ai/conversation/access-gate.js';

const page = (...controls) => ({ width: 400, height: 800, controls });
const node = (label, y, role = 'Text', props = {}) => ({
  role, labels: [label], bounds: { x: 40, y, width: 320, height: 40 },
  enabled: true, editable: false, secret: false, ...props,
});
const ocr = (...texts) => new Map(texts.map((text, i) => ['v' + i, { text, x: 0.5, y: 0.4 + i * 0.1 }]));

for (const [platform, textRole, buttonRole] of [
  ['harmony', 'Text', 'Text'],
  ['android', 'android.widget.TextView', 'android.widget.Button'],
  ['ios', 'XCUIElementTypeStaticText', 'XCUIElementTypeButton'],
]) {
  test(platform + ' recognizes a content login wall without relying on app or element IDs', () => {
    const view = page(node('评价(418)', 60, textRole),
      node('登录后查看评价信息', 360, textRole), node('立即登录', 430, buttonRole));
    assert.equal(accessGate(view), 'login');
    assert.equal(accessGate(page(node('验证手机号', 180, textRole), node('短信验证码', 290, textRole))), 'verification');
  });
}

test('native and OCR evidence can corroborate each other in either language', () => {
  assert.equal(accessGate(page(), ocr('登 录 后 查 看 评 价 信 息', '立 即 登 录')), 'login');
  assert.equal(accessGate(page(node('立即登录，按钮', 410)), ocr('登录后才能查看评论')), 'login');
  assert.equal(accessGate(page(node('Sign in to see all reviews.', 310)), ocr('Sign in')), 'login');
  assert.equal(accessGate(page(), ocr('登入後查看評價資訊', '立即登入')), 'login');
  assert.equal(accessGate(page(), ocr('Login required')), 'login');
  assert.equal(accessGate(page(), ocr('Verify your phone number', 'SMS code')), 'verification');
  assert.equal(accessGate(page(node('获取验证码', 330)), ocr('短信验证码')), 'verification');
});

test('explicit challenges and ordinary fields asking for credentials require a handoff', () => {
  for (const text of ['请输入短信验证码', '请输入支付密码', '请拖动滑块完成验证', 'Enter your 6-digit verification code',
    'Please verify your identity', 'Enter your password'])
    assert.equal(accessGate(page(), ocr(text)), 'verification', text);
  const field = node('手机号', 220, 'TextInput', { editable: true, value: '' });
  assert.equal(accessGate(page(field, node('登录', 390))), 'login');
  assert.equal(accessGate(page({ ...field, labels: ['验证码'] })), 'verification');
});

test('optional account actions, promotions, help text and unrelated labels do not block browsing', () => {
  for (const labels of [
    ['评价(418)', '立即登录', '全部评价', '环境很好'],
    ['登录后享会员价', '立即登录'], ['登录后领取优惠券', '去登录'], ['登录后查看更多', '立即登录'],
    ['登录后查看评价信息', '登录', '继续浏览'], ['Sign in to continue', 'Continue as guest'],
    ['Sign in for personalized recommendations', 'Sign in'], ['Log in', 'Sign up'],
    ['无需登录即可查看评价', '登录'], ['如何解决登录后查看评价失败的问题', '立即登录'],
    ['验证手机号', '已验证'], ['验证码登录', '密码登录'], ['安全验证设置', '短信验证码'],
  ]) assert.equal(accessGate(page(), ocr(...labels)), undefined, labels.join(' / '));
  assert.equal(accessGate(page(node('立即登录', 10), node('登录后查看评价信息', 730))), undefined);
});

test('typed queries cannot create a gate, even when OCR repeats the value', () => {
  for (const value of ['登录后查看评价信息', '请输入短信验证码', 'Sign in to continue']) {
    const field = node(value, 300, 'android.widget.EditText', { editable: true, value });
    assert.equal(accessGate(page(field, node('登录', 410)), ocr(value)), undefined);
  }
});

test('a bare credential heading on a verified article is not a verification form', () => {
  const view = { ...page(), visualFallback: { fingerprint: 'article' }, visualEditorInactive: true };
  const first = '本文介绍账号凭据的用途和保存方法。';
  const second = '读者还可以比较不同应用提供的登录方式。';
  for (const heading of ['验证码', '密码', 'PIN', 'Password']) {
    assert.equal(accessGate(view, ocr(heading, first, second)), undefined, heading);
    assert.equal(accessGate(view, ocr(heading)), 'verification', heading);
    assert.equal(accessGate(view, ocr(heading, first)), 'verification', heading);
    assert.equal(accessGate(view, ocr(heading, first, second, '下一步')), 'verification', heading);
    for (const distant of ['确定', '123456', '••••', '60 秒后重试'])
      assert.equal(accessGate(view, ocr(heading, first, second, ' ', distant)), 'verification', distant);
    assert.equal(accessGate({ ...view, visualEditorInactive: undefined }, ocr(heading, first, second)), 'verification', heading);
    assert.equal(accessGate({ ...view, visualEditorInactive: false }, ocr(heading, first, second)), 'verification', heading);
  }
  for (const prompt of ['请输入短信验证码', '支付密码', '请拖动滑块完成验证', '验证码', '密码']) {
    const controls = prompt === '密码' || prompt === '验证码' ? ['手机验证'] : [];
    assert.equal(accessGate(view, ocr(prompt, first, second, ...controls)), 'verification', prompt);
  }
  assert.equal(accessGate(view, ocr('密码', first, second, '请先登录')), 'login');
});
