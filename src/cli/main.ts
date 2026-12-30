import { lstat, mkdir, open, readFile, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { text as streamText } from 'node:stream/consumers';
import { parseArgs } from 'node:util';
import { ApiClient, ApiError, type RunRequest } from '../api/client.js';
import {
  cliApiErrorHint, cliCommandHelp, cliErrorMessage, cliHelp, cliMessages, defaultCliLocale, readCliLanguage, type CliLocale,
} from './i18n.js';
import { diagnosticHint } from '../devices/diagnostic-hints.js';
import { impacts, type Impact } from '../execution/intent.js';
import { discoverLocalConnection } from '../service/local-connection.js';
import { readStepArguments } from './steps.js';
import { saveCapture, uuid } from './artifacts.js';
import { agentMetrics, progressEvents, runAndWait } from './runs.js';
import { compactObservation, observeArgs } from './observe.js';
import { finishVideoTask, recordingFlags, recordingOptions, videoCommand } from './video.js';
import { recordingCommand, recordingManagement } from '../service/recording/commands.js';
import { object } from '../shared/validation.js';

const stepCommands = ['tap', 'swipe', 'input', 'launch', 'goHome', 'recentApps', 'back', 'waitFor', 'switchApp', 'dismissKeyboard',
  'longPress', 'doubleTap', 'drag', 'placeCursor', 'editMenu'];
const bluetoothTask = 'settings.bluetoothRoundTrip';
const json = (value: unknown) => console.log(JSON.stringify(value, null, 2));

type Device = {
  id: string;
  platform: string;
  name: string;
  state: string;
  errorCode?: string;
};

function commonArgs(args: string[]) {
  return parseArgs({
    args,
    options: {
      device: { type: 'string' },
      guide: { type: 'string' },
      'max-continuations': { type: 'string' },
      'max-model-calls': { type: 'string' },
      'forbid-effects': { type: 'string' },
      mode: { type: 'string' },
      monitor: { type: 'boolean' },
      detach: { type: 'boolean' },
      'timeout-ms': { type: 'string' },
      'record-seconds': { type: 'string' },
      'record-start': { type: 'string' },
      ...recordingFlags,
      conversation: { type: 'string' },
      import: { type: 'string' },
      task: { type: 'string' },
      message: { type: 'string' },
      vision: { type: 'boolean' },
      'model-profile': { type: 'string' },
      model: { type: 'string' },
      'base-url': { type: 'string' },
      'api-key-env': { type: 'string' },
      repeat: { type: 'string' },
      output: { type: 'string' },
      'include-layout': { type: 'boolean' },
      json: { type: 'boolean' },
    },
  }).values;
}

async function allPages<T>(api: ApiClient, path: string, firstQuery = '') {
  const items: T[] = [];
  const monitor = firstQuery.includes('monitor=true');
  let cursor: string | undefined;
  do {
    const query: string = cursor === undefined ? firstQuery : '?cursor=' + encodeURIComponent(cursor) + (monitor ? '&monitor=true' : '');
    const page: { items: T[]; nextCursor?: string } = await api.json(path + query);
    items.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return items;
}

async function deviceList(api: ApiClient, monitor = false) {
  const devices = await allPages<Device>(api, '/api/devices', monitor ? '?monitor=true' : '?refresh=true');
  const { drivers } = await api.json<{ drivers: { platform: string; available: boolean }[] }>('/api/capabilities');
  return {
    devices: devices.map((device) => ({
      ...device,
      model: device.name,
      available: device.state === 'available',
    })),
    unavailable: drivers.filter((driver) => !driver.available).map((driver) => driver.platform),
  };
}

async function main([command, ...args]: string[], locale: CliLocale) {
  const messages = cliMessages[locale];
  if (!command || command === '--help') {
    console.log(cliHelp(messages));
    return;
  }
  if (!Object.hasOwn(messages.commands, command)) throw Error(cliHelp(messages));
  if (args.length === 1 && args[0] === '--help') {
    const help = cliCommandHelp(messages, command);
    if (help) {
      console.log(help);
      return;
    }
  }
  if (command === 'serve' || command === 'auth') {
    const { serveFromArgs, authFromArgs } = await import('./server.js');
    await (command === 'serve' ? serveFromArgs(args) : authFromArgs(args));
    return;
  }
  const baseURL = process.env.OMU_API_URL ?? (await discoverLocalConnection())?.url;
  const api = new ApiClient({ baseURL, token: process.env.OMU_API_TOKEN ?? '' });
  if (command === 'video') {
    const result = await videoCommand(api, args);
    json(result);
    if ('status' in result && result.status === 'failed') process.exitCode = 1;
    return;
  }
  if (command === 'recording') {
    const { values: { conversation, output, through } } = parseArgs({ args, options: {
      conversation: { type: 'string' }, output: { type: 'string' }, through: { type: 'string' }, json: { type: 'boolean' },
    } });
    if (!conversation || !uuid.test(conversation) || !output || extname(output).toLowerCase() !== '.json' ||
        (through !== undefined && !/^[1-9]\d{0,8}$/.test(through))) throw Error(cliCommandHelp(messages, command));
    const tape = await api.json<{ platform: string; steps: unknown[] }>(
      '/api/conversations/' + conversation + '/recording' + (through ? '?throughTurn=' + through : ''));
    if (!Array.isArray(tape.steps) || !tape.steps.length) throw new ApiError('API_INVALID_RESPONSE', 200);
    const recording = { schemaVersion: 1, platform: tape.platform, steps: tape.steps };
    await writeFile(output, JSON.stringify(recording, null, 2) + '\n', { flag: 'wx', mode: 0o600, flush: true });
    json({ output, platform: tape.platform, stepCount: tape.steps.length });
    return;
  }
  if (command === 'replay') {
    const { values: { device, recording, 'timeout-ms': timeout } } = parseArgs({ args, options: {
      device: { type: 'string' }, recording: { type: 'string' }, 'timeout-ms': { type: 'string' }, json: { type: 'boolean' },
    } });
    if (!device || !uuid.test(device) || !recording || (timeout !== undefined && !/^[1-9]\d{0,8}$/.test(timeout)))
      throw Error(cliCommandHelp(messages, command));
    const file = await lstat(recording);
    if (!file.isFile() || file.size > 8 * 1024 * 1024) throw Error('INVALID_RECORDING');
    let tape: unknown;
    try { tape = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await readFile(recording))); }
    catch { throw Error('INVALID_RECORDING'); }
    // Reject sensitive or unsupported content before sending it to a remote
    // host. The service independently verifies the actual device platform.
    if (!object(tape) || (tape.platform !== 'android' && tape.platform !== 'harmony' && tape.platform !== 'ios'))
      throw Error('INVALID_RECORDING');
    const { prepareReplay } = await import('../automation/recording/replay.js');
    await prepareReplay(tape, tape.platform);
    const { run, cancelError } = await runAndWait(api, { deviceId: device, kind: 'replay',
      timeoutMs: timeout ? Number(timeout) : undefined, input: { recording: tape } });
    json({ runId: run.id, deviceId: device, status: run.status, reason: run.reason,
      completedSteps: run.result?.completedSteps ?? 0, cleanupError: run.cleanupError, cancelError });
    process.exitCode = run.status === 'succeeded' ? 0 : 1;
    return;
  }
  if (command === 'runs') {
    const { values: { id, wait, cancel, device, active, cursor } } = parseArgs({ args, options: {
      device: { type: 'string' }, active: { type: 'boolean' }, cursor: { type: 'string' },
      id: { type: 'string' }, wait: { type: 'boolean' }, cancel: { type: 'boolean' }, json: { type: 'boolean' },
    } });
    if (id === undefined && !wait && !cancel) {
      const query = new URLSearchParams();
      if (device !== undefined) {
        if (!uuid.test(device)) throw Error(messages.deviceRequired);
        query.set('deviceId', device);
      }
      if (active) query.set('activeOnly', 'true');
      if (cursor) query.set('cursor', cursor);
      json(await api.json('/api/runs' + (query.size ? '?' + query : '')));
      return;
    }
    if (device !== undefined || active || cursor !== undefined || !id || !uuid.test(id) || (wait && cancel)) throw Error(cliCommandHelp(messages, command));
    json(cancel ? await api.cancelRun(id) : wait ? await api.waitRun(id, { followContinuations: true }) : await api.getRun(id));
    return;
  }
  if (command === 'anti-idle') {
    const { values: { device, mode } } = parseArgs({ args, options: {
      device: { type: 'string' }, mode: { type: 'string' }, json: { type: 'boolean' },
    } });
    if (device !== undefined && !uuid.test(device)) throw Error(messages.deviceRequired);
    if (mode !== undefined && (mode !== 'on' && mode !== 'off' && mode !== 'inherit' || mode === 'inherit' && !device))
      throw Error(cliCommandHelp(messages, command));
    const settings = mode === undefined ? await api.getAntiIdle() : await api.setAntiIdle(mode, device);
    if (device) settings.devices = settings.devices.filter(row => row.id === device);
    json(settings);
    return;
  }
  const task = command === 'task';
  if (task) command = 'chat';
  const act = command === 'act';
  const action = act ? args.shift() : command;
  if (act && (!action || !stepCommands.includes(action))) throw Error('INVALID_STEP');
  const observe = command === 'observe' ? observeArgs(args) : undefined;
  const single = action && stepCommands.includes(action)
    ? await readStepArguments(action, args, () => streamText(process.stdin), act)
    : undefined;
  const values = single || observe ? { device: single?.device ?? observe?.device } : commonArgs(args);
  const screenRecording = recordingOptions(values['record-seconds'], values);
  const policy = values['record-start'];
  if (policy !== undefined) {
    if (!screenRecording || (policy !== 'before_task' && policy !== 'on_target' &&
        policy !== 'after_success' && policy !== 'immediate')) throw Error('INVALID_VIDEO_OPTIONS');
    screenRecording.startPolicy = policy;
  }
  if (screenRecording && command !== 'chat' && command !== 'agent') throw Error('INVALID_VIDEO_OPTIONS');
  const timeout = values['timeout-ms'];
  if (timeout !== undefined && (command !== 'chat' || !/^[1-9]\d{0,8}$/.test(timeout))) throw Error(messages.chatInvalidOptions);
  const limit = values['max-continuations'];
  const calls = values['max-model-calls'];
  const mode = values.mode;
  const forbiddenEffects = values['forbid-effects']?.split(',').map(value => value.trim()) as Impact[] | undefined;
  if ((calls !== undefined || mode !== undefined || forbiddenEffects) && (command !== 'chat' ||
      (calls !== undefined && (!/^[1-9]\d{0,4}$/.test(calls) || Number(calls) > 10_000)) ||
      (mode !== undefined && mode !== 'observe' && mode !== 'read' && mode !== 'operate') ||
      (forbiddenEffects && (new Set(forbiddenEffects).size !== forbiddenEffects.length ||
        forbiddenEffects.some(effect => !impacts.includes(effect))))))
    throw Error('INVALID_CHAT_OPTIONS');
  if (limit !== undefined && (command !== 'chat' || !/^[012]$/.test(limit))) throw Error(messages.chatInvalidOptions);
  if ((values.detach || values.conversation !== undefined) && command !== 'chat') throw Error(messages.chatInvalidOptions);
  if (values.monitor && command !== 'devices') throw Error(cliHelp(messages));
  if (values.repeat !== undefined && command !== 'agent') throw Error(messages.repeatScope);
  if (values.import !== undefined && command !== 'guides') throw Error(messages.invalidGuide);
  let guideRef;
  if (values.guide !== undefined) {
    const [id, version, ...rest] = values.guide.split('@');
    if (command !== 'chat' || !uuid.test(id) || !/^[1-9]\d{0,9}$/.test(version) ||
        Number(version) > 2147483647 || rest.length) throw Error(messages.invalidGuide);
    guideRef = { id, version: Number(version) };
  }
  if (command === 'guides') {
    if (values.import === undefined) {
      json({ guides: await allPages(api, '/api/guides') });
    } else {
      const { readGuide } = await import('../guides/client.js');
      const handle = await open(values.import, 'r');
      let markdown;
      try { markdown = await readGuide(handle); } finally { await handle.close(); }
      const { id, name, version } = await api.json<{ id: string; name: string; version: number }>(
        '/api/guides', { method: 'POST', body: { markdown } });
      json({ id, name, version });
    }
    return;
  }
  if (command === 'devices') {
    json(await deviceList(api, values.monitor));
    return;
  }
  const deviceId = values.device;
  if (!deviceId || !uuid.test(deviceId)) throw Error(messages.deviceRequired);
  const output = 'output' in values ? values.output : undefined;
  if (output !== undefined && !output.trim()) throw Error(messages.outputPathRequired);
  if (values['base-url'] !== undefined || values['api-key-env'] !== undefined)
    throw Error(messages.credentialsOnHost);
  if (values['model-profile'] !== undefined && values.model !== undefined)
    throw Error(messages.conflictingModelOptions);
  const modelProfile = values['model-profile'] ?? values.model;
  if (modelProfile !== undefined && !modelProfile.trim()) throw Error(messages.modelProfileRequired);
  if (command !== 'chat' && command !== 'agent' && (values.vision || modelProfile !== undefined))
    throw Error(messages.chatOrAgentOptions);
  if (command !== 'chat' && values.message !== undefined) throw Error(messages.chatOnlyOption);
  if (command !== 'inspect' && values['include-layout']) throw Error(messages.inspectOnlyOption);
  const repeat = values.repeat === undefined ? undefined : Number(values.repeat);
  if (repeat !== undefined && (!Number.isInteger(repeat) || repeat < 1 || repeat > 100))
    throw Error(messages.repeatRange);

  let request: RunRequest;
  if (single) {
    const { observation, ...args } = single.options;
    if (Object.values(args).some((value) => typeof value === 'number' && !Number.isFinite(value)))
      throw Error('INVALID_STEP_ARGUMENT');
    const observationId = typeof observation === 'string' ? observation : undefined;
    if (observationId !== undefined && (!observationId || observationId.length > 200))
      throw Error('INVALID_DEVICE_OR_OBSERVATION');
    if ((['swipe', 'drag', 'editMenu'].includes(single.kind) || 'x' in args || 'y' in args) && !observationId)
      throw Error(messages.coordinateObservationRequired);
    request = { deviceId, kind: 'step', input: { step: { action: single.kind, ...args, ref: single.ref }, observationId } };
  } else if (observe) {
    request = { deviceId, kind: 'capture', input: { includeRefs: true, ...(observe.icons && { includeIcons: true }) } };
  } else if (command === 'prepare') {
    request = { deviceId, kind: 'step', input: { step: { action: 'ensureDeviceReady' } } };
  } else if (command === 'doctor') {
    request = { deviceId, kind: 'diagnose', input: {} };
  } else if (command === 'inspect') {
    if (!output) throw Error(messages.inspectOutputRequired);
    request = { deviceId, kind: 'capture', input: { includeLayout: !!values['include-layout'] } };
  } else if (command === 'chat') {
    const message = values.message?.trim();
    if (!message || message.length > 2000) throw Error(messages.chatMessageRequired);
    if (values.task !== undefined) throw Error(messages.chatInvalidOptions);
    if (output) {
      if (task && extname(output).toLowerCase() !== '.mp4') throw Error('INVALID_VIDEO_OPTIONS');
      if (!task && extname(output).toLowerCase() !== '.md') throw Error(messages.guideOutputRequired);
      const existing = await lstat(output).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (existing) throw Error(messages.recordingExists);
    }
    if (values.detach && output) throw Error(messages.chatInvalidOptions);
    const conversationId = values.conversation;
    let conversationETag: string | undefined;
    if (conversationId !== undefined) {
      if (!uuid.test(conversationId)) throw Error(messages.chatInvalidOptions);
      const response = await api.request('/api/conversations/' + conversationId);
      conversationETag = response.headers.get('etag') ?? undefined;
      const current = await response.json() as { deviceId: string };
      if (!conversationETag || current.deviceId !== deviceId) throw new ApiError('CONVERSATION_DEVICE_MISMATCH', 409);
    }
    request = { deviceId, kind: 'chat', timeoutMs: timeout ? Number(timeout) : undefined, input: { message, modelProfile, useImages: !!values.vision, guideRef,
      constraints: mode || forbiddenEffects ? { mode: mode as 'observe' | 'read' | 'operate' | undefined, forbiddenEffects } : undefined,
      maxModelCalls: calls ? Number(calls) : undefined, screenRecording,
      conversationId, conversationETag, maxContinuations: limit === undefined ? undefined : Number(limit) } };
    if (values.detach) {
      json(await api.submitRun(request));
      return;
    }
  } else if (command === 'agent') {
    const task = values.task;
    if (!task) throw Error(messages.agentTaskRequired);
    if (task === bluetoothTask && values.vision) throw Error(messages.bluetoothVisionUnsupported);
    const taskInput = /^[A-Za-z][A-Za-z0-9_.-]{0,80}$/.test(task) && !task.endsWith('.json')
      ? { taskId: task }
      : { task: JSON.parse(await readFile(task, 'utf8')) };
    request = { deviceId, kind: 'agent', input: { ...taskInput, modelProfile, useImages: !!values.vision, repeat, screenRecording } };
  } else {
    throw Error(cliHelp(messages));
  }

  const { run, cancelError, runIds, chain } = await runAndWait(api, request);
  const { kind, ...result }: Record<string, unknown> = run.result ?? {};
  const started = chain ? chain.startedAt : run.startedAt;
  const steps = chain ? chain.confirmedStepCount : result.confirmedStepCount;
  const report = {
    ...result,
    ...(chain && { segments: chain.segments, modelCalls: chain.modelCalls, modelUsage: chain.modelUsage,
      tokenUsage: chain.tokenUsage, confirmedStepCount: steps }),
    ...(command === 'agent' && Array.isArray(result.rounds) && agentMetrics(result.rounds)),
    runId: run.id,
    ...(runIds.length > 1 && { runIds }),
    deviceId,
    status: run.status,
    started,
    durationMs: started && run.finishedAt
      ? Date.parse(run.finishedAt) - Date.parse(started)
      : undefined,
    reason: run.reason,
    error: run.reason,
    cleanupError: run.cleanupError,
    cancelError,
  };
  let succeeded = run.status === 'succeeded';
  if (task) {
    if (run.result?.screenRecording && !recordingManagement(recordingCommand(String(values.message)))) {
      const final = await finishVideoTask(api, run.result.screenRecording, String(values.message), output);
      json(succeeded ? { ...report, ...final } : { ...report, recordingResult: final });
      process.exitCode = succeeded && final.status === 'succeeded' ? 0 : 1;
    } else if (succeeded && output) {
      json({ ...report, status: 'failed', reason: 'RECORDING_NOT_STARTED' });
      process.exitCode = 1;
    } else {
      json(report);
      process.exitCode = succeeded ? 0 : 1;
    }
    return;
  }
  if (!succeeded && !values.json && !args.includes('--json') && command !== 'doctor' && run.reason) {
    const hint = diagnosticHint(locale, run.reason);
    if (hint) console.error(hint);
  }
  if (command === 'doctor') {
    succeeded &&= run.result?.controllable === true;
    if (!succeeded && !values.json && Array.isArray(result.probes)) {
      for (const probe of result.probes) {
        if (probe?.ok !== false || typeof probe.error !== 'string') continue;
        const hint = diagnosticHint(locale, probe.error) ?? (typeof probe.next === 'string' ? probe.next : undefined);
        if (hint) console.error(`${probe.error} — ${hint}`);
      }
    }
  }
  if (command === 'chat') {
    let guideFile: string | undefined;
    let guideError: string | undefined;
    if (output) {
      const { conversationId, turn } = result;
      try {
        if (!conversationId || steps === 0) throw new ApiError('RECORDING_NOT_FOUND', 404);
        if (typeof conversationId !== 'string' || !uuid.test(conversationId) ||
            typeof turn !== 'number' || !Number.isSafeInteger(turn) || turn < 1)
          throw new ApiError('API_INVALID_RESPONSE', 200);
        // Stop at this turn even if a
        // different client has since continued it on the same account.
        const source = await api.json('/api/conversations/' + conversationId + '/recording?throughTurn=' + turn);
        const { requestGuideDraft } = await import('../guides/client.js');
        const goal = String(request.input.message).slice(0, 500).replace(/[\uD800-\uDBFF]$/, '');
        const { markdown } = await requestGuideDraft(api, goal, source, { modelProfile, language: locale });
        await writeFile(output, markdown, { flag: 'wx', mode: 0o600, flush: true });
        guideFile = output;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        guideError = code === 'RECORDING_NOT_FOUND' ? 'NO_RECORDING' : code || 'GUIDE_EXPORT_FAILED';
      }
    }
    let events: Awaited<ReturnType<typeof progressEvents>> = [];
    let eventsError: string | undefined;
    try {
      for (const id of runIds) events.push(...await progressEvents(api, id));
    } catch (error) {
      eventsError = error instanceof ApiError ? error.code : 'API_INVALID_RESPONSE';
    }
    json({ ...report, stepCount: steps, events, eventsError, guideFile, guideError });
    succeeded &&= !guideError;
  } else if (observe && succeeded && observe.format === 'compact') {
    console.log(JSON.stringify(compactObservation(report)));
  } else if (command === 'inspect' && succeeded) {
    const metadata = { ...report, controlsChangedDuringCapture: result.stable === false };
    try {
      const directory = await saveCapture(api, run, output!, metadata);
      json({ directory, ...metadata });
    } catch (error) {
      const artifactError = (error as NodeJS.ErrnoException).code || 'ARTIFACT_WRITE_FAILED';
      json({ ...metadata, artifactError });
      succeeded = false;
    }
  } else {
    json(report);
    if (output && command === 'agent') {
      if (!uuid.test(run.id)) throw new ApiError('API_INVALID_RESPONSE', 200);
      await mkdir(output, { recursive: true, mode: 0o700 });
      await writeFile(join(output, run.id + '.json'), JSON.stringify(report, null, 2) + '\n', {
        flag: 'wx', mode: 0o600,
      });
    }
  }
  process.exitCode = succeeded ? 0 : 1;
}

