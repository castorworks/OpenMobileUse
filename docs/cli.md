# Command Line (CLI)

English · [简体中文](zh-CN/cli.md)

The CLI connects to the Open Mobile Use service to discover devices, manage skills, send chat requests, perform single-step actions, and run Agent tasks. Results are returned as JSON. Run `node dist/cli.js --help` for the full command list or `node dist/cli.js <command> --help` for a specific command.

## Standalone tasks and screen policy

Select one command and replace the placeholders. Use cancellation only to stop a task.

```text
omu devices --monitor --json
omu anti-idle --json
omu anti-idle --device <uuid> --mode on --json
omu anti-idle --device <uuid> --mode inherit --json
omu chat --device <uuid> --message "<goal>" --max-continuations 2 --detach --json
omu runs --device <uuid> --active --json
omu runs --id <runId> --json
omu runs --id <runId> --wait --json
omu runs --id <runId> --cancel --json
omu chat --device <uuid> --conversation <conversationId> --message "<follow-up>" --json
```

Detached chat returns the accepted run ID. The service continues after the CLI or Desktop exits. Foreground chat waits for the final result. Use `--timeout-ms` for a per-run limit within the service maximum. `omu runs --json` lists recent runs and accepts `--cursor` for the next page. Set `--max-continuations` to 0 (default), 1 or 2. Each safe follow-up has its own time and model budget. Query the first ID for `result.continuedBy`, wait for the final run or cancel the current one. The CLI checks the device and fetches the current revision for `--conversation`.

Monitoring samples device status once. The service persists Android and HarmonyOS screen policies. A device override takes precedence until reset to `inherit`. Omit the device only to set a global default with all-device access. Keeping a display awake does not unlock the device.

## Interface Language

The CLI supports English and Simplified Chinese for help, argument errors, and diagnostic hints. Use `--lang en` or `--lang zh-CN` to select a language for the current command. Without a flag, the CLI checks `OMU_LANG` and the system locale, with English as the fallback.

```sh
node dist/cli.js --lang zh-CN --help
node dist/cli.js --lang en --help
```

Set `$env:OMU_LANG = 'zh-CN'` in PowerShell or `export OMU_LANG=zh-CN` in a macOS shell to choose a language for the current terminal. Programs can read the JSON output and error codes in either language. When `doctor` can suggest a fix, it writes the hint in the selected language to standard error. Use `--json` for the JSON report alone.

## Setup

Install the dependencies and build on the Windows or macOS host connected to the phone. Set up the device tools, phone authorization, and iPhone signing on the service host. [Installation and device setup](setup.md)

```sh
npm ci
npm run build
node dist/cli.js auth token create --subject my-cli
node dist/cli.js serve
```

