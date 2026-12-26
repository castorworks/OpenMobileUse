import { DesktopEmulator } from '../setup/emulator.mjs';
import { randomUUID } from 'node:crypto';
import { prepareReplay } from '../../../dist/automation/recording/replay.js';
import { nativeText } from '../i18n.mjs';
import { Preferences } from '../preferences/preferences.mjs';
import { WorkbenchConnection } from './connection.mjs';
import {
  conversationTag as conversationETag, deleteConversation, libraryPage, readConversation,
  renameConversation, conversationPath,
} from './history.mjs';
import { blockedReason, formatFrame, readImage } from './preview.mjs';
import { devicePath, errorCode, listItems } from './requests.mjs';
import { RunTracker } from './runs.mjs';
import { LivePreview } from './live-preview.mjs';
import { SkillTargets } from './skill-targets.mjs';
import { readGuide, requestGuideDraft } from '../../../dist/guides/client.js';
import { parseGuide } from '../../../dist/guides/document.js';
import { uuid } from '../../../dist/cli/artifacts.js';

function guidePath(id) {
  if (typeof id !== 'string' || !uuid.test(id)) throw Error('INVALID_GUIDE');
  return '/api/guides/' + id;
}

function guideReference(id, version) {
  guidePath(id);
  if (!Number.isSafeInteger(version) || version < 1 || version > 2147483647) throw Error('INVALID_GUIDE');
  return { id, version };
}

function guideHeaders(id, version) {
  guideReference(id, version);
  return { 'If-Match': '"' + id + '-' + version + '"' };
}

export { errorCode };

export class Workbench {
  #review;

  constructor(emit, options = {}) {
    this.emit = emit;
    this.preferences = options.preferences || new Preferences(options.secure, options.systemLanguage);
    this.service = new WorkbenchConnection(emit, this.preferences, options, () => {
      this.#review = undefined;
      this.runs.reset();
    });
    this.runs = new RunTracker(emit, this.service);
    this.live = new LivePreview(emit);
    this.targets = new SkillTargets();
    this.emulator = options.emulator || new DesktopEmulator(
      options.confirmSetup,
      (message, messageKey, messageValues) => this.emit({ type: 'setup', message, messageKey, messageValues }),
      (key, values) => nativeText(this.language, key, values),
    );
  }

  get language() { return this.service.language; }
  get capabilities() { return this.service.capabilities; }
  set capabilities(value) { this.service.capabilities = value; }
  get serviceWarning() { return this.service.serviceWarning; }
  get watchers() { return this.runs.watchers; }

  context() { return this.service.context(); }
  config() { return this.service.config(); }
  updateCapabilities(capabilities) { return this.service.updateCapabilities(capabilities); }
  setLanguage(language) { return this.service.setLanguage(language); }
  automatic() { return this.service.automatic(); }
  connection(status, error, reconnected) { return this.service.connection(status, error, reconnected); }
  ensureConnection(force) { return this.service.ensureConnection(force); }
  checkLocal() { return this.service.checkLocal(); }
  startConnectionMonitor() { return this.service.startConnectionMonitor(); }
  recoverConnection(api, signal, error) { return this.service.recoverConnection(api, signal, error); }
  serviceSettings() { return this.service.serviceSettings(); }
  saveSettings(options) { return this.service.saveSettings(options); }
  diagnoseService() { return this.service.diagnoseService(); }
  async devices(mode) {
    const pending = [...this.runs.chatChains.values()];
    const result = await this.service.devices(mode);
    for (const chain of pending) {
      const device = result.devices.find(row => row.id === chain.deviceId);
      if (!device?.available || (!device.busy && device.needsReview)) this.runs.release(chain);
    }
    return result;
  }
  async antiIdle(change) {
    const { api, signal } = this.context();
    if (this.capabilities?.antiIdle !== true) throw Error('ANTI_IDLE_UNAVAILABLE');
    return api.json('/api/anti-idle', {
      signal, ...(change === undefined ? {} : { method: 'PUT', body: change }),
    });
  }
  livePreview(device, streamId, images) {
    if (!device) return this.live.stop(streamId);
    this.live.start(this.context(), device, streamId, images);
  }

  liveTouch(device, streamId, input) {
    this.runs.interrupt(device);
    return this.live.touch(device, streamId, input);
  }

  liveClipboard(device, streamId, input, host) {
    this.runs.interrupt(device);
    return this.live.clipboard(device, streamId, input, host);
  }

  liveKeyboard(device, streamId, input, host) {
    this.runs.interrupt(device);
    return this.live.keyboard(device, streamId, input, host);
  }

