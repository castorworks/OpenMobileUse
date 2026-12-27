import { terminalRunStatus } from '../../../dist/api/client.js';
import { backgroundTarget, isHomeCommand } from '../../../dist/shared/home.js';
import { listItems } from './requests.mjs';

export const conversationPath = (id) => '/api/conversations/' + encodeURIComponent(id);
export const chatOverview = (chat) => ({ ...chat, updated: chat.updatedAt, stepCount: chat.recordedStepCount });

export async function conversationTag(api, signal, id, deviceId) {
  const response = await api.request(conversationPath(id), { signal });
  const etag = response.headers.get('etag');
  const value = await response.json();
  if (!etag) throw Error('API_INVALID_RESPONSE');
  if (value.deviceId !== deviceId) throw Error('UNKNOWN_CONVERSATION');
  return etag;
}

export async function libraryPage(api, signal, deviceId, cursor) {
  const query = new URLSearchParams({ deviceId, limit: '50' });
  if (cursor) query.set('cursor', cursor);
  const page = await api.json('/api/conversations?' + query, { signal });
  return { items: page.items.map(chatOverview), nextCursor: page.nextCursor };
}

export async function renameConversation(api, signal, deviceId, chatId, title) {
  const value = typeof title === 'string' ? title.trim() : '';
  if (!value || value.length > 100) throw Error('INVALID_TITLE');
  const revision = await conversationTag(api, signal, chatId, deviceId);
  const response = await api.request(conversationPath(chatId), {
    method: 'PATCH', body: { title: value }, headers: { 'If-Match': revision }, signal,
  });
  const etag = response.headers.get('etag');
  const chat = await response.json();
  if (!etag) throw Error('API_INVALID_RESPONSE');
  if (chat.deviceId !== deviceId) throw Error('UNKNOWN_CONVERSATION');
  return { ...chatOverview(chat), revision: etag };
}

export async function deleteConversation(api, signal, deviceId, chatId) {
  const revision = await conversationTag(api, signal, chatId, deviceId);
  await api.request(conversationPath(chatId), { method: 'DELETE', headers: { 'If-Match': revision }, signal });
  return { id: chatId };
}

// A legacy server has no persistent turn outcome in /messages. Answers can
// describe a failure or a pause, so only explicit reply requests imply review.
async function legacyTurns(api, signal, path, lastTurn) {
  const messages = await listItems(api, path + '/messages', { signal });
  const turns = new Map();
  for (const { turn, role, runId, content, createdAt, replyRequested } of messages) {
    if (turn > lastTurn) break;
    const item = turns.get(turn) || { turn, runId, started: createdAt, status: 'unknown' };
    if (role === 'user') item.user = content;
    else {
      Object.assign(item, { assistant: content, replyRequested, ended: createdAt });
      if (replyRequested) item.status = 'failed';
    }
    turns.set(turn, item);
  }
  return { turns: [...turns.values()].filter((turn) => turn.user !== undefined) };
}

async function turnPage(api, signal, path, lastTurn, cursor) {
  const query = new URLSearchParams({ limit: '50' });
  if (cursor) query.set('cursor', cursor);
  try {
    const page = await api.json(path + '/turns?' + query, { signal });
    const turns = page.items.filter(item => item.turn <= lastTurn).reverse().map(item => ({
      ...item, status: item.status || 'unknown', started: item.startedAt, ended: item.finishedAt,
      ...(item.status === 'failed' && item.reason === 'MODEL_STOPPED' && typeof item.user === 'string' &&
        (isHomeCommand(item.user) || backgroundTarget(item.user)) && { resumeHome: true }),
    }));
    return { turns, nextCursor: page.nextCursor };
  } catch (error) {
    if (cursor || ![404, 405].includes(error.status)) throw error;
    return legacyTurns(api, signal, path, lastTurn);
  }
}

export async function readConversation(api, signal, deviceId, chatId, cursor) {
  const path = conversationPath(chatId);
  const response = await api.request(path, { signal });
  const revision = response.headers.get('etag');
  if (!revision) throw Error('API_INVALID_RESPONSE');
  const chat = await response.json();
  if (chat.deviceId !== deviceId) throw Error('UNKNOWN_CONVERSATION');
  return {
    ...chatOverview(chat), ...await turnPage(api, signal, path, chat.lastTurn, cursor),
    recordingId: chat.recordedStepCount ? chat.id : undefined,
    revision,
  };
}

const visible = (run) => ['chat', 'agent', 'replay'].includes(run.kind);
const active = (run) => visible(run) && !terminalRunStatus(run.status);

export async function runSummaries(api, signal, deviceId) {
  const page = (query) => api.json('/api/runs?' + new URLSearchParams({ deviceId, ...query }), { signal });
  let running, history;
  try {
    const [current, previous] = await Promise.all([
      page({ view: 'workbench', activeOnly: 'true', limit: '200' }),
      page({ view: 'workbench', limit: '31' }),
    ]);
    // Older releases silently ignore unknown query parameters.
    if (current.items.every(active) && previous.items.every(visible)) {
      running = current.items;
      history = previous.items;
    }
  } catch (error) {
    if (error.status !== 400) throw error;
  }
  if (!history) {
    const all = await listItems(api, '/api/runs', { query: { deviceId }, signal });
    running = all.filter(active);
    history = all.filter(visible);
  }
  const ended = new Set(history.filter(run => terminalRunStatus(run.status)).map(run => run.id));
  running = running.filter(run => !ended.has(run.id));
  const current = running.find(run => run.status !== 'queued') || running[0];
  return { current, history: history.filter(run => run.id !== current?.id).slice(0, 30) };
}