After installing the npm package built by `npm run package:service`, you can use `omu` in place of `node dist/cli.js` in the examples. [Package and install the service](setup.md#package-the-service)

By default, the service starts local Appium on demand. You can also configure the host to use an existing Appium instance. [Appium mode](setup.md#appium-mode)

Set the issued access token in the terminal where you run the CLI. The CLI first looks for a local service in the same state directory, including one started by the workbench. It then tries `http://127.0.0.1:18765`. To connect from another host, set `OMU_API_URL` to the service host's HTTPS address. [Service access and deployment](api-design.md#access-and-deployment)

```zsh
read -rs 'OMU_API_TOKEN?Open Mobile Use token: ' && export OMU_API_TOKEN
```

In Windows PowerShell 7, use `$env:OMU_API_TOKEN = Read-Host 'Open Mobile Use token' -MaskInput`. For the device examples below, write `$DEVICE = '...'` in PowerShell. Administrators can restrict a token with `--permissions` and `--devices` when issuing it. Revoke a token with `auth token revoke <tokenId>`. Service discovery and token management share the state directory, which you can set with `OMU_API_STATE_DIR`.

Use `serve --host <address> --port <port> --tls-cert <certificate> --tls-key <private-key>` to serve over HTTPS. On Windows and macOS, you can run the same command in the background under a logged-in account with device permissions. The background service can keep running after you exit the CLI or close the workbench.

## Select a Device

List devices, then set `DEVICE` to the device `id` from the output. The service assigns this ID. The `platform` field identifies the phone's platform.

```sh
node dist/cli.js devices --json
DEVICE='a8038141-136d-4d60-ad1b-a9cf255e3cc7'
node dist/cli.js doctor --device "$DEVICE" --json
```

`doctor` checks whether the device can be controlled. [Diagnostics and recovery](#diagnostics-and-recovery)

## External agent loop

Install the [open-mobile-use folder](../skills/open-mobile-use/) in your agent's skill directory. For Codex, copy it to `~/.codex/skills/open-mobile-use/`. Configure the CLI environment as above. This external Skill calls the service directly through the CLI and is separate from chat guides imported with `omu guides`. No Desktop or model profile is required.

Use the UUID from `devices`. Replace each placeholder with a value from the most recent response. Check the target before tapping.

```sh
node dist/cli.js devices --json
node dist/cli.js observe --device <uuid> --json
node dist/cli.js act tap --device <uuid> --observation <observationId> --ref <ref> --json
node dist/cli.js observe --device <uuid> --json
```

The default `--format compact` returns JSON with `elements`. Use `--format json` for full `controls` and bounds. Neither downloads screenshots. Only act on stable, unblocked observations. A ref identifies a unique enabled control, and does not guarantee the app will respond. For an editable target use `act input` with the same flags and pipe the intended text via `--stdin`. Other single-step commands also work after `act` with a required `--observation`.

For HTTP clients, submit `kind: "capture"` with `input: {"includeRefs":true}` to `POST /api/runs`. Read the completed run's `result.observationId` and `result.controls[].ref`. Submit `kind: "step"` with `input: {"observationId":"<id>","step":{"action":"tap","ref":"<ref>"}}` for the same device. On `STALE_OBSERVATION` or `INVALID_CONTROL_REF`, observe and reassess. If dispatch is uncertain, check the outcome before any further action.

## Single-Step Commands

Single-step commands control the foreground app directly and run without a model.

Run `prepare` to wake a supported Android or HarmonyOS phone and dismiss a verified swipe-only lock. A passcode or biometric prompt requires confirmation on the phone. Chat and agent tasks prepare the device automatically. Refresh the observation after preparation before using coordinates.

```sh
node dist/cli.js prepare --device "$DEVICE" --json
node dist/cli.js goHome --device "$DEVICE" --json
node dist/cli.js switchApp --device "$DEVICE" --app com.android.settings --json
node dist/cli.js dismissKeyboard --device "$DEVICE" --json
```

Use the installed package or bundle ID with `switchApp`. The example uses Android. The service skips launching an app that is already in the foreground and verifies the result. If keyboard dismissal is unavailable or unconfirmed, check the phone before continuing.

### Launch an App

Use `launch --app` to open an installed app. The `settings` alias opens system settings on all three platforms. For other apps, supply the package name on Android or the bundle ID on HarmonyOS and iOS.

```sh
node dist/cli.js launch --device "$DEVICE" --app settings --json
# iPhone Calculator example
node dist/cli.js launch --device "$DEVICE" --app com.apple.calculator --json
```

For a HarmonyOS app that needs an explicit entry point, add `--ability` and `--module`. The CLI confirms the app reaches the foreground and returns `foregroundVerified: true` on success. It returns `APP_NOT_INSTALLED` for an app that needs to be installed, `APP_NOT_LAUNCHABLE` when it cannot find a launchable entry point, or `APP_NOT_FOREGROUND` if the app fails to reach the foreground.

### Inspect the Screen, Tap, Swipe, and Enter Text

Leave the target app on the page you want to control. Run `inspect` and open `screen.png` and `controls.json` in the returned `directory`. The controls file lists the ID, label, type, and position of visible controls. With diagnostic permissions, you can add `--include-layout` to download the raw layout. Capture files can include on-screen information such as the contents of text fields.

```sh
node dist/cli.js inspect --device "$DEVICE" --output "$HOME/omu-captures"
```

Use the labels displayed on the phone. The examples use Simplified Chinese labels. When finding a control by label, add `--role` to distinguish controls with the same label. Coordinates are normalized over the full screenshot in its current orientation, from `(0, 0)` at the top left to `(1, 1)` at the bottom right. For each coordinate gesture and `editMenu`, pass a fresh `observationId` returned by `inspect`. If the screen changes or the observation expires, the CLI returns `STALE_OBSERVATION`. Capture the screen again before continuing.

```sh
node dist/cli.js tap --device "$DEVICE" --id "$CONTROL_ID"
node dist/cli.js tap --device "$DEVICE" --label '蓝牙'
node dist/cli.js tap --device "$DEVICE" --x 0.50 --y 0.35 --observation "$OBSERVATION_ID"
node dist/cli.js swipe --device "$DEVICE" --from-x 0.5 --from-y 0.8 --to-x 0.5 --to-y 0.25 --duration-ms 400 --observation "$OBSERVATION_ID"
node dist/cli.js longPress --device "$DEVICE" --x 0.5 --y 0.4 --observation "$OBSERVATION_ID"
node dist/cli.js doubleTap --device "$DEVICE" --x 0.5 --y 0.4 --observation "$OBSERVATION_ID"
node dist/cli.js drag --device "$DEVICE" --from-x 0.3 --from-y 0.6 --to-x 0.7 --to-y 0.4 --observation "$OBSERVATION_ID"
node dist/cli.js placeCursor --device "$DEVICE" --x 0.45 --y 0.35 --observation "$OBSERVATION_ID"
node dist/cli.js editMenu --device "$DEVICE" --command-name copy --observation "$OBSERVATION_ID"
node dist/cli.js input --device "$DEVICE" --id "$FIELD_ID" --replace --text '手机 Open Mobile'
printf '%s' ' 中文 "OK" ' | node dist/cli.js input --device "$DEVICE" --stdin
```

`input` appends text by default. Omit the ID and label to type into the currently focused ordinary input field. Use `--replace` to replace the entire value or combine it with `--text ''` to clear the field. `--stdin` reads from standard input, which is useful for text with quotes or leading and trailing spaces.

## Skills for chat

Use `guides` to manage [SKILL.md guidance](skills.md). With the service configured, the following commands work in PowerShell and macOS shells. The first command **operates the selected phone**. If the turn produces a recording, a separate model call drafts a guide from the first 500 characters of your request and a filtered summary of those actions.

```sh
node dist/cli.js chat --device "$DEVICE" --message 'Open Settings and check whether Bluetooth is on' --output ./SKILL.md --json
```

Check `guideFile` or `guideError` in the result. The CLI leaves existing files intact. A failed export does not undo phone actions. Review the draft, remove private details, then import it to save a new skill to your account.

```sh
node dist/cli.js guides --import ./SKILL.md --json
node dist/cli.js guides --json
```

Use the returned `id` and current `version` in place of `<UUID>@<version>` below. The reference applies to this turn. An ordinary request without `--guide` can match a saved skill automatically.

```sh
node dist/cli.js chat --device "$DEVICE" --guide '<UUID>@<version>' --message 'Check Bluetooth status' --json
```

Reading or referencing a skill requires `guides:read`. Import requires `guides:write`. To request a draft, the CLI reads confirmed actions from the conversation through the completed turn and calls `/api/guides/learn`. In addition to normal chat permissions, the token needs `artifacts:read` for the recording and `guides:write` for learning. The learning request also checks `runs:submit`. A turn without recorded actions returns `NO_RECORDING` in `guideError`.

## Conditional waits and navigation

On iOS, use `back` with the page's navigation or cancel button. On HarmonyOS and Android, `back` presses the system back button. If the software keyboard is open, the first press may dismiss it.

`waitFor` waits for a control to appear (`visible`) or disappear (`hidden`). If several controls briefly share a label, the command keeps waiting until there is a unique match or all matches disappear. On timeout, it returns `AMBIGUOUS_ELEMENT` if multiple matches remain, the corresponding read error if it cannot read the screen, or `WAIT_TIMEOUT` otherwise.

## Free-Form Chat

`chat` uses the same conversation engine as the workbench to process a single natural-language request. Configure the model on the service host. The default inputs are native controls and locally recognized text. If the service allows screenshots, add `--vision` to let the model receive screenshots on demand. `--output` accepts only a new Markdown file ending in `.md`.

If a turn returns `DEVICE_LOCKED`, unlock the phone and rerun the command. Chat can look up installed apps by display name. If names are unavailable or ambiguous, include the package or bundle ID in the request. Single-step `launch --app` uses an identifier or `settings`.

```sh
node dist/cli.js chat --device "$DEVICE" --message 'Open Settings and check whether Bluetooth is on' --json
```

### Locating graphical buttons by description

With vision enabled, the chat model can call `locate`. The locator receives the current screenshot and a target description without conversation history, skill text or action tools. Each candidate reference expires after one observation. Locating alone never operates the phone. The service rechecks the window and matches the image again before tapping.

For example, when reading search results, the model can use a labeled control or ask the locator for an unlabeled search icon. If the requested results are already visible, it can answer directly. Specify how to read a two-column list if the order matters.

With a single saved model, a model configured by environment variables or a discovered Ollama model, the service uses the local UI-Venus installation when present. Otherwise the authorized chat model handles location requests. Setting `OMU_MODEL_PROFILES` disables automatic discovery. To use a separate vision model, set `locatorProfile` to another profile ID in that list. The example uses two local Chat Completions endpoints. Replace the URLs and model names, restart the service and use `chat --model-profile main --vision`. The workbench can select the same profile with chat screenshots enabled.

```json
[
  {"id":"main","baseURL":"http://127.0.0.1:8000/v1","model":"chat-model","allowsImages":true,"locatorProfile":"icons"},
  {"id":"icons","baseURL":"http://127.0.0.1:18347/v1","model":"UI-Venus-1.5-2B","allowsImages":true,"locatorFormat":"point-1000"}
]
```

Both profiles must allow screenshots. The chat model can still request screenshots independently. Turning vision off also disables the locator. The locator needs image input and plain JSON output. It needs no tool support.

- The example sets `locatorFormat: "point-1000"` on the locator. It receives one user message with the image first and the description second. It returns an integer pair such as `[870,90]` on a grid spanning the screenshot, with the origin at the top left. Both values must be greater than 0 and less than 1000. A missing target returns `[-1,-1]`.
- Without `locatorFormat`, the request also includes available icon centers. The model returns a candidate ID such as `{"ref":"i2"}`, a point between 0 and 1 such as `{"x":0.87,"y":0.09}`, or `null`. The host never guesses the units.

#### Install and test UI-Venus locally

Put these files in `.cache/openmobileuse/UI-Venus-1.5-2B-Q4_K_M` under the service user's home directory. To select a different directory, set `OMU_UI_VENUS_DIR` before starting the service. An empty value disables discovery. Use a trusted build because the server runs locally.

```text
UI-Venus-1.5-2B.Q4_K_M.gguf
UI-Venus-1.5-2B.mmproj-Q8_0.gguf
llama/llama-server.exe  (Windows)
llama/llama-server      (macOS)
```

Extract the multimodal [llama.cpp release](https://github.com/ggml-org/llama.cpp/releases) for your system with its dependencies into `llama`. Download both GGUF files from the [UI-Venus-1.5-2B community repository](https://huggingface.co/mradermacher/UI-Venus-1.5-2B-GGUF/tree/main). After restart, `/api/capabilities` lists `UI-Venus-1.5-2B` as the default image-enabled profile's `locatorProfile`. The first lookup starts the server on a random loopback port. It stops after five idle minutes or on service shutdown. A failed lookup is never rerouted to a different model.

With screenshots enabled, send `/locate the magnifying glass at the top` as a standalone chat message. This read-only command uses only the managed local locator. It returns a candidate point between 0 and 1 relative to the top left of the screen, without calling the planner or tapping. For a synthetic test, run `npm run build` and then `node scripts/locator-eval.mjs --local` from the source checkout.

#### Run a standalone locator

Use a multimodal build of [llama.cpp](https://github.com/ggml-org/llama.cpp/releases) to run [UI-Venus-1.5-2B](https://huggingface.co/inclusionAI/UI-Venus-1.5-2B). Download the two files named below from the [community GGUF repository](https://huggingface.co/mradermacher/UI-Venus-1.5-2B-GGUF/tree/main). With `llama-server` on PATH, run this command from the weights directory to listen on loopback only.

```sh
llama-server --offline --no-webui --host 127.0.0.1 --port 18347 --temp 0 --parallel 1 --timeout 60 --ctx-size 4096 --alias UI-Venus-1.5-2B -m UI-Venus-1.5-2B.Q4_K_M.gguf --mmproj UI-Venus-1.5-2B.mmproj-Q8_0.gguf
```

In another terminal, run these commands from the source checkout. The script uses synthetic screens, a scripted planner and the real locator. It checks the simulated tap against the expected area and checks that a missing target produces no tap. It never connects to a phone. The optional PNG shows dispatched taps in red and will never overwrite an existing file.

```sh
npm run build
node scripts/locator-eval.mjs http://127.0.0.1:18347/v1 UI-Venus-1.5-2B locator-eval.png
```

## Agent Navigation

`agent` uses the task file to let a model operate the phone step by step. The host executes the actions allowed by the task and independently verifies each checkpoint against a new observation. Use `--repeat` for 1–100 rounds and `--output <directory>` for a JSON report.

Use `--model-profile` to select a model configuration authorized by the host. Omit it to use the host's default configuration. On startup, the service reads `OMU_MODEL_BASE_URL`, `OMU_MODEL`, and `OMU_MODEL_KEY_ENV`. Set the model key on the host. To allow the default model to view screenshots, set `OMU_ALLOW_MODEL_IMAGES=true` before starting the service. Use a JSON array in `OMU_MODEL_PROFILES` to configure multiple models.

For a model with a 1M context window, set `OMU_MODEL_CONTEXT_TOKENS=1000000` or add `"contextTokens": 1000000` to its profile or the desktop's `desktop-settings.json`. Restart the local service to apply the change. The service reserves 1,536 tokens for each reply and estimates input at three UTF-8 bytes per token. The provider enforces the actual limit. Without this setting, chat limits the estimated input to 128,000 bytes, including up to 64,000 bytes of earlier tool exchanges.

When the provider reports a truncated reply, the service discards its tool calls. The next decision can use up to 3,072 reply tokens if space permits. With an explicit context window and an image, the normal limit stays in effect.

The service budgets for the tool schemas and estimates image cost from the resized image dimensions. On dense screens, chat prioritizes controls matching the request, new labels, local text and recent notes. It omits lower-priority controls and their tool references together. If the screenshot cannot fit with the current request, chat switches to native controls and local text recognition.

Chat selects English or Chinese instructions from the user dialogue. Each decision includes rules for the tools and evidence available in that turn. The user goal, screen content and skill guidance stay outside the system instructions. A foreground app name alone only identifies the app.

Run `npm run eval:prompts` from the repository root for a local comparison of system instructions and serialized request sizes. This uses simulated devices and responses without sending requests to a model. The output measures UTF-8 bytes. Token use and task accuracy require separate model evaluation.

The following example opens search from the Android Settings home page with the phone set to Simplified Chinese. Choose the task file for your device ([Android](../examples/tasks/agent-open-search-android.json), [HarmonyOS](../examples/tasks/agent-open-search-harmony.json), or [iPhone](../examples/tasks/agent-open-search-ios.json)). This task uses visual targeting and requires a model that supports images and function calls.

```sh
node dist/cli.js launch --device "$DEVICE" --app settings
node dist/cli.js agent --device "$DEVICE" --task examples/tasks/agent-open-search-android.json --vision --json
```

The report shows `succeeded` once all checkpoints pass. It shows `needs_review` when a person needs to intervene, such as when an unauthorized app, a detected sensitive input field, or a blocking dialog appears, or when the model asks someone to take over. It shows `failed` for model protocol, authentication, or device failures, or when the decision or time limit is exceeded.

### Task Files and Visual Targeting

The task JSON includes `schemaVersion: 1`, `id`, `goal`, permitted foreground `apps`, named `actions`, and ordered `checkpoints`. Optional limits include `limits.turns` (default 20, maximum 100) and `limits.ms` (default 120000, maximum 600000). Each action specifies its app and one permitted device operation. A checkpoint specifies the required action in `afterAction`, the target app, the control, and the required state.

For a control that needs visual targeting, such as a canvas, declare `visual: true` on the action and identify the control uniquely by `id` or `label`. With `--vision`, the planner can request an image of that control using `request_view`. A configured locator receives only this crop and a description derived from the action name. Its suggested point is valid for this observation only. The planner can check the crop and select a point inside it using `tap_visual`. The host converts that point to device coordinates.

## Diagnostics and Recovery

`doctor` checks the connection, toolchain, session, and screen reading in order. It reports whether the device is controllable (`controllable`) and lists actions pending reconciliation (`pendingActions`). If a check fails, the report includes an error code and the CLI can offer a remediation hint. The workbench's connection diagnostics run the same checks.

Press Ctrl+C to ask the service to cancel and wait for the run to end. Each device allows one active operation. A second command receives `DEVICE_BUSY`. If the service issues an action and loses the acknowledgment, it returns `ACTION_OUTCOME_UNKNOWN`. Run `doctor` to see the pending action, capture a fresh screen, and reconcile the outcome through the API before making further changes. [Scheduling, cancellation, and recovery](api-design.md#scheduling-cancellation-and-recovery)
