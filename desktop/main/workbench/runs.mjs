import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { terminalRunStatus } from '../../../dist/api/client.js';
import { nativeText } from '../i18n.mjs';
import { runSummaries } from './history.mjs';
import { formatFrame, readImage, RunPreview } from './preview.mjs';
import { errorCode, runPath } from './requests.mjs';

const runTitles = { chat: 'runChat', agent: 'runAgent', replay: 'runReplay' };
const maximumContinuations = 2;

function progressEvent(event) {
  const { at, data } = event;
  if (event.type === 'run.progress') return { ...data, name: data.name, at };
  if (event.type === 'step.result') return { kind: 'step', name: data.action, status: data.error || data.status, at };
}

function runView(language, run, events = [], display = {}) {
  const lastRound = run.result?.rounds?.at(-1);
  const progress = events.map(progressEvent).filter(Boolean);
  const evidence = lastRound?.evidence;
  for (const entry of evidence || []) {
    if (entry.phase && typeof entry.bluetooth === 'boolean') {
      progress.push({ kind: 'evidence', ...entry, name: entry.page, at: run.finishedAt });
    }
  }
  const title = display.title || run.title;
  const titleKey = !title ? runTitles[run.kind] : undefined;
  return {
    id: run.id,
    lastEventId: Math.max(run.lastEventId || 0, events.at(-1)?.sequence || 0),
    status: run.status,
    mode: run.kind,
    title: titleKey ? nativeText(language, titleKey) : title,
    ...(titleKey && { titleKey }),
    user: display.user,
    ...(display.automatic && { automatic: display.automatic }),
    chatId: run.conversationId || run.result?.conversationId,
    started: run.startedAt || run.createdAt,
    ended: run.finishedAt,
    activity: !terminalRunStatus(run.status) ? progress.at(-1)?.message : undefined,
    events: progress,
    result: lastRound || run.result,
    reason: run.reason || lastRound?.reason,
    cleanupError: run.cleanupError,
  };
}

// Submissions retain their idempotency key across reconnects. A settings
// change starts a new connection generation and discards this generation's
// watchers, history versions and unconfirmed requests together.
export class RunTracker {
  watchers = new Map();
  runVersions = new Map();
  pendingSubmissions = new Map();
  chatChains = new Map();

  constructor(emit, connection) {
    this.emit = emit;
    this.connection = connection;
  }

  reset() {
    for (const chain of this.chatChains.values()) this.release(chain);
    this.watchers.clear();
    this.runVersions.clear();
    this.pendingSubmissions.clear();
  }

  // Track display and stop controls. Scheduling belongs to the service.
  beginChat(api, deviceId, chatId) {
    this.interrupt(deviceId);
    const chain = { api, deviceId, chatId, count: 0,
      version: this.connection.disconnectVersion, controller: new AbortController() };
    this.chatChains.set(deviceId, chain);
    return chain;
  }

  release(chain) {
    if (!chain || this.chatChains.get(chain.deviceId) !== chain) return;
    this.chatChains.delete(chain.deviceId);
    chain.controller.abort();
  }

  interrupt(deviceId, chatId) {
    const chain = this.chatChains.get(deviceId);
    if (chain && (!chatId || !chain.chatId || chain.chatId === chatId)) this.release(chain);
  }

  async nextChat(api, signal, { run, chain }) {
    const result = run.result;
    const valid = () => chain && !signal.aborted && !chain.controller.signal.aborted &&
      chain.api === api && api === this.connection.context().api &&
      chain.version === this.connection.disconnectVersion &&
      !['offline', 'connecting'].includes(this.connection.connectionStatus);
    if (!valid() || chain.count >= maximumContinuations || run.kind !== 'chat' || run.deviceId !== chain.deviceId ||
        run.status !== 'failed' || run.reason !== 'TIME_BUDGET' || run.cleanupError || run.cancelRequestedAt ||
        result?.kind !== 'chat' || result.autoContinuable !== true || result.replyRequested !== false ||
        !result.conversationId || (chain.chatId && result.conversationId !== chain.chatId) ||
        (run.conversationId && result.conversationId !== run.conversationId) || !Number.isSafeInteger(result.turn)) return;
    const { deviceId } = chain;
    if (!result.continuedBy || result.continuedBy === run.id) return;
    const next = await api.getRun(result.continuedBy, signal);
    if (!valid()) return;
    if (next.id !== result.continuedBy || next.deviceId !== deviceId || next.kind !== 'chat' ||
        next.conversationId !== result.conversationId) throw Error('AUTO_CONTINUATION_UNCONFIRMED');
    return { run: next, display: { user: next.title, automatic: ++chain.count } };
  }

