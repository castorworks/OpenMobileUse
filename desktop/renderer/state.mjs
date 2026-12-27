export const runActive = (run) => ['queued', 'starting', 'running', 'cancelling'].includes(run?.status);

export function chatIsBusy(state, chat) {
  const summary = state.chat?.id === chat.id ? state.chat : chat;
  return !!(summary.activeRunId || state.active?.chatId === chat.id);
}

export function createSession(api, $) {
  const states = new Map();
  const ui = {
    api, $, states, state, devices: [], selected: '', model: undefined,
    workspaceMode: 'chat', mode: 'select', gesture: null, displayedFrame: null,
    androidPreparing: false, androidSetup: null, scanErrors: {},
  };

  function state(id = ui.selected) {
    if (!states.has(id))
      states.set(id, {
        history: [],
        chats: [],
        chat: null,
        chatCursor: undefined,
        chatQuery: '',
        loadingChats: false,
        chatAction: false,
        draft: '',
        libraryVersion: 0,
        connectionVersion: 0,
        historyVersion: 0,
        runVersion: 0,
        completedRuns: new Set(),
        loadingChat: false,
        recordManual: false,
        frame: null,
        hit: null,
        point: null,
        busy: false,
        active: null,
        current: null,
        notice: '',
        pendingActions: [],
        reviewAfterRun: false,
        diagnostic: null,
      });
    return states.get(id);
  }

  return ui;
}

export function displayRun(s, r) {
  if (!r) return;
  const records = new Map(s.history.map((x) => [x.id, x]));
  records.set(r.id, r);
  s.history = [...records.values()].sort((a, b) => b.started.localeCompare(a.started)).slice(0, 30);
}