  identifySkillTap(bytes, point) {
    return this.targets.identify(bytes, point);
  }

  async liveAction(deviceId, streamId, step, width, height, conversationId, revision, displayedFrame, recordSkill = false) {
    this.runs.interrupt(deviceId);
    if (!['tap', 'swipe', 'back'].includes(step?.action) && !(recordSkill && step?.action === 'longPress')) throw Error('INVALID_STEP');
    const { api, signal } = this.context();
    const livePreview = this.live.reference(deviceId, streamId, width, height, displayedFrame);
    const input = { step, livePreview };
    if (recordSkill) input.recordSkill = true;
    if (conversationId) {
      input.conversationId = conversationId;
      input.conversationETag = revision ?? await this.conversationTag(api, signal, conversationId, deviceId);
      this.live.reference(deviceId, streamId, width, height, displayedFrame);
    }
    // The existing stream continues to show the result. Do not request a
    // separate screenshot or wait in a queue behind another operator.
    const run = await this.invoke(api, signal, { deviceId, kind: 'step', input, onBusy: 'reject' });
    return {
      result: { ...run.result, status: run.status, reason: run.reason },
      chatId: run.conversationId,
    };
  }

  assertLocalHost() {
    if (!this.preferences.config().local) throw Error('REMOTE_HOST_SETUP');
  }

  startEmulator() {
    this.assertLocalHost();
    return this.emulator.start();
  }

  async library(id, cursor) {
    const { api, signal } = this.context();
    return libraryPage(api, signal, id, cursor);
  }

  async conversation(id, chatId, cursor) {
    const { api, signal } = this.context();
    return readConversation(api, signal, id, chatId, cursor);
  }

  async renameConversation(id, chatId, title) {
    const { api, signal } = this.context();
    return renameConversation(api, signal, id, chatId, title);
  }

  async deleteConversation(id, chatId) {
    this.runs.interrupt(id, chatId);
    const { api, signal } = this.context();
    return deleteConversation(api, signal, id, chatId);
  }

  async conversationTag(api, signal, id, deviceId) {
    return conversationETag(api, signal, id, deviceId);
  }

  async listGuides() {
    const { api, signal } = this.context();
    return listItems(api, '/api/guides', { signal });
  }

  async getGuide({ id }) {
    const { api, signal } = this.context();
    return api.json(guidePath(id), { signal });
  }

  async saveGuide({ id, version, markdown }) {
    const { api, signal } = this.context();
    const body = { markdown: parseGuide(markdown).markdown };
    if (id === undefined && version === undefined) return api.json('/api/guides', { method: 'POST', body, signal });
    return api.json(guidePath(id), { method: 'PUT', headers: guideHeaders(id, version), body, signal });
  }

  async deleteGuide({ id, version }) {
    const { api, signal } = this.context();
    await api.request(guidePath(id), { method: 'DELETE', headers: guideHeaders(id, version), signal });
    return { deleted: true };
  }

  async learnGuide({ goal, recording, conversationId }) {
    const { api, signal } = this.context();
    if (conversationId !== undefined) {
      if (recording !== undefined || typeof conversationId !== 'string' || !uuid.test(conversationId))
        throw Error('INVALID_GUIDE_INPUT');
      recording = await api.json(conversationPath(conversationId) + '/recording', { signal });
    }
    return requestGuideDraft(api, goal, recording, {
      modelProfile: this.config().model || undefined, language: this.language, signal,
    });
  }

  async importGuide(handle) { return { markdown: await readGuide(handle) }; }
  exportGuide({ markdown }) { return parseGuide(markdown).markdown; }

  async exportRecording(deviceId, chatId, revision) {
    if (!uuid.test(deviceId) || !uuid.test(chatId) || !revision) throw Error('INVALID_RECORDING');
    const { api, signal } = this.context();
    const { platform, steps } = await api.json(conversationPath(chatId) + '/recording', { signal });
    if (await this.conversationTag(api, signal, chatId, deviceId) !== revision) throw Error('PRECONDITION_FAILED');
    if (!Array.isArray(steps) || !steps.length || !['android', 'ios', 'harmony'].includes(platform))
      throw Error('INVALID_RECORDING');
    return JSON.stringify({ schemaVersion: 1, platform, steps }, null, 2) + '\n';
  }

