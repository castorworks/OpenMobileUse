# Device and workflow skills

English · [简体中文](zh-CN/skills.md)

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
  "platforms": ["android", "harmony", "ios"],
  "steps": [
    { "action": "goHome" },
    { "skillId": "omu.open-settings", "skillVersion": 1 }
  ]
}
```

- Use the filename `<id>@<version>.json`. IDs start with a lowercase letter and allow up to 64 lowercase letters, digits, dots, underscores and hyphens. The `omu.` prefix is reserved. Use an integer version from 1 to 2147483647. Publish changes under a new version.
- Each step can be a [script action](cli.md#scripts-and-conditional-waits) or a reference to an exact skill version. Use `platforms` on a step to limit it to selected phones. Omit transient observation tokens, nested commands and host code. Preserve checks such as `inApp` when reusing verified recorded steps.
- The service resolves dependencies for the selected phone and compiles the workflow before queuing. It rejects cycles, incompatible platforms and invalid steps. Limits are 1 MiB per file, 4 MiB across references, eight levels and 1,000 expanded steps. Accepted jobs retain their expanded steps even when the files change.

Page through `GET /api/skills`. Submit `kind: "script"` with `input: {"skillId":"demo.settings","skillVersion":1}` to `POST /api/runs`. Listing requires `scripts:read`. Execution also requires `runs:submit` and access to the target device. Authorized users share this catalog, so keep credentials out of skill files. See [API design](api-design.md).
