# Command Line (CLI)

English · [简体中文](zh-CN/cli.md)

The CLI connects to the Open Mobile Use service to discover devices, send chat requests, perform single-step actions, replay JSON scripts, and run Agent tasks. Results are returned as JSON. Run `node dist/cli.js --help` for the full command list or `node dist/cli.js <command> --help` for a specific command.

## Interface Language

The CLI supports English and Simplified Chinese for help, argument errors, and diagnostic hints. Use `--lang en` or `--lang zh-CN` to select a language for the current command. Without a flag, the CLI checks `OMU_LANG` and the system locale, with English as the fallback.

```sh
node dist/cli.js --lang zh-CN --help
node dist/cli.js --lang en --help
```

Set `$env:OMU_LANG = 'zh-CN'` in PowerShell or `export OMU_LANG=zh-CN` in a macOS shell to choose a language for the current terminal. Programs can read the JSON output, error codes, and script fields in either language. When `doctor` can suggest a fix, it writes the hint in the selected language to standard error. Use `--json` for the JSON report alone.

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

## Single-Step Commands

Single-step commands control the foreground app directly and run without a model.

Run `prepare` to wake a supported Android or HarmonyOS phone and dismiss a verified swipe-only lock. A passcode or biometric prompt requires confirmation on the phone. Chat, agent and script runs prepare the device automatically. Refresh the observation after preparation before using coordinates.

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

## Scripts and Conditional Waits

Use `node dist/cli.js skills --json` to list installed [workflows](skills.md). This list starts empty. Use `--skill-file` to run exported JSON directly. Choose one of `--script`, `--skill-file` and `--skill` per run.

For parameterized workflows, pass a single JSON object with `--skill-args`. The [search template](skills.md) accepts `{"query":"cats"}`. Recordings may store the supplied text. Keep credentials out of the arguments.

Save the search template as `skill.json` and open the search page on a test device. This example submits a search.

```sh
node dist/cli.js run --device "$DEVICE" --skill-file ./skill.json --skill-args '{"query":"OpenMobileUse"}' --json
```

`run` executes JSON script steps in order without calling a model. Add `--repeat <count>` to run the script 1 to 100 times and `--output <directory>` to save a JSON report for each run. The following example uses [examples/scripts/settings-search.json](../examples/scripts/settings-search.json) to open search and return in system settings on all three platforms. The script targets a phone set to Simplified Chinese.

```sh
node dist/cli.js run --device "$DEVICE" --script examples/scripts/settings-search.json --output ./results --json
node dist/cli.js waitFor --device "$DEVICE" --label '蓝牙地址' --state visible --timeout-ms 10000
```

Handwritten scripts and legacy chat recordings use the same JSON format. The CLI can also replay existing V2 recordings. The top-level `steps` array contains an object for each action and its arguments. Use the top-level `platform` to restrict the script to a phone platform, or define platform-specific controls in `targets` and refer to them with each step's `target`. Use `platforms` to limit an individual step to specific phone platforms.

In recordings, `goHome` verifies the home screen on Android, HarmonyOS and iOS, `pauseVideoCenter` verifies that the same video is paused, and `verifiedSearch` verifies the actual query and the requested result.

Common actions include `launchApp`, `tap`, `swipe`, `input`, `back`, and `waitFor`. Arguments follow the single-step commands and use lower camel case in JSON, such as `fromX`, `durationMs`, and `timeoutMs`. Select controls by `id`, `label`, or `role`. On iOS, use `back` with the page's navigation or cancel button. On HarmonyOS and Android, `back` presses the system back button. If the software keyboard is open, the first press may dismiss it.

`waitFor` waits for a control to appear (`visible`) or disappear (`hidden`). If several controls briefly share a label, the command keeps waiting until there is a unique match or all matches disappear. On timeout, it returns `AMBIGUOUS_ELEMENT` if multiple matches remain, the corresponding read error if it cannot read the screen, or `WAIT_TIMEOUT` otherwise.

If a script cannot find a control by label or ID, it checks again on the original page and attempts the step up to three times. A step with an explicit `observation` requires that exact capture. If a step fails, the report includes its one-based index in `failedStep` and the error code. Exit code 0 means success, 1 means execution failed, and 2 means invalid arguments or script.

