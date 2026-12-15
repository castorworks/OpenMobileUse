# Device and workflow skills

English · [简体中文](zh-CN/skills.md)

## Use a workflow in chat

Try “Check whether Bluetooth is on and return to Settings” in desktop or CLI chat. The service matches the request and phone platform to installed workflows. The model can select `omu.bluetooth@1`, which reads Bluetooth state and returns to Settings. The model receives the result and a fresh phone observation before deciding how to proceed. It can still use individual actions such as taps and swipes.

| Layer | Responsibility | Control |
| --- | --- | --- |
| L1 device capabilities | Readiness, lock state and platform drivers | The host calls these inside the device session. |
| L2 individual actions | Tap, type, swipe, launch an app | The model chooses a tool offered for this view. The executor validates the action. |
| L3 workflows | Versioned workflows and saved scripts | The model selects a candidate with `run_skill`. The service resolves, executes and records it. |

- Discovery requires `scripts:read`. Chat still works without that permission. The service matches only the latest user message against IDs, titles, keywords and descriptions. It offers up to five compatible candidates, using the latest compatible version per ID. Name a version such as `omu.bluetooth@1` to pin it.
- To replay a personal script, say “Run my script 'Morning check'”. Only active, compatible scripts owned by your account qualify. If titles collide, specify `run script:<script UUID>`. Ordinary requests do not send your script library to the model.
- Candidate summaries sent to the model contain the ID, version, title and optional description. Only a selected workflow is expanded and compiled. The model cannot supply arbitrary steps. The service rechecks permissions, the root manifest fingerprint or script revision, and the phone observation. It reuses the chat session, device lock, cancellation signal and timeout.
- Each workflow can run once per turn. A failed workflow stops execution. Completed phone actions cannot be rolled back automatically. With recording enabled, a successful workflow is saved as self-contained steps for the current platform. Replay does not require the original workflow file. Agent tasks retain their own restricted tools.

For an exact local invocation, write `run omu.open-settings@1`. The host looks up just this revision and runs it without a model. An unavailable workflow or invalid argument stops the request. The manual controls below also accept exact versions.

## Prepare a phone

The workbench, CLI and HTTP API use the same device skills. Each capture reports display power and lock status in `screenState` and the driver's interfaces in `availableSkills`. Actions still check the current screen, lock state and sensitive controls.

| Phone | Wake and dismissal | Home verification |
| --- | --- | --- |
| Android | Wake a sleeping display. Swipe only when system policy and controls identify an unobscured lock screen that requires no authentication. | Resolve and check the default launcher. |
| HarmonyOS | Send one power key after confirming sleep. Check the lock service, focused window and lock controls before swiping. | Verify the focused SceneBoard desktop window. |
| iOS | The driver cannot distinguish a swipe-only lock from an authentication challenge. Unlock on the phone. Connecting an iPhone requires a Mac with Xcode. | Verify unlocked SpringBoard with home screen icons. |

Chat, scripts and agents prepare the phone at startup. To prepare it separately, use the workbench wake or swipe control, or run `omu prepare --device "$DEVICE" --json`. Preparation sends at most one wake command and one swipe and then checks the result. Refreshing, diagnosing and ordinary single steps leave the lock screen in place. Handle passcodes, biometrics and persistent dialogs on the phone. Preparation stays out of recordings.

Device skills also cover launching and switching apps, navigating back, identifying the foreground app, listing installed apps and hiding the keyboard. On transient observation errors, `recoverDevice` retries reads up to twice. It never repeats a dispatched gesture or text entry. Keyboard dismissal checks the result and never falls back to submitting a form.

## Run a workflow

