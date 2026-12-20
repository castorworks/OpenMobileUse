import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { text as streamText } from 'node:stream/consumers';
import { parseArgs } from 'node:util';
import { ApiClient, ApiError, type RunRequest } from '../api/client.js';
import {
  cliApiErrorHint, cliCommandHelp, cliErrorMessage, cliHelp, cliMessages, defaultCliLocale, readCliLanguage, type CliLocale,
} from './i18n.js';
import { diagnosticHint } from '../devices/diagnostic-hints.js';
import { discoverLocalConnection } from '../service/local-connection.js';
import { readStepArguments } from './steps.js';
import type { SkillSummary } from '../automation/workflows/catalog.js';
import { isSkillArguments } from '../automation/workflows/parameters.js';
import { artifactBytes, saveCapture, uuid } from './artifacts.js';
import { progressEvents, runAndWait } from './runs.js';

const stepCommands = ['tap', 'swipe', 'input', 'launch', 'goHome', 'back', 'waitFor', 'switchApp', 'dismissKeyboard',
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
      script: { type: 'string' },
      skill: { type: 'string' },
      'skill-file': { type: 'string' },
      'skill-args': { type: 'string' },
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
  let cursor: string | undefined;
  do {
    const query: string = cursor === undefined ? firstQuery : '?cursor=' + encodeURIComponent(cursor);
    const page: { items: T[]; nextCursor?: string } = await api.json(path + query);
    items.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return items;
}

async function deviceList(api: ApiClient) {
  const devices = await allPages<Device>(api, '/api/devices', '?refresh=true');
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
  const single = stepCommands.includes(command)
    ? await readStepArguments(command, args, () => streamText(process.stdin))
    : undefined;
  const values = single ? { device: single.device } : commonArgs(args);
  const skillFile = values['skill-file'];
  if (skillFile !== undefined && (!skillFile.trim() || command !== 'run' || values.skill !== undefined ||
      values.script !== undefined)) throw Error(messages.invalidSkill);
  if (values.skill !== undefined && command !== 'run') throw Error(messages.invalidSkill);
  if (values['skill-args'] !== undefined && !values.skill && !skillFile) throw Error(messages.invalidSkillArgs);
  if (command === 'skills') {
    json({ skills: await allPages<SkillSummary>(api, '/api/skills') });
    return;
  }
  if (command === 'devices') {
    json(await deviceList(api));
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
  if (values.repeat !== undefined && command !== 'run' && command !== 'agent')
    throw Error(messages.repeatScope);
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
    if ((['swipe', 'drag', 'editMenu'].includes(command) || 'x' in args || 'y' in args) && !observationId)
      throw Error(messages.coordinateObservationRequired);
    request = { deviceId, kind: 'step', input: { step: { action: command, ...args }, observationId } };
  } else if (command === 'prepare') {
    request = { deviceId, kind: 'step', input: { step: { action: 'ensureDeviceReady' } } };
  } else if (command === 'doctor') {
    request = { deviceId, kind: 'diagnose', input: {} };
  } else if (command === 'inspect') {
    if (!output) throw Error(messages.inspectOutputRequired);
    request = { deviceId, kind: 'capture', input: { includeLayout: !!values['include-layout'] } };
  } else if (command === 'run') {
    if (values.skill !== undefined || skillFile) {
      const match = /^([a-z][a-z0-9_.-]{0,63})@([1-9]\d{0,9})$/.exec(values.skill ?? '');
      if (values.script !== undefined || (!skillFile && (!match || Number(match[2]) > 2147483647))) throw Error(messages.invalidSkill);
      let skillArgs: unknown;
      if (values['skill-args'] !== undefined) {
        try { skillArgs = JSON.parse(values['skill-args']); }
        catch { throw Error(messages.invalidSkillArgs); }
        if (!isSkillArguments(skillArgs)) throw Error(messages.invalidSkillArgs);
      }
      const source = skillFile ? { skill: JSON.parse(await readFile(skillFile, 'utf8')) } :
        { skillId: match![1], skillVersion: Number(match![2]) };
      request = { deviceId, kind: 'script', input: { ...source, skillArgs, repeat } };
    } else {
      if (!values.script) throw Error(messages.scriptRequired);
      const script = JSON.parse(await readFile(values.script, 'utf8'));
      request = { deviceId, kind: 'script', input: { script, repeat } };
    }
  } else if (command === 'chat') {
    const message = values.message?.trim();
    if (!message || message.length > 2000) throw Error(messages.chatMessageRequired);
    if (values.task !== undefined || values.script !== undefined)
      throw Error(messages.chatInvalidOptions);
    if (output) {
      const existing = await lstat(output).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (existing) throw Error(messages.recordingExists);
    }
    request = { deviceId, kind: 'chat', input: { message, modelProfile, useImages: !!values.vision } };
  } else if (command === 'agent') {
    const task = values.task;
    if (!task || values.script) throw Error(messages.agentTaskRequired);
    if (task === bluetoothTask && values.vision) throw Error(messages.bluetoothVisionUnsupported);
    const taskInput = /^[A-Za-z][A-Za-z0-9_.-]{0,80}$/.test(task) && !task.endsWith('.json')
      ? { taskId: task }
      : { task: JSON.parse(await readFile(task, 'utf8')) };
    request = { deviceId, kind: 'agent', input: { ...taskInput, modelProfile, useImages: !!values.vision, repeat } };
  } else {
    throw Error(cliHelp(messages));
  }

  const { run, cancelError } = await runAndWait(api, request);
  const { kind, ...result }: Record<string, unknown> = run.result ?? {};
  const report = {
    ...result,
    runId: run.id,
    deviceId,
    status: run.status,
    started: run.startedAt,
    durationMs: run.startedAt && run.finishedAt
      ? Date.parse(run.finishedAt) - Date.parse(run.startedAt)
      : undefined,
    reason: run.reason,
    error: run.reason,
    cleanupError: run.cleanupError,
    cancelError,
  };
  let succeeded = run.status === 'succeeded';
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
    const recording = run.artifacts.find((artifact) => artifact.kind === 'recording');
    let skillFile: string | undefined;
    let skillError: string | undefined;
    if (output && recording) {
      try {
        const { draftFromConversation } = await import('../automation/workflows/portable.js');
        const source = JSON.parse((await artifactBytes(api, recording)).toString('utf8'));
        const skill = await draftFromConversation(source, basename(output, extname(output)) || 'Mobile task');
        await writeFile(output, JSON.stringify(skill) + '\n', { flag: 'wx', mode: 0o600, flush: true });
        skillFile = output;
      } catch (error) {
        skillError = (error as NodeJS.ErrnoException).code || 'SKILL_EXPORT_FAILED';
      }
    }
    let events: Awaited<ReturnType<typeof progressEvents>> = [];
    let eventsError: string | undefined;
    try {
      events = await progressEvents(api, run.id);
    } catch (error) {
      eventsError = error instanceof ApiError ? error.code : 'API_INVALID_RESPONSE';
    }
    json({ ...report, stepCount: result.confirmedStepCount, events, eventsError, skillFile, skillError });
    succeeded &&= !skillError;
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
    if (output && (command === 'run' || command === 'agent')) {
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
  try {
    const options = readCliLanguage(process.argv.slice(2), locale);
    locale = options.locale;
    jsonOutput = options.args.includes('--json');
    await main(options.args, locale);
  } catch (error) {
    if (error instanceof ApiError) {
      json({ status: 'failed', error: error.code, detail: error.detail, runId: 'runId' in error ? error.runId : undefined });
      const hint = jsonOutput ? undefined : cliApiErrorHint(error.code, locale);
      if (hint) console.error(`${error.code} — ${hint}`);
      process.exitCode = [400, 413, 415, 422].includes(error.status) ||
        ['API_INVALID_URL', 'API_TOKEN_REQUIRED', 'API_TOKEN_INVALID'].includes(error.code) ? 2 : 1;
    } else {
      console.error(cliErrorMessage(error, locale));
      process.exitCode = 2;
    }
  }
}
