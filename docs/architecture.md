# Architecture and project layout

English · [简体中文](zh-CN/architecture.md)

The CLI and desktop workbench share a service. For a manual action, the renderer calls the preload bridge. The main process submits an HTTP request. The service validates it, queues it by device, runs the action in a session and records the result. CLI device commands enter the same flow at the HTTP boundary. See the [API design](api-design.md) for the contract.

## Where to make changes

| Change | Location | Responsibility |
| --- | --- | --- |
| CLI commands | `src/cli.ts`, `src/cli/` | Keep `dist/cli.js` as the entry point. Put arguments, help, run tracking and artifact downloads in `cli/`. |
| HTTP endpoints | `src/api/`, `docs/openapi.yaml` | `server.ts` manages the request lifecycle. `routes/` handles devices, runs, conversations and scripts. Update the contract and client alongside the route. |
| Run management | `src/service/`, `src/storage/` | `runs/` handles submission, sessions, execution, capture and results. Device registration and scheduling live in `devices/` and `scheduler/`. SQLite, history queries and artifacts live in `storage/`. |
| Phone capabilities | `src/devices/`, `src/skills/` | Android, iOS and HarmonyOS own their drivers and screen adapters. Android and iOS share the `appium/` protocol. Skills bind capabilities to a session and handle readiness, lock state and system dialogs. |
| Actions and observations | `src/execution/`, `src/perception/` | Execution validates actions, resolves targets and dispatches commands. Perception handles capture, layouts, image matching and OCR. |
| Conversations and workflows | `src/ai/`, `src/features/`, `src/automation/` | Models, tools and conversations live in `ai/`. Bluetooth, search and video logic live in `features/`. Script compilation, recording, replay, tasks and versioned workflows live in `automation/`. |
| Host and shared code | `src/host/`, `src/shared/`, `src/paths.ts` | Host tool discovery, shared validation and installation paths have separate owners. |
| Desktop | `desktop/main/`, `desktop/renderer/`, `desktop/build/` | The main process owns windows, IPC, local service management, preferences and host setup. The renderer groups chat, devices, scripts and settings by feature. Native OCR builds and macOS packaging live in `build/`. |

For a new platform capability, implement the driver in `src/devices/<platform>/` and bind it in `src/skills/registry.ts`. Route device writes through the executor. To combine existing actions, see [workflow skills](skills.md) and `examples/skills/`. Keep regular scripts in `examples/scripts/` and agent tasks in `examples/tasks/`.

## Entry points and dependencies

- Keep `desktop/main.cjs`, `desktop/preload.cjs` and `desktop/index.html` stable. The renderer imports only renderer modules and reaches the main process through the preload bridge. Add IPC methods to both the bridge and the allowlist in `desktop/main/ipc/requests.cjs`.
- Core modules are independent of Electron. Devices, skills, execution and perception do not import AI, automation, service or storage modules. Pass run context down from the caller.
- After compilation succeeds, `npm run build` prunes JavaScript left by removed source files, preserves native OCR and copies language data. Resolve resources relative to the installation using `src/paths.ts`. The service hashes all JavaScript under `dist/` and the OpenAPI contract when loaded. Its build ID stays fixed for the life of the process.

## Verification

- `npm test` builds and runs unit, integration, desktop, compatibility and architecture suites under `test/`. Shared helpers and samples live in `test/helpers/` and `test/fixtures/`.
- After building, run `node --test "test/architecture/*.test.mjs"` to check output, build IDs, desktop packaging, import casing, dependency boundaries and runtime cycles.
- With desktop dependencies installed, run `npm run smoke` on Windows and macOS to exercise the CLI, OCR and a hidden Electron window. Device responses are simulated. Check device behavior separately on hardware.
- The [desktop workflow](../.github/workflows/desktop.yml) checks recording portability. Run `node scripts/recording-compatibility.mjs record portable-recordings` on the source host, copy the resulting directory to the other host after building, then run `node scripts/recording-compatibility.mjs replay portable-recordings` there. Repeat in the opposite direction.