  async submit(api, signal, body) {
    // If the network loses an accepted reply, the next attempt must reuse its request and key.
    const fingerprint = JSON.stringify({ ...body, input: { ...body.input, conversationETag: undefined } });
    const chain = body.kind === 'chat' && this.chatChains.get(body.deviceId);
    if (this.pendingSubmissions.has(fingerprint)) this.release(chain);
    const pending = this.pendingSubmissions.get(fingerprint) || { body, idempotencyKey: randomUUID() };
    this.pendingSubmissions.set(fingerprint, pending);
    for (let attempt = 0; ; attempt++) {
      try {
        const run = await api.submitRun(pending.body, { signal, idempotencyKey: pending.idempotencyKey });
        if (!signal.aborted) this.pendingSubmissions.delete(fingerprint);
        return run;
      } catch (error) {
        this.release(chain);
        if (signal.aborted) throw error;
        if (!attempt && this.connection.canRecover(error)) {
          api = await this.connection.recoverConnection(api, signal, error);
          continue;
        }
        if (!['API_TIMEOUT', 'API_UNREACHABLE'].includes(errorCode(error))) {
          this.pendingSubmissions.delete(fingerprint);
          throw error;
        }
        if (attempt) throw Error('RUN_SUBMISSION_UNCONFIRMED');
        await wait(250, undefined, { signal });
      }
    }
  }

  async invoke(api, signal, body) {
    const submitted = await this.submit(api, signal, body);
    signal.throwIfAborted();
    api = this.connection.context().api;
    const run = await api.waitRun(submitted.id, { signal }).catch(async (error) => {
      const recovered = await this.connection.recoverConnection(api, signal, error);
      return recovered.waitRun(submitted.id, { signal });
    });
    const reviewableStep = body.kind === 'step' && (run.reason === 'ACTION_OUTCOME_UNKNOWN' ||
      (body.input.step.action === 'ensureDeviceReady' && run.status === 'failed') ||
      (body.input.step.action === 'tap' &&
        ((run.status === 'cancelled' && run.reason === 'STALE_OBSERVATION') ||
         (run.status === 'failed' && ['COMMENT_PANEL_STILL_OPEN', 'COMMENT_CLOSE_UNCONFIRMED'].includes(run.reason)))));
    if (run.status !== 'succeeded' && !reviewableStep) throw Error(run.reason || 'RUN_FAILED');
    return run;
  }

  async events(api, id, signal, after = 0) {
    const events = [];
    let next = after;
    try {
      for (;;) {
        const page = await api.json(runPath(id) + '/events?limit=200&after=' + next, { signal });
        events.push(...page.items.filter((event) => event.sequence > next));
        if (!page.nextAfter) return events;
        next = page.nextAfter;
      }
    } catch (error) {
      if (error.status === 410) return events;
      throw error;
    }
  }

  async history(id) {
    const { api, signal } = this.connection.context();
    const version = this.runVersions.get(id);
    const { current: active, history: recent } = await runSummaries(api, signal, id);
    // A completed watcher must not be recreated by an older list response.
    if (active && version === this.runVersions.get(id)) this.watch(api, signal, active);
    const history = recent.map(summary => ({ ...runView(this.connection.language, summary), summaryOnly: true }));
    const entry = active && this.watchers.get(active.id);
    return { history, current: entry && !terminalRunStatus(entry.run.status)
      ? runView(this.connection.language, entry.run, entry.events, entry.display) : undefined };
  }

  async runDetails(deviceId, runId) {
    const { api, signal } = this.connection.context();
    try {
      const run = await api.getRun(runId, signal);
      if (run.deviceId !== deviceId || run.id !== runId) throw Error('UNKNOWN_RUN');
      return runView(this.connection.language, run, await this.events(api, runId, signal));
    } catch (error) {
      if (error.status !== 404 && error.status !== 410) throw error;
      return { historyError: 'RUN_DETAILS_EXPIRED', events: [] };
    }
  }

  async stop(id, runId) {
    const { api, signal } = this.connection.context();
    const active = this.watchers.get(runId);
    if (!active || active.run.deviceId !== id) throw Error('RUN_NOT_ACTIVE');
    this.release(active.chain);
    // The service follows the committed link if cancellation races handoff.
    return api.cancelRun(runId, signal).catch(async (error) => {
      const recovered = await this.connection.recoverConnection(api, signal, error);
      return recovered.cancelRun(runId, signal);
    });
  }

