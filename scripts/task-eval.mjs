// Offline by default. Only --live can create a service client or submit runs.
import { createHash } from 'node:crypto';
import { open, readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const settings = {
  android: 'com.android.settings', ios: 'com.apple.Preferences', harmony: 'com.huawei.hmos.settings',
};
const example = new URL('../examples/benchmarks/settings.json', import.meta.url);
const usage = 'node scripts/task-eval.mjs [--manifest FILE] [--dry-run | --live --device UUID] ' +
  '[--model-profile NAME] [--vision] [--repeat 1..100] [--output NEW_FILE]';
const text = value => typeof value === 'string' && value.trim().length > 0;
const fields = (object, keys) => object && typeof object === 'object' && !Array.isArray(object) &&
  Object.keys(object).every(key => keys.includes(key));

function validState(state) {
  if (!fields(state, ['app', 'controls']) || !text(state.app) ||
      !/^(\$initial|\$settings|[a-zA-Z0-9_-]+(\.[a-zA-Z0-9_-]+)*)$/.test(state.app)) return false;
  if (state.controls === undefined) return true;
  return Array.isArray(state.controls) && state.controls.length > 0 && state.controls.every(control =>
    fields(control, ['id', 'label', 'role', 'checked', 'value', 'enabled']) &&
    (text(control.id) || text(control.label)) &&
    ['id', 'role', 'label'].every(key => control[key] === undefined || text(control[key])) &&
    ['checked', 'enabled'].every(key => control[key] === undefined || typeof control[key] === 'boolean') &&
    (control.value === undefined || typeof control.value === 'string'));
}

export function validateManifest(manifest) {
  if (!fields(manifest, ['schemaVersion', 'tasks']) || manifest.schemaVersion !== 1 ||
      !Array.isArray(manifest.tasks) || !manifest.tasks.length) throw Error('INVALID_MANIFEST');
  const seen = new Set();
  for (const [index, task] of manifest.tasks.entries()) {
    if (!fields(task, ['id', 'message', 'before', 'expect', 'answer', 'readOnly']) ||
        (task.readOnly !== undefined && typeof task.readOnly !== 'boolean') ||
        !text(task.id) || !/^[a-z0-9][a-z0-9_.-]{0,63}$/.test(task.id) || seen.has(task.id) ||
        !text(task.message) || task.message.length > 2000 || !validState(task.before) ||
        !validState(task.expect) || (task.answer !== undefined && !text(task.answer)))
      throw Error('INVALID_TASK_' + (index + 1));
    seen.add(task.id);
  }
  return manifest;
}

// Establish identity first. A checked state must not disambiguate two matching switches.
function mismatch(state, frame, apps) {
  const expected = state.app.startsWith('$') ? apps[state.app] : state.app;
  if (frame.app !== expected) return 'APP_MISMATCH';
  for (const [index, selector] of (state.controls ?? []).entries()) {
    const hits = frame.controls.filter(control => !control.secret &&
      (!selector.id || selector.id === control.id) && (!selector.role || selector.role === control.role) &&
      (!selector.label || control.labels.includes(selector.label)));
    if (hits.length !== 1) return (hits.length ? 'AMBIGUOUS_CONTROL_' : 'MISSING_CONTROL_') + (index + 1);
    for (const key of ['checked', 'value', 'enabled']) {
      if (selector[key] !== undefined && hits[0][key] !== selector[key])
        return key.toUpperCase() + '_MISMATCH_' + (index + 1);
    }
  }
}

const errorCode = value => typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,99}$/.test(value) ? value : undefined;

