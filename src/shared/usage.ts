export type TokenUsage = {
  reportedCalls: number;
  promptTokens: number;
  completionTokens: number;
  cachedTokens?: number;
  cacheMissTokens?: number;
};

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

// Responses from older servers may lack usage or individual cache counters.
// Retain only the fields reported by the provider, never estimate the rest.
export function readTokenUsage(value: unknown): TokenUsage | undefined {
  if (!value || typeof value !== 'object') return;
  const { reportedCalls, promptTokens, completionTokens, cachedTokens, cacheMissTokens } = value as Partial<TokenUsage>;
  if (!count(reportedCalls) || !reportedCalls || !count(promptTokens) || !count(completionTokens)) return;
  return { reportedCalls, promptTokens, completionTokens,
    ...(count(cachedTokens) && { cachedTokens }), ...(count(cacheMissTokens) && { cacheMissTokens }) };
}

export function mergeTokenUsage(values: readonly (TokenUsage | undefined)[]): TokenUsage | undefined {
  let total: TokenUsage | undefined;
  for (const value of values) {
    const item = readTokenUsage(value);
    if (!item) continue;
    if (!total) { total = item; continue; }
    total.reportedCalls += item.reportedCalls;
    total.promptTokens += item.promptTokens;
    total.completionTokens += item.completionTokens;
    for (const field of ['cachedTokens', 'cacheMissTokens'] as const) {
      if (total[field] === undefined || item[field] === undefined) delete total[field];
      else total[field] += item[field];
    }
  }
  return readTokenUsage(total);
}
