# <img src="docs/brand/open-mobile-use-icon.png" width="36" height="36" alt=""> Open Mobile Use

English · [简体中文](README.zh-CN.md)

Control authorized phones through an independent HTTP service. An external agent can use the [Open Mobile Use Skill](skills/open-mobile-use/SKILL.md) and [CLI](docs/cli.md) to delegate a goal to the service agent, which plans, acts, verifies results and can resume after safe timeouts. Desktop is optional. Observation and single actions also work without a model.

**Action permissions**  Chat and manual controls can tap Send, Delete, Pay and other buttons without a second confirmation in the workbench. Check the target and request carefully. Unlock the phone, sign in and enter sensitive information on the device.

Run `omu serve` on the host connected to your phone. The service manages devices, runs, conversations, skills, and screenshots. All clients use the same API.

- **Desktop workbench** — An Electron app for chat, phone previews, manual controls and teaching skills by example.
- **CLI** — `node dist/cli.js` manages skills and runs free-form chat, single-step commands, and predefined agent tasks. It returns results as JSON.
- **HTTP API** — Automations and external apps can connect to the device host over authenticated HTTPS. [API design](docs/api-design.md) · [OpenAPI contract](docs/openapi.yaml)

## Platform support

| Feature | macOS host | Windows host |
| --- | --- | --- |
| Desktop workbench | Run from source or package as an `.app` | Run from source |
| Standalone service and CLI | Supported | Supported for HarmonyOS and Android |
| Physical HarmonyOS devices | Requires HDC from DevEco Studio | Requires HDC from DevEco Studio |
| Physical Android devices | Requires the Android SDK and Java | Requires the Android SDK and Java |
| [Timed, short video and live recording (MP4)](docs/cli.md#screen-recording-mp4) | Android, HarmonyOS and iPhone | Android and HarmonyOS |
| Android emulator | The workbench can create and start an API 35 emulator | Start it from Device Manager in Android Studio |
| Physical iPhones | Requires Xcode and developer signing | Unavailable |
| [Local screen text recognition](docs/setup.md#local-text-and-icon-recognition) | Apple Vision, then RapidOCR and Tesseract | RapidOCR on x64, with Tesseract fallback |
| Model-based screen recognition | Supported | Supported |

### How chat locates controls and enters text

Chat reads native controls first. When these are insufficient, it can recognize text locally and match common icons such as Search and Back on the current screen. It uses successful conversation recordings for the same user, device and app. Deleting the history removes those suggestions. When model vision is enabled, chat can send a screenshot if local evidence is insufficient or a visual check is requested. With vision off, local captures still supply recognized text to the model.

When an Android app exposes no usable controls, the system layout can identify a single editor. After checking focus, the driver temporarily uses the Appium keyboard to insert a whole string at the cursor, including Chinese and English. It neither clears the field nor presses Enter. Recordings include the entered text. Avoid sharing a recording that contains private values.

## Quick start

On macOS, open the packaged `Open Mobile Use.app`. To run from source on Windows or macOS, install Node.js 22.13.0 or later in the 22.x series, or Node.js 24.0.0 or newer, with npm 10 or newer. Run these commands from the repository root.

```sh
npm ci
npm ci --prefix desktop
npm run desktop
```

The workbench starts or reuses a local `omu serve` instance and configures its own access token. Connect and authorize a phone to see it in the workbench. Once you have a model configured, try asking “Open Settings and tell me whether Bluetooth is on.” [Launch the workbench](docs/setup.md#launch-the-workbench) · [Device setup](docs/setup.md#device-setup)

The CLI can connect to the same service with a separately issued access token. Run `npm run package:service` to package `omu` for standalone deployment on the device host. [CLI setup](docs/cli.md#setup) · [Package the service](docs/setup.md#package-the-service)

Choose **Workbench settings → Display language** to switch between English and Simplified Chinese. Run `node dist/cli.js --lang en --help` to see English command help. [Workbench settings](docs/desktop.md#workbench-settings) · [CLI language options](docs/cli.md#interface-language)

## Documentation

- [Installation and device setup](docs/setup.md) covers setup from source or a package and connecting HarmonyOS, iPhone, and Android devices.
- [Desktop workbench](docs/desktop.md) covers conversations, image recognition, skill creation, and settings.
- [CLI](docs/cli.md) covers single-step commands, skills, agent tasks, and diagnostics.
- [Skills](docs/skills.md) explains how to write and review a guide and how the model consults it during a chat.
- [Phone task evaluation](docs/task-eval.md) shows how to check a task list offline and measure outcomes on a test phone.
- [Standalone service and HTTP API](docs/api-design.md) covers integration, access control, and the run contract.
- [Architecture and project layout](docs/architecture.md) explains where to make changes and how to verify them.

See [AGENTS.md](AGENTS.md) for repository development conventions.

## License

[MIT + NO CLAUDE License (MITNC-1.0)](LICENSE)
