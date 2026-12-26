# Evaluate phone tasks

English · [简体中文](zh-CN/task-eval.md)

From a repository checkout, validate the [sample](../examples/benchmarks/settings.json) offline. The default command only reads the manifest and prints its hash and task IDs. It contacts no service, device or model.

```sh
npm run eval:tasks
node scripts/task-eval.mjs --manifest examples/benchmarks/settings.json --dry-run
```

## Live run

Build with `npm run build` and configure the [CLI and service](cli.md) with a model and `OMU_API_TOKEN`. The token needs access to the device plus `devices:read`, `runs:submit`, `runs:read`, `runs:cancel` and `conversations:write`. Grant `guides:read` to include skill matching. Use `node dist/cli.js devices --json` to refresh discovery. Put an unlocked test phone on its home screen. Keep other clients and people off the device during the run.

Replace `DEVICE_UUID` with the chosen device ID. The following command **operates that phone**. The sample asks for the foreground ID, opens Settings and returns home without requesting changes to settings. The model can still take unintended actions. Use a test account, review all messages before running a custom suite and supervise the run.

```sh
node scripts/task-eval.mjs --live --device DEVICE_UUID --repeat 3 --output report.json
```

Use `--model-profile NAME` to select a service profile and `--vision` to allow model screenshots when the service permits them. Keep both constant between comparisons. `--repeat` runs the suite in order 1–100 times. Each task gets its own new chat. Before and after each chat, a separate capture checks the phone. A failed check, incomplete chat, unavailable observation or API error stops the suite. No automatic reset, action retry or pending-action acknowledgement is performed by the evaluator.

The service stores conversations and capture artifacts under its usual retention rules. Chat recording is disabled. Reports omit messages, answers, screen content, device IDs and credentials. They include run IDs for investigation. The optional report file must be new.

## Custom tasks

Pass `--manifest FILE` with a UTF-8 JSON file. Each task has a unique lowercase ID, a natural-language message and two independent checks. This example assumes an English Settings screen with these exact labels. Adjust them using an inspection of your test device.

```json
{
  "schemaVersion": 1,
  "tasks": [
    {
      "id": "display",
      "message": "Open the Display page and leave all settings unchanged.",
      "before": { "app": "$settings", "controls": [{ "label": "Display" }] },
      "expect": { "app": "$settings", "controls": [{ "label": "Brightness level" }] }
    }
  ]
}
```

- `app` accepts a literal app ID, `$settings` for the platform's Settings app, or `$initial` for the first foreground ID in the whole suite. The sample assumes this is the launcher.
- Set `readOnly: true` for tasks that only inspect the current screen. The evaluator sends `constraints.mode` set to `observe`. Omitting the field or setting it to false leaves the service defaults in effect.
- Each control must match exactly one non-secret node by `id` or `label`, optionally both and/or `role`. Optional `checked`, `enabled` and `value` must match that same node. All controls are required.
- A navigation task whose destination already matches is blocked before chat. Split a round trip into separate tasks to prove the intermediate destination. For a reading task add `answer` with an exact expected string or `$app` for the observed final foreground ID. Surrounding whitespace is ignored. This allows an unchanged screen.

## Results

Only a service success with independently matching evidence passes. A success with contrary evidence counts as a false positive. Missing or unstable captures and uncertain dispatches stay unverified. A run needing review cannot pass even if the target is visible. These checks verify declared states and answers. They cannot prove that every other setting remained unchanged.

| Field | Meaning |
| --- | --- |
| `planned`, `attempted`, `scored` | Requested tasks, chat submissions attempted, and attempts with a usable final check. Check coverage before comparing runs that stopped early. |
| `successRate` | Passes divided by attempts, including unverified attempts. |
| `falsePositiveShare` | Contradicted successes divided by independently scored success claims. Empty denominators give `null`. |
| `p50Ms`, `p95Ms` | Nearest-rank chat time from submission to completion as seen by this client. Independent captures are excluded. |
| `modelCalls`, `missingModelCalls` | Total calls across the initial runs and automatic continuations. If any segment lacks a count, the attempt is reported as missing and excluded from the total. |
| `tokenUsage.reportedCalls` | Calls with valid input and output token counts. Compare with `modelCalls` to check coverage. |
| `tokenUsage.promptTokens`, `tokenUsage.completionTokens` | Total input and output tokens for those calls, including any refusals and truncated responses that reported usage. |
| `tokenUsage.cachedTokens`, `tokenUsage.cacheMissTokens` | Input tokens served from cache and input tokens that missed cache. Each field appears only if every reporting call supplied that counter. |

Each task row and the suite summary include `tokenUsage` when at least one call reports valid counts. Failed attempts and automatic continuations contribute their reported usage. A missing field means the value is unknown. For example, when `modelCalls` is 6 and `reportedCalls` is 4, the token totals cover four calls. The CLI uses the same fields for chat segments and agent rounds, with totals at the top level.

Exit codes are 0 for successful validation or all tasks passing, 1 for a failed or incomplete suite and 2 for setup errors. Run `node --test test/integration/task-eval.test.mjs` after building to exercise the local HTTP fixture and negative cases without a phone.
