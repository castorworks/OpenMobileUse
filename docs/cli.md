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

Detached chat returns the accepted run ID. The service continues after the CLI or Desktop exits. Foreground chat waits for the final result. Use `--timeout-ms` for a per-run limit within the service maximum. `omu runs --json` lists recent runs and accepts `--cursor` for the next page. Set `--max-continuations` to 0, 1 or 2 (default). `--max-model-calls` limits all attempts across automatic continuations, including classification, planning, location, review and retries. Use 1–10000 to override the server default (`OMU_API_LIMITS.defaultMaxModelCalls`, normally 256). Query the first ID for `result.continuedBy`, wait for the final run or cancel the current one. The CLI checks the device and fetches the current revision for `--conversation`.

Use `chat --mode observe` for the current screen and `--mode read` for navigation without editing or recognized writes. For text entry, use `--mode operate` and exclude external effects as needed with `--forbid-effects send,publish,submit,delete,order,pay,transfer`. These options only narrow permissions. Check the phone after `ACTION_NOT_VERIFIED` before considering another action.

For a foreground `chat`, check `status`, `reason` and `answer`. If `completion.criteria` is present, inspect each goal’s `verified` flag and [evidence level](api-design.md#run-requests-and-results). The run detail API places the same list under `result.completion.criteria`.

Monitoring samples device status once. The service persists Android and HarmonyOS screen policies. A device override takes precedence until reset to `inherit`. Omit the device only to set a global default with all-device access. Keeping a display awake does not unlock the device.

## Screen recording (MP4)

For one video, omit the duration. Use `--record-mode video --allow-silent` or `{"mode":"video","detectLoop":true,"audio":true,"allowSilent":true}`. A 1800-second safety limit applies. Request audio only with permission. A silent fallback reports `audio=false` and `audioFallback`. For a hidden Channels timeline, pause mid-video to expose the thumb before “录制当前视频”. After starting capture, the service checks two views, rewinds and compares moving frames to find the returning intro. On verification failure, check `parts` and fetch the available source with `?part=1`. Report it as unverified. Navigation can fail before the recording starts.

Use `--record-seconds 60 --record-start before_task --no-audio` to preserve a timed MP4 even on task failure. Check the recording and task statuses separately. Use `on_target` for chat navigation to a video or live player, `after_success` for background capture after success, or `immediate` for a direct recording command.

Record only authorized content. Keep the intended player in front, the display awake and its orientation fixed. Notifications and overlays are visible in the recording. Check a short sample for protected video or silent audio.

### Record and save the first WeChat Channels video

For a looping Channels post with a verified progress bar, automatic cropping waits for two resets of the same video and keeps the complete cycle between them. Allow up to two playback cycles plus encoding time. The service identifies the moving picture inside a letterboxed display. Controls overlaid on portrait videos may remain visible.

When the workbench restarts a service without the terminal environment, set the executable in `~/.openmobileuse/ffmpeg.json` on the service host, for example `{"executable":"/opt/homebrew/bin/ffmpeg"}`. Use the same filename under `OMU_STATE_DIR` for a custom state directory. The service checks `OMU_FFMPEG_PATH` first, then this file, then `PATH`.

On a signed-in Android phone with WeChat in Simplified Chinese, this single request opens Channels, records the first recommendation without sound, crops it and saves an MP4. Replace the device UUID and choose a new output path.

```text
omu task --device <uuid> --message "打开微信视频号，静音录制第一条视频，自动裁剪并保存" --output <new.mp4> --json
```

`task` submits a `chat` run, waits for recording and processing, then downloads the file to the CLI host. The token also needs `conversations:write`. Omit `--output` to use `~/Videos/OpenMobileUse/` on Windows or `~/Movies/OpenMobileUse/` on macOS. The local Android route verifies the WeChat screen, the Channels entry in Discover and the Recommended tab. It stops if it cannot verify the route or playback. Check `files[].output` for the saved path and `screenRecording.parts[].crop` for output dimensions and the retained time range.

Windows x64 and macOS x64/arm64 builds include FFmpeg and FFprobe. Explicit configuration takes precedence over the bundle, then PATH. For a desktop-managed service, [reload the build](desktop.md#reload-the-local-service-from-source) from the repository root with `npm --prefix desktop start -- --reload-build` when idle. The workbench reconnects automatically. When specifying options explicitly, use `--auto-crop` only with `--record-mode video`.

### Record a specific search result

For example, ask “Open Channels, search DeepSeek and record the first video”. This requires a configured model. The service checks the current request and recording permissions. During intent classification, the model extracts the recording mode and quotes the target. The host validates the selection, count, audio and duration, then gives the planner the navigation goal. The recorder starts once the planner reaches the selected player. Use `omu task` to wait for and download the finished video.

This form captures one video from the beginning, for up to 30 minutes. Use “silently record the first video” for video only. An unclear scope, incomplete navigation or evidence of the foreground app alone cannot start a recording. Automatic continuation preserves the validated options. Manually replying “continue” or “unlocked” does not renew permission to record. Check existing recordings before restating the target and scope.

### Start a background recording

Choose one example. The first two use the current display without a model. The third asks the agent to open and verify a WeChat Channels live room before recording until the broadcast ends or two hours elapse. The fourth starts after a saved task succeeds.

```text
omu video start --device <uuid> --duration-seconds 60 --no-audio --json
omu video start --device <uuid> --record-mode video --video-count 3 --duration-seconds 1800 --json
omu chat --device <uuid> --message "Open <host>'s WeChat Channels live room and verify the host and live status" --record-mode live --record-seconds 7200 --segment-seconds 600 --reconnect-attempts 3 --json
omu agent --device <uuid> --task playback.json --record-mode video --record-seconds 600 --from-current --no-audio --json
```

Set the total limit to 1–14,400 seconds with `--duration-seconds` for `video start` or `--record-seconds` for `chat` and `agent`. The same limit covers every video, transition and reconnect.

- `--record-mode timed` is the default. It runs until the timer or a manual stop. Add `--segment-seconds` (10–3600) to split at key frames.
- `--record-mode video` records 1–20 consecutive works with `--video-count` (default 1), one file per item. The service tries to verify the beginning of each video. Add `--from-current` to skip replay or seeking. Automatic advance requires identifiable, distinct works. Add `--same-author` to require the same visible author label on every item. Verify feed order separately.
- `--record-mode live` checks for repeated end markers. It splits at key frames every 600 seconds by default and retries a lost connection up to 3 times. Override with `--segment-seconds` (10–3600) and `--reconnect-attempts` (0–5). A reconnect requires the same app and identifiable stream. Gaps are possible.

Read `id` from `video start`, `screenRecording.id` from the `chat` or `agent` report or `result.screenRecording.id` from run details. These commands confirm recording startup. If submission is uncertain, check `list` before retrying.

```text
omu video list --device <uuid> --json
omu video status --id <recordingId> --json
omu video stop --id <recordingId> --json
omu video download --id <recordingId> --output clip.mp4 --json
omu video download --id <recordingId> --part 1 --output clip-001.mp4 --json
```

Stop only when needed. Omit `--part` for a completed single file. For multiple files, download each published `parts[].index` starting at 1, even during recording or after a failure. Check `stopReason`, `completedVideos`, `reconnects` and any failure `reason`. If the service cannot verify an end before the limit in video or live mode, it reports `RECORDING_END_UNVERIFIED`. A restart interrupts capture and removes unfinished files.

The CLI requests device audio by default. This needs Android 11+ and silences phone playback. Use `--no-audio` for older Android devices, HarmonyOS and iPhone. HarmonyOS prefers HOScrcpy video and can fall back to HDC screenshots. iPhone requires a macOS host with WebDriverAgent. Both image streams require FFmpeg with `libx264` (bundled by default).

The token needs `devices:read`, `runs:read`, `runs:submit` and `artifacts:read` for the device. Only the owner and administrators can access recordings. Download to new private MP4 files before `expiresAt`. Retention follows `screenshotRetentionMs` (24 hours by default).

## Recording and replay

```text
omu recording --conversation <uuid> --through 3 --output demo.json --json
omu replay --device <deviceId> --recording demo.json --json
```

Export requires `artifacts:read` and creates a new file. Omit `--through` to include all recorded steps through the latest completed turn. Keep recordings private. They may contain typed text, labels or image patches. Windows and macOS use the same UTF-8 JSON with `schemaVersion: 1`. Existing versionless conversation recordings are also accepted.

Replay **operates the phone**. Review the complete file, device and starting screen first. The service runs without a model and supports verified native taps, ordinary text entry, app navigation, state checks and vertical scrolls with sufficient screen landmarks. Platform mismatches, sensitive steps, raw coordinate taps and unsupported visual actions are rejected. Geometry-dependent steps also require matching dimensions and orientation. Include `check` or `waitFor` to verify the final state. On failure check `completedSteps` and the actual device before issuing any new action.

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

### Built-in icon recognition

Installing OpenMobileUse on Windows x64 or macOS 13+ (Apple silicon and Intel) installs [IconLens](https://github.com/castorworks/icon-lens) 1.0.0, its CPU runtime and model in the application. Source and npm installs need network access on first install. The packaged Mac app includes the files. No system Python, GPU, separate install or activation is required.

The service loads the model on the first screenshot that needs icon recognition and releases it after 60 idle seconds. Inference runs offline. The planner can receive icon labels and centers even when screenshot sharing is off. Image permissions still apply. IconLens and applicable weights use the [upstream license](https://github.com/castorworks/icon-lens/blob/v1.0.0/LICENSE). See the notices in `vendor/iconlens`.

Use `omu observe --device <uuid> --icons` or add `includeIcons: true` to the capture input. Check `iconStatus` for `ok`, `disabled`, `busy`, `unavailable` (including a 15-second timeout), or `skipped` (blocked or unstable screen). Each entry in `icons` has a predicted name, detection confidence, pixel bounds [left, top, right, bottom] and normalized center x/y. Verify the intended control independently. The name can be wrong even at high detection confidence.

## Single-Step Commands

Single-step commands control the foreground app directly and run without a model.

Run `prepare` to wake a supported Android or HarmonyOS phone and dismiss a verified swipe-only lock. A passcode or biometric prompt requires confirmation on the phone. Chat and agent tasks prepare the device automatically. Refresh the observation after preparation before using coordinates.

```sh
node dist/cli.js prepare --device "$DEVICE" --json
node dist/cli.js goHome --device "$DEVICE" --json
node dist/cli.js recentApps --device "$DEVICE" --json
node dist/cli.js switchApp --device "$DEVICE" --app com.android.settings --json
node dist/cli.js dismissKeyboard --device "$DEVICE" --json
```

Use the installed package or bundle ID with `switchApp`. The example uses Android. The service skips launching an app that is already in the foreground and verifies the result. If keyboard dismissal is unavailable or unconfirmed, check the phone before continuing.

`recentApps` sends the system app-switch key on Android and HarmonyOS. On iPhone it swipes up and holds at the bottom of the screen. A successful receipt confirms dispatch. Check the screen to verify the app switcher opened.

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

For a foreground `chat` that continues automatically, `segments` lists individual runs. The CLI reports total `stepCount`, `confirmedStepCount`, and `modelCalls` for this request. It omits a total if an individual count is missing. `durationMs` spans the first start through final completion. The answer and `runId` come from the final run. If the request recorded steps, `--output` uses the conversation recording through that final turn, including earlier turns when you reuse a conversation.

`chat` uses the same conversation engine as the workbench to process a single natural-language request. Configure the model on the service host. The default inputs are native controls and [locally recognized text](setup.md#local-text-and-icon-recognition). If the service allows screenshots, add `--vision` to let the model receive screenshots on demand. `--output` accepts only a new Markdown file ending in `.md`.

If a turn returns `DEVICE_LOCKED`, unlock the phone and rerun the command. Chat can look up installed apps by display name. If names are unavailable or ambiguous, include the package or bundle ID in the request. Single-step `launch --app` uses an identifier or `settings`.

```sh
node dist/cli.js chat --device "$DEVICE" --message 'Open Settings and check whether Bluetooth is on' --json
```

### Locating graphical buttons by description

With vision enabled, the chat model can call `locate`. The locator receives the current screenshot and a target description without conversation history, skill text or action tools. Each candidate reference expires after one observation. Locating alone never operates the phone. The service rechecks the window and matches the image again before tapping.

For example, when reading search results, the model can use a labeled control or ask the locator for an unlabeled search icon. If the requested results are already visible, it can answer directly. Specify how to read a two-column list if the order matters.

Visual location uses the current chat model by default. The default DeepSeek model, `deepseek-flash`, accepts screenshots. Enable image input on the host (`OMU_ALLOW_MODEL_IMAGES=true` for a single environment-configured model) and request `--vision` or `useImages: true`. Local OCR and configured IconLens remain available with vision off. The former host-only `/locate` diagnostic is retired. Its arguments are never forwarded to a remote model.

For a separate vision model, set the planner's `locatorProfile` to another profile ID in `OMU_MODEL_PROFILES`. Both profiles must allow images. By default the locator returns a candidate `{"ref":"i2"}`, normalized coordinates `{"x":0.87,"y":0.09}`, or `null`. Explicit `locatorFormat: "point-1000"` selects an integer pair on a 1000-unit grid or `[-1,-1]`.

Run `node scripts/locator-eval.mjs https://api.deepseek.com deepseek-flash` with `DEEPSEEK_API_KEY` to evaluate visual location. This sends synthetic screens to the specified model and incurs API charges.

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

The report shows `succeeded` once all checkpoints pass. A blocker, missing permission, model or device error, or exhausted budget ends the run with a failure reason.

### Task Files and Visual Targeting

The [app round-trip example](../examples/tasks/agent-switch-roundtrip-android.json) switches from WeChat to Douyin and back. Use a test phone with both apps installed. For a foreground-only checkpoint use `"foreground": true` in place of `target` and `state`. Its `afterAction` must launch or switch to that exact package. Android also supports an optional `window` Activity name. The service requires the launch receipt and two matching foreground observations. Verify page content and search results separately.

For Android WeChat in Simplified Chinese, a task can use a restricted local route when the native hierarchy is unavailable. Put `{"name":"discover","app":"com.tencent.mm","route":"wechatDiscovery"}` in `actions` and `{"name":"verified","app":"com.tencent.mm","route":"wechatDiscovery","afterAction":"discover"}` in `checkpoints`. Use each route at most once. Omit `step`, `visual` and selector fields for these pairs. A task with a route permits only routes and app launches or switches inside WeChat. It does not send screen images or chat text to the model.

- `wechatHome` verifies the launcher tab strip. Immediately after switching to WeChat from another app, it can press Back once if an idle, verified `ChattingUI` was restored. It leaves search pages alone.
- `wechatDiscovery` verifies the Discover tab, selecting it if needed. It checks the highlighted tab and visible Channels and Scan entries.
- `wechatSearch` requires the visible 搜一搜 row in Discover and checks the public search activity. If the row is unavailable, the task stops.
- `wechatGlobalSearch` requires the magnifier in Discover and checks the separate global search activity. Neither search route enters a query.

The [Android timeout recovery example](../examples/tasks/agent-settings-recovery-android.json) starts on the Display & brightness page of a Huawei Android 10 phone in Simplified Chinese. Check the starting screen and labels first. It waits for a deliberately absent entry, verifies the timeout, returns to the Settings main page, opens Display & brightness again and checks two entries. Use a test device and supervise the model's actions.

To verify a timeout recovery path, set `"afterOutcome": "WAIT_TIMEOUT"` on a checkpoint. Its `afterAction` must refer to a `waitFor` in the same app with the identical selector and opposite state. The host requires that wait to time out and rechecks the condition on two observations before admitting the next action. An unexpectedly successful wait ends the run with `UNEXPECTED_WAIT_RESULT`. Omit the field for ordinary checkpoints.

The task JSON includes `schemaVersion: 1`, `id`, `goal`, permitted foreground `apps`, named `actions`, and ordered `checkpoints`. Optional limits include `limits.turns` (default 20, maximum 100) and `limits.ms` (default 120000, maximum 600000). Each action specifies its app and one permitted device operation. A checkpoint specifies the required action in `afterAction`, the target app, the control, and the required state.

For a control that needs visual targeting, such as a canvas, declare `visual: true` on the action and identify the control uniquely by `id` or `label`. With `--vision`, the planner can request an image of that control using `request_view`. A configured locator receives only this crop and a description derived from the action name. Its suggested point is valid for this observation only. The planner can check the crop and select a point inside it using `tap_visual`. The host converts that point to device coordinates.

## Diagnostics and Recovery

`doctor` checks the connection, toolchain, session, and screen reading in order. It reports whether the device is controllable (`controllable`) and lists actions pending reconciliation (`pendingActions`). If a check fails, the report includes an error code and the CLI can offer a remediation hint. The workbench's connection diagnostics run the same checks.

Press Ctrl+C to ask the service to cancel and wait for the run to end. Each device allows one active operation. A second command receives `DEVICE_BUSY`. If the service issues an action and loses the acknowledgment, it returns `ACTION_OUTCOME_UNKNOWN`. Run `doctor` to see the pending action, capture a fresh screen, and reconcile the outcome through the API before making further changes. [Scheduling, cancellation, and recovery](api-design.md#scheduling-cancellation-and-recovery)
