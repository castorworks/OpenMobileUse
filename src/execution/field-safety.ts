import type { Control, View } from '../devices/types.js';
import { observationFailure } from './observation.js';
import { visibleCenter } from './selectors.js';

// Never source a value from an accessibility label, clipboard, or a field
// identified as an authentication challenge even if it is not password-masked.
export const sensitiveText = /密码|密碼|口令|验证码|驗證碼|动态码|動態碼|安全码|安全碼|银行卡号|信用卡号|pass.?word|pass.?code|one.?time.?code|(?:security|verification|sms).?code|card.?number|\b(?:otp|pin|cvc|cvv|token|secret)\b/iu;

export function checkOrdinaryField(view: View, field: Control) {
  visibleCenter(view, field.bounds);
  if ([field.id, field.role, ...field.labels].some(s =>
    sensitiveText.test(s.normalize('NFKC').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .replace(/([a-z])([A-Z])/g, '$1 $2').replaceAll('_', ' '))))
    throw observationFailure('SENSITIVE_OR_BLOCKED_SCREEN', 'SENSITIVE_FIELD_LABEL');
}

// A single inline commit. Control characters and WebDriver special keys
// could submit the field or navigate out of it.
export function validFocusedText(text: unknown): text is string {
  return typeof text === 'string' && !!text.trim() && text.length <= 2000 &&
    !/[\p{Cc}\p{Cs}\u2028\u2029\uE000-\uE05D]/u.test(text) && !text.includes('%s');
}
