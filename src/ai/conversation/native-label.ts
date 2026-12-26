// The same bounded prefix is used in observations, evidence and scroll
// matching. Never split a surrogate pair or put inferred text in evidence.
export function nativeLabelPrefix(value: string) {
  return value.length <= 140 ? value : value.slice(0, 140).replace(/[\uD800-\uDBFF]$/, '');
}
