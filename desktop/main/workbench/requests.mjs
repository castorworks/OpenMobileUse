export const devicePath = (id) => '/api/devices/' + encodeURIComponent(id);
export const runPath = (id) => '/api/runs/' + encodeURIComponent(id);

export function errorCode(error) {
  if (error instanceof SyntaxError) return 'INVALID_JSON';
  if (error?.name === 'TimeoutError') return 'API_TIMEOUT';
  if (typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]+$/.test(error.code)) return error.code;
  return /^[A-Z][A-Z_0-9]*(?=:|$)/.exec(error?.message)?.[0] || 'API_REQUEST_FAILED';
}

export async function listItems(api, path, { query = {}, signal, maximum = Infinity } = {}) {
  const items = [];
  const parameters = new URLSearchParams(query);
  parameters.set('limit', String(Math.min(maximum, 200)));
  let cursor;
  do {
    if (cursor) parameters.set('cursor', cursor);
    const page = await api.json(path + '?' + parameters, { signal });
    items.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor && items.length < maximum);
  return items.slice(0, maximum);
}
