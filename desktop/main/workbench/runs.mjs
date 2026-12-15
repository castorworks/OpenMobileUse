import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { terminalRunStatus } from '../../../dist/api/client.js';
import { nativeText } from '../i18n.mjs';
import { runSummaries } from './history.mjs';
import { formatFrame, readImage, RunPreview } from './preview.mjs';
import { errorCode, runPath } from './requests.mjs';

const runTitles = { chat: 'runChat', script: 'runScript', agent: 'runAgent' };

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
    mode: run.kind === 'agent' ? 'script' : run.kind,
    title: titleKey ? nativeText(language, titleKey) : title,
    ...(titleKey && { titleKey }),
    user: display.user,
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

  constructor(emit, connection) {
    this.emit = emit;
    this.connection = connection;
  }

  reset() {
    this.watchers.clear();
    this.runVersions.clear();
    this.pendingSubmissions.clear();
  }

  async submit(api, signal, body) {
    // If the network loses an accepted reply, the next attempt must reuse its request and key.
    const fingerprint = JSON.stringify({ ...body, input: { ...body.input, conversationETag: undefined } });
    const pending = this.pendingSubmissions.get(fingerprint) || { body, idempotencyKey: randomUUID() };
    this.pendingSubmissions.set(fingerprint, pending);
    for (let attempt = 0; ; attempt++) {
      try {
        const run = await api.submitRun(pending.body, { signal, idempotencyKey: pending.idempotencyKey });
        if (!signal.aborted) this.pendingSubmissions.delete(fingerprint);
        return run;
      } catch (error) {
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
      (body.input.step.action === 'ensureDeviceReady' && run.status === 'needs_review') ||
      (body.input.step.action === 'tap' &&
        ((run.status === 'cancelled' && run.reason === 'STALE_OBSERVATION') ||
         (run.status === 'needs_review' && ['COMMENT_PANEL_STILL_OPEN', 'COMMENT_CLOSE_UNCONFIRMED'].includes(run.reason)))));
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

  async history(id, scriptsOnly = false) {
    const { api, signal } = this.connection.context();
    const version = this.runVersions.get(id);
    const { current: active, history: recent } = await runSummaries(api, signal, id, scriptsOnly);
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
    return api.cancelRun(runId, signal).catch(async (error) => {
      const recovered = await this.connection.recoverConnection(api, signal, error);
      return recovered.cancelRun(runId, signal);
    });
  }

  watch(api, signal, run, display) {
    const old = this.watchers.get(run.id);
    if (old) return runView(this.connection.language, old.run, old.events, old.display);
    const target = { device: run.deviceId, runId: run.id };
    const preview = new RunPreview(signal,
      (api, signal, artifact) => readImage(api, signal, run, artifact),
      (image, artifact, metadata) => this.emit({
        type: 'frame', ...target, frame: formatFrame(image, artifact, metadata, this.connection.capabilities),
      }),
      error => this.emit({ type: 'frameError', ...target, error: errorCode(error) }),
    );
    const entry = { run, events: [], last: 0, display, preview };
    this.watchers.set(run.id, entry);
    const announce = () => {
      const record = runView(this.connection.language, entry.run, entry.events, entry.display);
      if (!signal.aborted) {
        this.runVersions.set(run.deviceId, (this.runVersions.get(run.deviceId) || 0) + 1);
        this.emit({ type: 'run', device: run.deviceId, record });
      }
      return record;
    };
    const record = announce();
    entry.done = this.follow(api, signal, entry, announce).finally(() => {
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
        disconnected = false;
        if (terminalRunStatus(entry.run.status)) {
          await entry.preview.finish(api, entry.run.artifacts.findLast(value => value.kind === 'screenshot'), entry.run.result?.frame);
          announce();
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
      } catch (error) {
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