  // Opening a file is local. Retain the exact document in the main process
  // so the renderer cannot substitute new steps after the review.
  async reviewRecording(handle, deviceId, platform) {
    this.#review = undefined;
    if (!uuid.test(deviceId)) throw Error('INVALID_RECORDING');
    const { api, signal } = this.context();
    const info = await handle.stat();
    if (!info.isFile() || info.size > 8 * 1024 * 1024) throw Error('INVALID_RECORDING');
    let recording;
    try { recording = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await handle.readFile())); }
    catch { throw Error('INVALID_RECORDING'); }
    await prepareReplay(recording, platform);
    signal.throwIfAborted();
    const ticket = randomUUID();
    this.#review = { ticket, recording, deviceId, api, version: this.service.disconnectVersion };
    return { ticket, count: recording.steps.length, source: JSON.stringify(recording, null, 2) };
  }

  discardReplay(ticket) {
    if (this.#review?.ticket === ticket) this.#review = undefined;
  }

  async confirmReplay(ticket, deviceId) {
    const { api, signal } = this.context();
    const review = this.#review;
    if (!review || ticket !== review.ticket) throw Error('REPLAY_REVIEW_EXPIRED');
    this.#review = undefined;
    const current = () => review.deviceId === deviceId && review.api === this.context().api &&
      review.version === this.service.disconnectVersion && !signal.aborted;
    if (!current()) throw Error('REPLAY_REVIEW_EXPIRED');
    const device = await api.json(devicePath(deviceId), { signal });
    if (!current() || device.id !== deviceId || device.platform !== review.recording.platform)
      throw Error('REPLAY_REVIEW_EXPIRED');
    if (device.state !== 'available') throw Error('DEVICE_UNAVAILABLE');
    if (device.busy) throw Error('DEVICE_BUSY');
    if (device.needsReview) throw Error('PENDING_ACTION_REVIEW_REQUIRED');
    // Submit once. Never retain the recording in the retry cache or resubmit
    // it in response to a lost acknowledgement.
    const run = await api.submitRun({ deviceId, kind: 'replay', input: { recording: review.recording }, onBusy: 'reject' },
      { signal, idempotencyKey: ticket }).catch(error => {
      if (['API_TIMEOUT', 'API_UNREACHABLE'].includes(errorCode(error))) throw Error('REPLAY_SUBMISSION_UNCONFIRMED');
      throw error;
    });
    signal.throwIfAborted();
    if (run.deviceId !== deviceId || run.kind !== 'replay' || !uuid.test(run.id)) throw Error('API_INVALID_RESPONSE');
    this.watch(api, signal, run);
    return run.id;
  }

  submit(api, signal, body) { return this.runs.submit(api, signal, body); }
  invoke(api, signal, body) { return this.runs.invoke(api, signal, body); }
  image(api, signal, run, artifact) { return readImage(api, signal, run, artifact); }

  async frame(api, signal, run, artifact, metadata) {
    return this.formatFrame(await this.image(api, signal, run, artifact), artifact, metadata);
  }

  formatFrame(image, artifact, metadata) {
    return formatFrame(image, artifact, metadata, this.capabilities);
  }

  async capture(api, signal, id) {
    const run = await this.invoke(api, signal, { deviceId: id, kind: 'capture', input: {} });
    if (run.result?.kind !== 'capture') throw Error('API_INVALID_RESPONSE');
    const artifact = run.artifacts.find((value) => value.kind === 'screenshot');
    signal.throwIfAborted();
    return this.frame(this.context().api, signal, run, artifact, run.result);
  }

  async refresh(id) {
    // Refresh also runs after reconnect, device selection and cancellation.
    // None of those events means a person has reviewed the phone.
    const { api, signal } = this.context();
    const frame = await this.capture(api, signal, id);
    const unconfirmed = await listItems(this.context().api, devicePath(id) + '/pending-actions', { signal }).catch((error) => {
      if (error.status === 403) return undefined;
      throw error;
    });
    return { frame, unconfirmed };
  }

  async probe(id) {
    const { api, signal } = this.context();
    const run = await this.invoke(api, signal, { deviceId: id, kind: 'diagnose', input: {} });
    return { ...run.result, unconfirmed: run.result?.pendingActions || [] };
  }

  acknowledgeAction(id, actionId, observationId) {
    this.runs.interrupt(id);
    const { api, signal } = this.context();
    return api.json(devicePath(id) + '/pending-actions/' + encodeURIComponent(actionId) + '/ack', {
      method: 'POST', body: { observationId, outcome: 'accepted_current_state' }, signal,
    });
  }

  async action(id, step, observationId, conversationId, revision, recordSkill = false) {
    this.runs.interrupt(id);
    const { api, signal } = this.context();
    // Preparation rechecks the live screen and never belongs to a recording.
    const preparing = step.action === 'ensureDeviceReady';
    const input = preparing ? { step: { action: 'ensureDeviceReady' } } : { step, observationId };
    if (recordSkill && !preparing) input.recordSkill = true;
    if (!preparing && conversationId) {
      input.conversationId = conversationId;
      input.conversationETag = revision ?? await this.conversationTag(api, signal, conversationId, id);
    }
    let run;
    try {
      run = await this.invoke(api, signal, { deviceId: id, kind: 'step', input,
        preview: !input.recordSkill || !!observationId, ...(input.recordSkill && { onBusy: 'reject' }) });
    } catch (error) {
      const reason = errorCode(error);
      if (reason === 'PENDING_ACTION_REVIEW_REQUIRED') run = { status: 'failed', reason, artifacts: [] };
      else if (step.action === 'tap' && reason === 'STALE_OBSERVATION') {
        // An expired observation can be rejected before a run is created.
        run = { status: 'cancelled', reason, artifacts: [] };
      } else throw error;
    }
    const { frame, captureError, ...receipt } = run.result ?? { action: step.action };
    const result = { ...receipt, status: run.status, ...(run.reason && { reason: run.reason }) };
    if (input.recordSkill && !observationId) return { result };
    try {
      if (['ACTION_OUTCOME_UNKNOWN', 'PENDING_ACTION_REVIEW_REQUIRED'].includes(run.reason))
        return preparing ? { result } : { result, ...await this.refresh(id) };
      const retryPreview = preparing && run.status === 'succeeded' && !blockedReason(frame);
      if (!retryPreview && (captureError || (preparing && !frame))) return { result, captureError };
      if (frame && !captureError && (!retryPreview || frame.gestureObservationId || frame.backObservationId ||
          (frame.stable && frame.observationId))) {
        try {
          const screenshot = run.artifacts.findLast(a => a.kind === 'screenshot');
          return { result, frame: await this.frame(api, signal, run, screenshot, frame) };
        } catch (error) {
          if (!retryPreview) throw error;
        }
      }
      // The unlock animation may still have been visible. Capture once on the
      // original device without repeating preparation or reconciling pending actions.
      signal.throwIfAborted();
      return { result, frame: await this.capture(api, signal, id) };
    } catch (error) {
      return { result, captureError: errorCode(error) };
    }
  }

  events(api, id, signal, after) { return this.runs.events(api, id, signal, after); }
  history(id) { return this.runs.history(id); }
  runDetails(deviceId, runId) { return this.runs.runDetails(deviceId, runId); }
  stop(id, runId) { return this.runs.stop(id, runId); }
  watch(api, signal, run, display, chain) { return this.runs.watch(api, signal, run, display, chain); }
  follow(api, signal, entry, announce) { return this.runs.follow(api, signal, entry, announce); }

  async start(id, kind, choice) {
    const { api, signal } = this.context();
    if (kind !== 'chat') throw Error('UNKNOWN_TASK');
    const message = typeof choice?.message === 'string' && choice.message.trim();
    if (!message || message.length > 2000) throw Error('INVALID_MESSAGE');
    const config = this.config();
    const input = { message, useImages: config.useImages, modelProfile: config.model || undefined };
    if (choice.guideRef !== undefined) input.guideRef = guideReference(choice.guideRef?.id, choice.guideRef?.version);
    const display = { user: message, title: message.slice(0, 64) };
    const maxTimeout = this.capabilities?.limits?.maximumTimeoutMs;
    const timeout = maxTimeout ? { timeoutMs: Math.min(10 * 60_000, maxTimeout) } : {};
    if (this.capabilities?.maxContinuations) input.maxContinuations = this.capabilities.maxContinuations;
    const chain = this.runs.beginChat(api, id, choice.chatId);
    try {
      if (choice.chatId) {
        input.conversationId = choice.chatId;
        input.conversationETag = choice.revision ?? await this.conversationTag(api, signal, choice.chatId, id);
      }
      const run = await this.submit(api, signal, { deviceId: id, kind, input, preview: true, ...timeout });
      this.watch(api, signal, run, display, chain);
      return run.id;
    } catch (error) {
      this.runs.release(chain);
      throw error;
    }
  }

  async shutdown() {
    this.#review = undefined;
    this.targets.close();
    this.service.shutdown();
    const observers = Array.from(this.watchers.values(), (run) => run.done);
    await Promise.allSettled([this.live.stop(), this.emulator.close({ keepRunning: true }), ...observers]);
  }
}
