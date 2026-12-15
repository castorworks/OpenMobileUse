import { ApiError } from '../storage/api-data.js';
import type { HistoryFilter } from '../storage/history-query.js';
import type { Fields } from './routes/types.js';

function pageCursor(fields: Fields, scope: string) {
  let after: string | undefined;
  if (fields.cursor !== undefined) {
    try {
      const [savedScope, savedAfter] = JSON.parse(Buffer.from(String(fields.cursor), 'base64url').toString());
      if (savedScope !== scope || typeof savedAfter !== 'string') throw new Error();
      after = savedAfter;
    } catch {
      throw new ApiError(400, 'INVALID_CURSOR');
    }
  }
  return after;
}

export function sequenceCursor(fields: Fields, scope: string) {
  const after = pageCursor(fields, scope);
  if (after === undefined) return;
  if (!/^\d+$/.test(after) || !Number.isSafeInteger(Number(after))) throw new ApiError(400, 'INVALID_CURSOR');
  return Number(after);
}

export function historyPage(fields: Fields, scope: string): Pick<HistoryFilter, 'limit' | 'before'> {
  const key = pageCursor(fields, scope);
  const parts = key?.split('/');
  if (parts && (parts.length !== 2 || !parts[1] || !Number.isFinite(Date.parse(parts[0]))))
    throw new ApiError(400, 'INVALID_CURSOR');
  return { limit: Number(fields.limit ?? 50) + 1, before: parts && [parts[0], parts[1]] };
}

export function pageResult<T>(filtered: T[], fields: Fields, scope: string, key: (item: T) => string) {
  const limit = Number(fields.limit ?? 50);
  const selected = filtered.slice(0, limit);
  return {
    items: selected,
    nextCursor: filtered.length > limit ?
      Buffer.from(JSON.stringify([scope, key(selected[selected.length - 1])])).toString('base64url') : undefined,
  };
}
export function paginate<T>(items: T[], fields: Fields, scope: string, key: (item: T) => string, ascending = false) {
  const after = pageCursor(fields, scope);
  const compare = (a: string, b: string) => (a === b ? 0 : (a < b ? -1 : 1) * (ascending ? 1 : -1));
  const filtered = items.filter((item) => after === undefined || compare(key(item), after) > 0)
    .sort((a, b) => compare(key(a), key(b)));
  return pageResult(filtered, fields, scope, key);
}

export const newest = (item: { createdAt: string; id: string }) => item.createdAt + '/' + item.id;
export const byId = (item: { id: string }) => item.id;