Use `run --skill-file` with a skill exported by the workbench or `chat`. Supply parameters with `--skill-args`. Use `run --script` for legacy files. Recorded steps include `inApp`. Some also check `reading` or `screen`. Choose a compatible device on the same phone platform and restore the starting screen before replaying. Steps that use on-screen text recognize it locally. [Recording and replay prerequisites](desktop.md#skill-studio)

## Free-Form Chat

`chat` uses the same conversation engine as the workbench to process a single natural-language request. Configure the model on the service host. The default inputs are native controls and locally recognized text. If the service allows screenshots, add `--vision` to let the model receive screenshots on demand. Use `--output` to export the confirmed steps as an API skill file that you can replay from the CLI or import into the workbench.

If a turn returns `DEVICE_LOCKED`, unlock the phone and rerun the command. Chat can look up installed apps by display name. If names are unavailable or ambiguous, include the package or bundle ID in the request. Single-step `launch --app` and scripts still use an identifier or `settings`.

```sh
node dist/cli.js chat --device "$DEVICE" --message '打开设置，确认蓝牙是否开启' --output ./skill.json
node dist/cli.js run --device "$DEVICE" --skill-file ./skill.json
```

## Agent Navigation

`agent` uses the task file to let a model operate the phone step by step. The host executes the actions allowed by the task and independently verifies each checkpoint against a new observation. Use `--repeat` and `--output` as with `run`.

Use `--model-profile` to select a model configuration authorized by the host. Omit it to use the host's default configuration. On startup, the service reads `OMU_MODEL_BASE_URL`, `OMU_MODEL`, and `OMU_MODEL_KEY_ENV`. Set the model key on the host. To allow the default model to view screenshots, set `OMU_ALLOW_MODEL_IMAGES=true` before starting the service. Use a JSON array in `OMU_MODEL_PROFILES` to configure multiple models.

For a model with a 1M context window, set `OMU_MODEL_CONTEXT_TOKENS=1000000` or add `"contextTokens": 1000000` to its profile or the desktop's `desktop-settings.json`. Restart the local service to apply the change. The service reserves 1,536 tokens for each reply and estimates input at three UTF-8 bytes per token. The provider enforces the actual limit. Without this setting, chat limits the estimated input to 128,000 bytes, including up to 64,000 bytes of earlier tool exchanges.

When the provider reports a truncated reply, the service discards its tool calls. The next decision can use up to 3,072 reply tokens if space permits. With an explicit context window and an image, the normal limit stays in effect.

The service budgets for the tool schemas and estimates image cost from the resized image dimensions. On dense screens, chat prioritizes controls matching the request, new labels, local text and recent notes. It omits lower-priority controls and their tool references together. If the screenshot cannot fit with the current request, chat switches to native controls and local text recognition.

Chat selects English or Chinese instructions from the user dialogue. Each decision includes rules for the tools and evidence available in that turn. The user goal, screen content and workflow summaries stay outside the system instructions. A completed workflow can supply `lastSkill` evidence until another device action. A foreground app name alone only identifies the app.

Run `npm run eval:prompts` from the repository root for a local comparison of system instructions and serialized request sizes. This uses simulated devices and responses without sending requests to a model. The output measures UTF-8 bytes. Token use and task accuracy require separate model evaluation.

The following example opens search from the Android Settings home page with the phone set to Simplified Chinese. Choose the task file for your device ([Android](../examples/tasks/agent-open-search-android.json), [HarmonyOS](../examples/tasks/agent-open-search-harmony.json), or [iPhone](../examples/tasks/agent-open-search-ios.json)). This task uses visual targeting and requires a model that supports images and function calls.

```sh
node dist/cli.js launch --device "$DEVICE" --app settings
node dist/cli.js agent --device "$DEVICE" --task examples/tasks/agent-open-search-android.json --vision --json
```

The report shows `succeeded` once all checkpoints pass. It shows `needs_review` when a person needs to intervene, such as when an unauthorized app, a detected sensitive input field, or a blocking dialog appears, or when the model asks someone to take over. It shows `failed` for model protocol, authentication, or device failures, or when the decision or time limit is exceeded.

### Task Files and Visual Targeting

The task JSON includes `schemaVersion: 1`, `id`, `goal`, permitted foreground `apps`, named `actions`, and ordered `checkpoints`. Optional limits include `limits.turns` (default 20, maximum 100) and `limits.ms` (default 120000, maximum 600000). Each action specifies its app and one general script step. A checkpoint specifies the required action in `afterAction`, the target app, the control, and the required state.

The model sees the current app, allowed action names, and checkpoints. For a control that needs an image to locate, such as a canvas containing an image, set `visual: true` on the action and use `id` or `label` to select the control uniquely. With `--vision`, the model can request a screenshot of that control's region (`request_view`) and pick a tap location inside it (`tap_visual`). The host converts that location to device coordinates before executing the tap. Screenshots stay in memory.

## Diagnostics and Recovery

`doctor` checks the connection, toolchain, session, and screen reading in order. It reports whether the device is controllable (`controllable`) and lists actions pending reconciliation (`pendingActions`). If a check fails, the report includes an error code and the CLI can offer a remediation hint. The workbench's connection diagnostics run the same checks.

Press Ctrl+C to ask the service to cancel and wait for the run to end. Each device allows one active operation. A second command receives `DEVICE_BUSY`. If the service issues an action and loses the acknowledgment, it returns `ACTION_OUTCOME_UNKNOWN`. Run `doctor` to see the pending action, capture a fresh screen, and reconcile the outcome through the API before making further changes. [Scheduling, cancellation, and recovery](api-design.md#scheduling-cancellation-and-recovery)
