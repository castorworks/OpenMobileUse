import { DesktopEmulator } from '../setup/emulator.mjs';
import { isSkillArguments } from '../../../dist/automation/workflows/parameters.js';
import { nativeText } from '../i18n.mjs';
import { Preferences } from '../preferences/preferences.mjs';
import { WorkbenchConnection } from './connection.mjs';
import { chatOverview, conversationPath, readConversation } from './history.mjs';
import { blockedReason, formatFrame, readImage } from './preview.mjs';
import { devicePath, errorCode, listItems } from './requests.mjs';
import { RunTracker } from './runs.mjs';
import { LivePreview } from './live-preview.mjs';
import { ScriptLibrary } from './scripts.mjs';

export { errorCode };

export class Workbench {
  constructor(emit, options = {}) {
    this.emit = emit;
    this.preferences = options.preferences || new Preferences(options.secure, options.systemLanguage);
    this.service = new WorkbenchConnection(emit, this.preferences, options, () => this.runs.reset());
    this.runs = new RunTracker(emit, this.service);
    this.live = new LivePreview(emit);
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
  devices() { return this.service.devices(); }
  livePreview(device, streamId, images) {
    if (!device) return this.live.stop(streamId);
    this.live.start(this.context(), device, streamId, images);
  }

  liveTouch(device, streamId, input) {
    return this.live.touch(device, streamId, input);
  }

  async liveAction(deviceId, streamId, step, width, height, conversationId, revision, displayedFrame) {
    if (!['tap', 'swipe', 'back'].includes(step?.action)) throw Error('INVALID_STEP');
    const { api, signal } = this.context();
    const livePreview = this.live.reference(deviceId, streamId, width, height, displayedFrame);
    const input = { step, livePreview };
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

  async library(id) {
    const { api, signal } = this.context();
    const rows = await listItems(api, '/api/conversations', { query: { deviceId: id }, signal });
    return rows.map(chatOverview);
  }

  async conversation(id, chatId, cursor) {
    const { api, signal } = this.context();
    return readConversation(api, signal, id, chatId, cursor);
  }

  async conversationTag(api, signal, id, deviceId) {
    const response = await api.request(conversationPath(id), { signal });
    const etag = response.headers.get('etag');
    const value = await response.json();
    if (!etag) throw Error('API_INVALID_RESPONSE');
    if (value.deviceId !== deviceId) throw Error('UNKNOWN_CONVERSATION');
    return etag;
  }

  scriptLibrary() {
    const { api, signal } = this.context();
    return new ScriptLibrary(api, signal);
  }

  scripts(includeArchived = false, includeSkills = false) {
    return this.scriptLibrary().list(includeArchived, includeSkills);
  }

  async importScript(title, text) {
    if (typeof text !== 'string' || Buffer.byteLength(text) > 8 * 1024 * 1024) throw Error('INVALID_FILE');
    return (await this.scriptLibrary().create({ source: 'document', title, script: JSON.parse(text) })).id;
  }

  async saveRecording(conversationId, title) {
    return (await this.scriptLibrary().create({ source: 'conversationRecording', conversationId, title })).id;
  }

  async continueRecording(deviceId, sourceScriptId, sourceScriptETag) {
    const { api, signal } = this.context();
    return api.json('/api/conversations', { method: 'POST', signal, body: { deviceId, sourceScriptId, sourceScriptETag } });
  }

  scriptInfo(id) {
    return this.scriptLibrary().entry(id);
  }

  renameScript(id, title, revision) {
    return this.scriptLibrary().patch(id, { title }, revision);
  }

  removeScript(id, revision) {
    return this.scriptLibrary().patch(id, { archived: true }, revision);
  }

  restoreRecording(id, revision) {
    return this.scriptLibrary().patch(id, { archived: false }, revision);
  }

  exportScript(id) {
    return this.scriptLibrary().export(id);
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
    const { api, signal } = this.context();
    return api.json(devicePath(id) + '/pending-actions/' + encodeURIComponent(actionId) + '/ack', {
      method: 'POST', body: { observationId, outcome: 'accepted_current_state' }, signal,
    });
  }

  async action(id, step, observationId, conversationId, revision) {
    const { api, signal } = this.context();
    // Preparation rechecks the live screen and never belongs to a recording.
    const preparing = step.action === 'ensureDeviceReady';
    const input = preparing ? { step: { action: 'ensureDeviceReady' } } : { step, observationId };
    if (!preparing && conversationId) {
      input.conversationId = conversationId;
      input.conversationETag = revision ?? await this.conversationTag(api, signal, conversationId, id);
    }
    let run;
    try {
      run = await this.invoke(api, signal, { deviceId: id, kind: 'step', input, preview: true });
    } catch (error) {
      const reason = errorCode(error);
      if (reason === 'PENDING_ACTION_REVIEW_REQUIRED') run = { status: 'needs_review', reason, artifacts: [] };
      else if (step.action === 'tap' && reason === 'STALE_OBSERVATION') {
        // An expired observation can be rejected before a run is created.
        run = { status: 'cancelled', reason, artifacts: [] };
      } else throw error;
    }
    const { frame, captureError, ...receipt } = run.result ?? { action: step.action };
    const result = { ...receipt, status: run.status, ...(run.reason && { reason: run.reason }) };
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
  history(id, scriptsOnly) { return this.runs.history(id, scriptsOnly); }
  runDetails(deviceId, runId) { return this.runs.runDetails(deviceId, runId); }
  stop(id, runId) { return this.runs.stop(id, runId); }
  watch(api, signal, run, display) { return this.runs.watch(api, signal, run, display); }
  follow(api, signal, entry, announce) { return this.runs.follow(api, signal, entry, announce); }

  async start(id, kind, choice) {
    const { api, signal } = this.context();
    let input, display;
    if (kind === 'chat') {
      const message = typeof choice?.message === 'string' && choice.message.trim();
      if (!message || message.length > 2000) throw Error('INVALID_MESSAGE');
      const config = this.config();
      input = { message, useImages: config.useImages, modelProfile: config.model || undefined };
      if (choice.chatId) {
        input.conversationId = choice.chatId;
        input.conversationETag = choice.revision ?? await this.conversationTag(api, signal, choice.chatId, id);
      }
      display = { user: message, title: message.slice(0, 64) };
    } else if (kind === 'script' && choice && typeof choice === 'object' &&
        ('skillId' in choice || 'skillVersion' in choice || 'skillArgs' in choice)) {
      const { skillId, skillVersion, skillArgs, title } = choice;
      if (typeof skillId !== 'string' || !skillId.trim() || !Number.isSafeInteger(skillVersion) ||
          skillVersion < 1 || 'id' in choice) throw Error('INVALID_SKILL');
      if (skillArgs !== undefined && !isSkillArguments(skillArgs)) throw Error('INVALID_SKILL_ARGUMENTS');
      input = { skillId, skillVersion, ...(skillArgs && { skillArgs }) };
      const reference = skillId + ' v' + skillVersion;
      display = { title: typeof title === 'string' && title.trim() ? title + ' · ' + reference : reference };
    } else if (kind === 'script') {
      const scriptId = typeof choice === 'string' ? choice : choice?.id;
      if (!scriptId) throw Error('UNKNOWN_SCRIPT');
      input = { scriptId };
      display = { title: typeof choice?.title === 'string' ? choice.title : undefined };
    } else throw Error('UNKNOWN_TASK');
    const maxTimeout = this.capabilities?.limits?.maximumTimeoutMs;
    const run = await this.submit(api, signal, { deviceId: id, kind, input, preview: true,
      ...(kind === 'chat' && maxTimeout ? { timeoutMs: Math.min(10 * 60_000, maxTimeout) } : {}) });
    this.watch(api, signal, run, display);
    return run.id;
  }

  async shutdown() {
    this.service.shutdown();
    const observers = Array.from(this.watchers.values(), (run) => run.done);
    await Promise.allSettled([this.live.stop(), this.emulator.close({ keepRunning: true }), ...observers]);
  }
}