function summarize(rows, planned) {
  const attempts = rows.filter(row => row.durationMs !== undefined);
  const scored = attempts.filter(row => row.verified !== undefined);
  const claims = scored.filter(row => row.status === 'succeeded');
  const passed = rows.filter(row => row.outcome === 'pass').length;
  const falsePositives = rows.filter(row => row.outcome === 'false_positive').length;
  const durations = attempts.map(row => row.durationMs).sort((a, b) => a - b);
  const percentile = p => durations[Math.ceil(p * durations.length) - 1] ?? null;
  const calls = attempts.map(row => row.modelCalls).filter(Number.isInteger);
  return {
    planned, attempted: attempts.length, scored: scored.length, passed, falsePositives,
    unverified: attempts.length - scored.length, claimedAndScored: claims.length,
    successRate: attempts.length ? passed / attempts.length : null,
    falsePositiveShare: claims.length ? falsePositives / claims.length : null,
    p50Ms: percentile(0.5), p95Ms: percentile(0.95),
    modelCalls: calls.reduce((sum, n) => sum + n, 0), missingModelCalls: attempts.length - calls.length,
  };
}

export async function evaluateTasks(manifest, options, dispatch) {
  // Keep offline manifest validation usable before the first build.
  const { mergeTokenUsage, readTokenUsage } = await import('../dist/shared/usage.js');
  const { platform, deviceId, repeat = 1, modelProfile, vision = false, interrupted = () => false } = options;
  const { tasks } = validateManifest(manifest);
  const rows = [];
  const apps = { $settings: settings[platform] };
  const submit = async (kind, input) => {
    if (interrupted()) throw Error('INTERRUPTED');
    const run = await dispatch({ deviceId, kind, onBusy: 'reject', input });
    if (run.kind !== kind || run.deviceId !== deviceId) throw Error('API_INVALID_RESPONSE');
    return run;
  };
  async function capture(row, phase) {
    const run = await submit('capture', {});
    row[phase + 'RunId'] = run.id;
    const frame = run.result;
    if (run.status !== 'succeeded' || frame?.kind !== 'capture') throw Error(errorCode(run.reason) || 'CAPTURE_FAILED');
    if (frame.blockedReason) throw Error(errorCode(frame.blockedReason) || 'BLOCKED_SCREEN');
    if (!frame.stable || !frame.app || !Array.isArray(frame.controls)) throw Error('UNSTABLE_CAPTURE');
    return frame;
  }
  // One fresh chat per task. A route out and back needs separate verified legs.
  suite: for (let round = 1; round <= repeat; round++) {
    for (const task of tasks) {
      const row = { id: task.id, round, phase: 'before' };
      rows.push(row);
      try {
        const before = await capture(row, 'before');
        apps.$initial ??= before.app;
        const issue = mismatch(task.before, before, apps);
        if (issue || (!task.answer && !mismatch(task.expect, before, apps))) {
          row.outcome = 'blocked';
          row.reason = issue || 'ALREADY_SATISFIED';
          break suite;
        }
        row.phase = 'chat';
        const started = performance.now();
        let chat;
        try {
          chat = await submit('chat', { message: task.message, modelProfile, useImages: vision, record: false,
            ...(task.readOnly && { constraints: { mode: 'observe' } }) });
        } finally {
          row.durationMs = Math.round(performance.now() - started);
        }
        row.runId = chat.id;
        row.status = chat.status;
        row.runReason = errorCode(chat.reason);
        row.modelCalls = (chat.chain ? chat.chain.modelCalls : chat.result?.modelCalls) ?? null;
        const tokens = readTokenUsage(chat.chain ? chat.chain.tokenUsage : chat.result?.tokenUsage);
        if (tokens) row.tokenUsage = tokens;
        if (chat.chain) row.runIds = chat.chain.segments.map(part => part.runId);
        if (chat.status === 'cancelled' || chat.reason === 'ACTION_OUTCOME_UNKNOWN' || chat.cleanupError)
          throw Error(row.runReason || (chat.cleanupError ? 'CLEANUP_FAILED' : 'CANCELLED'));
        row.phase = 'after';
        const after = await capture(row, 'after');
        const answer = task.answer === '$app' ? after.app : task.answer;
        row.reason = mismatch(task.expect, after, apps) ||
          (answer && chat.result?.answer?.trim() !== answer.trim() ? 'ANSWER_MISMATCH' : undefined);
        row.verified = !row.reason;
        row.outcome = chat.status !== 'succeeded' ? 'failed' : row.verified ? 'pass' : 'false_positive';
        if (row.outcome !== 'pass') break suite;
      } catch (error) {
        row.outcome = 'error';
        row.reason = errorCode(error.code) || errorCode(error.message) || 'EVALUATION_ERROR';
        if (error.runId) row.errorRunId = error.runId;
        break suite;
      }
    }
  }
  const summary = summarize(rows, tasks.length * repeat);
  const tokens = mergeTokenUsage(rows.map(row => row.tokenUsage));
  if (tokens) summary.tokenUsage = tokens;
  return { platform, modelProfile, vision, rows, summary };
}