  watch(api, signal, run, display, chain) {
    const old = this.watchers.get(run.id);
    if (old) {
      // A history request may discover our submission before its POST
      // response. Only that matching response can grant the watcher a chain.
      if (chain && !old.chain && old.run.deviceId === chain.deviceId) {
        old.chain = chain;
        old.display = display;
      } else if (old.chain !== chain) this.release(chain);
      return runView(this.connection.language, old.run, old.events, old.display);
    }
    if (chain) chain.chatId ??= run.conversationId;
    const target = { device: run.deviceId, runId: run.id };
    const preview = new RunPreview(signal,
      (api, signal, artifact) => readImage(api, signal, run, artifact),
      (image, artifact, metadata) => this.emit({
        type: 'frame', ...target, frame: formatFrame(image, artifact, metadata, this.connection.capabilities),
      }),
      error => this.emit({ type: 'frameError', ...target, error: errorCode(error) }),
    );
    const entry = { run, events: [], last: 0, display, preview, chain };
    this.watchers.set(run.id, entry);
    const announce = (continuedBy) => {
      const record = runView(this.connection.language, entry.run, entry.events, entry.display);
      if (!signal.aborted) {
        this.runVersions.set(run.deviceId, (this.runVersions.get(run.deviceId) || 0) + 1);
        this.emit({ type: 'run', device: run.deviceId, record, ...(continuedBy && { continuedBy }) });
      }
      return record;
    };
    // A child may already have finished and linked a grandchild. Let follow
    // announce that terminal state once, with its verified handoff attached.
    const record = chain && terminalRunStatus(run.status)
      ? runView(this.connection.language, run, [], display) : announce();
    entry.done = this.follow(api, signal, entry, announce).finally(() => {
      this.release(entry.chain);
      preview.close();
      if (this.watchers.get(run.id) === entry) this.watchers.delete(run.id);
    });
    return record;
  }

  async follow(api, signal, entry, announce) {
    const { id, deviceId } = entry.run;
    let disconnected = false;
    let retriedAuth = false;
    while (!signal.aborted) {
      try {
        api = this.connection.context().api;
        const backlog = await this.events(api, id, signal, entry.last);
        for (const event of backlog) {
          entry.last = event.sequence;
          entry.events.push(event);
        }
        entry.run = await api.getRun(id, signal);
        if (entry.run.cancelRequestedAt) this.release(entry.chain);
        disconnected = false;
        if (terminalRunStatus(entry.run.status)) {
          await entry.preview.finish(api, entry.run.artifacts.findLast(value => value.kind === 'screenshot'), entry.run.result?.frame);
          if (entry.chain && entry.run.id === id && entry.run.deviceId === deviceId) {
            entry.handoff = this.nextChat(api, signal, entry).catch(error => {
              if (!entry.chain.controller.signal.aborted || errorCode(error) === 'AUTO_CONTINUATION_UNCONFIRMED')
                entry.run = { ...entry.run, cleanupError: errorCode(error) };
            });
          }
          const next = await entry.handoff;
          announce(next?.run.id);
          if (next && !signal.aborted) {
            this.watch(api, signal, next.run, next.display, entry.chain);
            const child = this.watchers.get(next.run.id);
            return child?.done;
          }
          // Reattach a read-only watcher if the linked run could not be loaded.
          if (!signal.aborted && entry.run.cleanupError === 'AUTO_CONTINUATION_UNCONFIRMED' &&
              api === this.connection.context().api && entry.chain?.version === this.connection.disconnectVersion)
            await this.history(deviceId).catch(() => {});
          return;
        }
        announce();
        const recovered = backlog.findLast((event) => event.type === 'artifact.available' && event.data.kind === 'screenshot');
        entry.preview.show(api, recovered?.data);
        let terminalSeen = false;
        for await (const event of api.events(id, { signal, after: entry.last })) {
          retriedAuth = false;
          if (event.sequence <= entry.last) continue;
          entry.last = event.sequence;
          entry.events.push(event);
          if (event.type === 'run.status') {
            if (event.data.cancelRequestedAt) this.release(entry.chain);
            if (terminalRunStatus(event.data.status)) {
              terminalSeen = true;
              break;
            }
            entry.run = { ...entry.run, ...event.data };
          }
          if (event.type === 'artifact.available') entry.preview.show(api, event.data);
          if (event.type !== 'artifact.available') announce();
        }
        if (terminalSeen) continue;
        this.release(entry.chain);
      } catch (error) {
        this.release(entry.chain);
        if (signal.aborted) return;
        if (error.status === 410) {
          entry.last = (await api.getRun(id, signal).catch(() => entry.run)).lastEventId;
        } else {
          const auth = error.status === 401;
          const recoverable = this.connection.canRecover(error) &&
            !(auth && retriedAuth);
          const stopped = !recoverable && [401, 403, 404].includes(error.status);
          if (stopped) this.runVersions.set(deviceId, (this.runVersions.get(deviceId) || 0) + 1);
          if (!disconnected || stopped)
            this.emit({ type: 'runConnectionError', device: deviceId, runId: id, error: errorCode(error), stopped });
          if (stopped) return;
          disconnected = true;
          if (recoverable) {
            if (auth) retriedAuth = true;
            await this.connection.recoverConnection(api, signal, error).catch(() => {});
          }
        }
      }
      await wait(400, undefined, { signal }).catch(() => {});
    }
  }
}
