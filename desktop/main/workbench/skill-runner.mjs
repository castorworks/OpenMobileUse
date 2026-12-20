// This file travels with the skill. It needs only Node.js and the OpenMobileUse API.
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';

async function main() {
  const skill = JSON.parse(await readFile(new URL('../assets/skill.json', import.meta.url), 'utf8'));
  if (process.argv[2] === '--describe') {
    console.log(JSON.stringify({ id: skill.id, version: skill.version, platforms: skill.platforms, parameters: skill.parameters ?? {} }));
    return;
  }
  const { OMU_API_URL, OMU_API_TOKEN, OMU_DEVICE_ID, OMU_IDEMPOTENCY_KEY } = process.env;
  if (!OMU_API_URL || !OMU_API_TOKEN || !OMU_DEVICE_ID) throw Error('Set OMU_API_URL, OMU_API_TOKEN and OMU_DEVICE_ID');
  const api = new URL(OMU_API_URL);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(api.hostname);
  if ((api.protocol !== 'https:' && !(api.protocol === 'http:' && loopback)) ||
      api.username || api.password || api.search || api.hash)
    throw Error('OMU_API_URL must be HTTPS or loopback HTTP without credentials, query or fragment');
  api.pathname = api.pathname.replace(/\/+$/, '') + '/';
  if (/[^!-~]/.test(OMU_API_TOKEN)) throw Error('OMU_API_TOKEN is invalid');
  const key = OMU_IDEMPOTENCY_KEY || randomUUID();
  const input = { skill };
  if (process.argv[2]) input.skillArgs = JSON.parse(process.argv[2]);
  if (skill.parameters && !input.skillArgs) throw Error('Missing skill arguments. Run with --describe for input names.');
  async function request(path, body) {
    const headers = { Authorization: 'Bearer ' + OMU_API_TOKEN };
    if (body) {
      headers['Content-Type'] = 'application/json';
      headers['Idempotency-Key'] = key;
    }
    const response = await fetch(new URL(path, api), {
      method: body ? 'POST' : 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(30000),
      body: body && JSON.stringify(body),
    });
    const data = await response.json();
    if (!response.ok) throw Error(data.error?.code ?? 'HTTP ' + response.status);
    return data;
  }
  console.error('Idempotency-Key', key);
  let run = await request('api/runs', { deviceId: OMU_DEVICE_ID, kind: 'script', input });
  console.error('Run', run.id);
  while (['queued', 'starting', 'running', 'cancelling'].includes(run.status)) {
    await wait(750);
    run = await request('api/runs/' + encodeURIComponent(run.id));
  }
  console.log(JSON.stringify({ id: run.id, status: run.status, reason: run.reason, result: run.result }));
  if (run.status !== 'succeeded') process.exitCode = 1;
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