async function live(manifest, options) {
  const { ApiClient } = await import('../dist/api/client.js');
  const { discoverLocalConnection } = await import('../dist/service/local-connection.js');
  const { runAndWait } = await import('../dist/cli/runs.js');
  const { uuid } = await import('../dist/cli/artifacts.js');
  const deviceId = options.device;
  if (!uuid.test(deviceId)) throw Error('DEVICE_UUID_REQUIRED');
  const token = process.env.OMU_API_TOKEN;
  if (!token) throw Error('API_TOKEN_REQUIRED');
  const baseURL = process.env.OMU_API_URL ?? (await discoverLocalConnection())?.url;
  const api = new ApiClient({ token, baseURL });
  const device = await api.json('/api/devices/' + deviceId);
  if (device.id !== deviceId || !Object.hasOwn(settings, device.platform)) throw Error('INVALID_DEVICE');
  if (device.state !== 'available' || device.busy || device.needsReview) throw Error('DEVICE_NOT_READY');
  let stopped = false;
  const stop = () => { stopped = true; };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    return await evaluateTasks(manifest, {
      ...options, platform: device.platform, deviceId, interrupted: () => stopped,
    }, async request => {
      const { run, chain, cancelError } = await runAndWait(api, request);
      if (cancelError) throw Object.assign(Error(cancelError), { runId: run.id });
      return { ...run, chain };
    });
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    manifest: { type: 'string' }, device: { type: 'string' }, live: { type: 'boolean' },
    'dry-run': { type: 'boolean' }, 'model-profile': { type: 'string' }, vision: { type: 'boolean' },
    repeat: { type: 'string' }, output: { type: 'string' }, help: { type: 'boolean' },
  } });
  if (values.help) return console.log(usage);
  const repeat = Number(values.repeat ?? 1);
  if (!Number.isInteger(repeat) || repeat < 1 || repeat > 100 ||
      (values.live && values['dry-run']) || (values.live && !values.device) ||
      (values['model-profile'] !== undefined && !text(values['model-profile']))) throw Error('INVALID_OPTIONS');
  const bytes = await readFile(values.manifest ?? example);
  const manifest = validateManifest(JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')));
  const report = {
    dryRun: !values.live, manifestSha256: createHash('sha256').update(bytes).digest('hex'),
    repeat, tasks: manifest.tasks.map(task => task.id),
  };
  // Reserve the report before any device work. Never rerun a suite just to discover a path conflict.
  const output = values.output !== undefined ? await open(values.output, 'wx', 0o600) : undefined;
  try {
    if (values.live) {
      Object.assign(report, await live(manifest, { ...values, repeat, modelProfile: values['model-profile'] }));
      if (report.summary.passed !== report.summary.planned) process.exitCode = 1;
    }
    const json = JSON.stringify(report, null, 2);
    await output?.writeFile(json + '\n');
    console.log(json);
  } finally {
    await output?.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(errorCode(error.code) || errorCode(error.message) || 'INVALID_MANIFEST_OR_CONFIGURATION');
    console.error(usage);
    process.exitCode = 2;
  });
}
