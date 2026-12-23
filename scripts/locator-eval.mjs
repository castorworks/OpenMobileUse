// node scripts/locator-eval.mjs http://127.0.0.1:18347/v1 UI-Venus-1.5-2B [report.png]
// Real locator, scripted planner and simulated phone. No device connection.
import { writeFile } from 'node:fs/promises';
import sharp from 'sharp';
import { runConversation } from '../dist/ai/conversation/conversation.js';
import { chatClient, modelConfig } from '../dist/ai/models/chat.js';
import { installedUiVenus } from '../dist/ai/models/ui-venus.js';
import { locatorScreens } from '../test/fixtures/locator-screens.mjs';

const [, , baseURL, model] = process.argv;
const managed = !baseURL || baseURL === '--local';
const report = process.argv[managed ? 3 : 4];
if (!managed && !model) throw Error('Supply a Chat Completions base URL and a point-1000 model name.');
const config = !managed && modelConfig({ baseURL, model, contextTokens: 4096 });
const local = managed && await installedUiVenus();
if (managed && !local) throw Error('Local UI-Venus installation missing.');
if (local) process.once('exit', local.stop);
const panels = [];
let passed = 0, count = 0;
for (const { name, png, targets } of await locatorScreens()) {
  const taps = [];
  for (const { description, bounds } of targets) {
    const signal = AbortSignal.timeout(120_000);
    const infer = local ? local.locator.createClient(signal)
      : chatClient({ ...config, maxRetries: 0, requestTimeoutMs: 55_000 }, fetch, undefined, signal, true);
    let reply, tap;
    const locator = async (...args) => {
      reply = await infer(...args);
      return reply;
    };
    locator.contextBytes = infer.contextBytes;
    const phone = {
      snapshot: async () => ({ app: 'test.' + name, window: 'main', width: 390, height: 844, rotation: 0,
        controls: [{ id: 'header', labels: [name], role: 'Text', enabled: true,
          bounds: { x: 56, y: 52, width: 100, height: 40 } }] }),
      screenshot: async () => png,
      perform: async step => {
        if (tap || step.kind !== 'tap' || !step.point) throw Error('Unexpected action');
        tap = [Math.round(step.point.x * 1000), Math.round(step.point.y * 1000)];
      },
    };
    const planner = async (messages, _tools, _deadline, recordCall) => {
      recordCall();
      const { observationId, screenText } = JSON.parse(messages.findLast(m =>
        m.role === 'user' && typeof m.content === 'string').content);
      const hit = screenText.find(item => item.source === 'located');
      const [action, args] = observationId === 't1' ? ['locate', { description }] :
        hit ? ['tap', { target: hit.ref }] : ['stop_task', { message: 'End of simulation' }];
      return { role: 'assistant', content: null, tool_calls: [{ type: 'function', id: observationId,
        function: { name: action, arguments: JSON.stringify({ observationId, ...args }) } }] };
    };
    const start = performance.now();
    const result = await runConversation(phone, 'android:simulated', 'android', [{ user: description }], planner,
      signal, async () => {}, () => {}, () => true, undefined, true, undefined, async () => [],
      { locator, locatorFormat: 'point-1000' });
    const ok = bounds ? tap && tap[0] >= bounds[0] && tap[0] <= bounds[2] && tap[1] >= bounds[1] && tap[1] <= bounds[3]
      : !tap && /^\[\s*-1,\s*-1\s*\]$/.test(reply?.content?.trim());
    count++;
    if (ok) passed++;
    if (tap) taps.push(tap);
    console.log(ok ? 'PASS' : 'FAIL', name, description, reply?.content?.slice(0, 48) ?? result.reason,
      '→', tap ?? 'no tap', Math.round(performance.now() - start) + ' ms');
  }
  if (report) {
    // Draw only dispatched taps. The expected target boxes never go to the model.
    const marks = taps.map(([x, y]) => `<g transform="translate(${x * .39} ${y * .844})">
      <circle r="18" fill="none" stroke="white" stroke-width="5"/>
      <circle r="18" fill="none" stroke="#ef374d" stroke-width="3"/>
      <circle r="3.5" fill="#ef374d" stroke="white" stroke-width="1.5"/></g>`).join('');
    const overlay = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="390" height="844">${marks}</svg>`);
    const input = await sharp(png).resize(390, 844).composite([{ input: overlay }]).png().toBuffer();
    panels.push({ input, top: 12, left: 12 + panels.length * 402 });
  }
}
if (local) local.stop();
if (report) {
  const png = await sharp({ create: { width: 12 + panels.length * 402, height: 868, channels: 3,
    background: '#cbd1dc' } }).composite(panels).png().toBuffer();
  await writeFile(report, png, { flag: 'wx' });
}
console.log(passed + '/' + count);
if (passed !== count) process.exitCode = 1;