export async function runCli() {
  let locale = defaultCliLocale(process.env);
  let jsonOutput = false;
  let agentCommand = false;
  try {
    const options = readCliLanguage(process.argv.slice(2), locale);
    locale = options.locale;
    jsonOutput = options.args.includes('--json');
    agentCommand = ['observe', 'act', 'runs', 'anti-idle', 'recording', 'replay', 'video', 'task'].includes(options.args[0]);
    await main(options.args, locale);
  } catch (error) {
    if (error instanceof ApiError) {
      json({ status: 'failed', error: error.code, detail: error.detail, runId: 'runId' in error ? error.runId : undefined });
      const hint = jsonOutput ? undefined : cliApiErrorHint(error.code, locale);
      if (hint) console.error(`${error.code} — ${hint}`);
      process.exitCode = [400, 413, 415, 422].includes(error.status) ||
        ['API_INVALID_URL', 'API_TOKEN_REQUIRED', 'API_TOKEN_INVALID'].includes(error.code) ? 2 : 1;
    } else {
      if (agentCommand && jsonOutput) {
        const code = (error as NodeJS.ErrnoException)?.code ?? (error as Error)?.message;
        json({ status: 'failed', error: /^[A-Z][A-Z0-9_]+$/.test(code) ? code : 'INVALID_ARGUMENT' });
      } else console.error(cliErrorMessage(error, locale));
      process.exitCode = 2;
    }
  }
}