Open **Scripts and skills** in the workbench, search by ID or title and choose a compatible version. For the CLI, follow [setup](cli.md#setup) and use the device ID from `devices`.

```sh
node dist/cli.js skills --json
node dist/cli.js run --device "$DEVICE" --skill omu.open-settings@1 --json
node dist/cli.js run --device "$DEVICE" --skill omu.bluetooth@1 --json
```

[Open Settings](../examples/skills/omu.open-settings@1.json) runs on its own. The [Bluetooth workflow](../examples/skills/omu.bluetooth@1.json) calls it, checks the Bluetooth page and returns to Settings without toggling Bluetooth.

## Install a workflow

On the service host, save the following UTF-8 file as `demo.settings@1.json` under the API state directory's `skills` folder. The default is `.openmobileuse/api/skills` under your home directory. A custom `serve --state-dir` or `OMU_API_STATE_DIR` changes the API state directory. Reopen the list to discover new files.

```json
{
  "schemaVersion": 1,
  "id": "demo.settings",
  "version": 1,
  "title": "Open Settings from Home",
  "description": "Return to the phone's home screen, then open system settings.",
  "keywords": ["open settings from home", "launch settings from the home screen"],
  "platforms": ["android", "harmony", "ios"],
  "steps": [
    { "action": "goHome" },
    { "skillId": "omu.open-settings", "skillVersion": 1 }
  ]
}
```

- Use the filename `<id>@<version>.json`. IDs start with a lowercase letter and allow up to 64 lowercase letters, digits, dots, underscores and hyphens. The `omu.` prefix is reserved. Use an integer version from 1 to 2147483647. Publish changes under a new version.
- Each step can be a [script action](cli.md#scripts-and-conditional-waits) or a reference to an exact skill version. Use `platforms` on a step to limit it to selected phones. Omit transient observation tokens, nested commands and host code. Preserve checks such as `inApp` when reusing verified recorded steps.
- Optional `description` (up to 240 characters) and `keywords` (1–12 terms up to 48 characters each) improve matching. Describe all effects. Older manifests still match by ID and title. Install only trusted workflows. Titles and descriptions can reach the configured model.
- For manual runs the service resolves dependencies for the selected phone and compiles the workflow before queuing. It rejects cycles, incompatible platforms and invalid steps. Limits are 1 MiB per file, 4 MiB across references, eight levels and 1,000 expanded steps. Accepted jobs retain their expanded steps even when the files change. In chat, dependencies are read at invocation time. Publish a new version when changing a dependency.

Page through `GET /api/skills`. Submit `kind: "script"` with `input: {"skillId":"demo.settings","skillVersion":1}` to `POST /api/runs`. Listing requires `scripts:read`. Execution also requires `runs:submit` and access to the target device. Authorized users share this catalog, so keep credentials out of skill files. See [API design](api-design.md).

## Pass text to a workflow

Copy [demo.search@1.json](../examples/skill-templates/demo.search@1.json) into the service host's `skills` folder to install this optional example. On a test phone, open the intended app's search page with a visible, uniquely identifiable search field and Search button. This example **submits a real search** using the supplied text and leaves the results unopened. Add an `inApp` check to the step to restrict it to one app.

- In **Scripts and skills**, select **Run**, check the target phone, fill in the query and select **Run** again. Cancelling discards the field values.
- In chat, enter `run demo.search@1 {"query":"books"}`. The host parses this explicit invocation locally. Workflows requiring values are excluded from automatic matching. The model cannot provide or change the values.
- In the CLI (PowerShell 7.3+ or a macOS shell), use `node dist/cli.js run --device "$DEVICE" --skill demo.search@1 --skill-args '{"query":"books"}' --json`.
- The `GET /api/skills` response lists each workflow's optional `parameters` schema. For a script run, send `{"skillId":"demo.search","skillVersion":1,"skillArgs":{"query":"books"}}` as the `input` object.

Declare 1–8 required string parameters. Each name starts with a lowercase ASCII letter and contains up to 32 ASCII letters, digits or underscores. The names `constructor` and `prototype` are reserved. Each definition must have `"type":"string"` and an integer `maxLength` of 1–200 UTF-16 code units. Values must be nonblank single-line text. Missing, extra and out-of-range values are rejected.

Use `{"param":"query"}` as the entire `query` of `verifiedSearch` or the entire `text` of `input`. Each platform must use every parameter. Parameters cannot select apps, actions, controls, guards or other workflows. Referenced workflows must be runnable without arguments. The service binds values before compiling the expanded steps. Run history and recordings can contain the actual text, and replays use those same values. Keep credentials and other sensitive content out of arguments.
