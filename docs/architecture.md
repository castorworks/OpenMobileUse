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

For a new platform capability, implement the driver in `src/devices/<platform>/` and bind it in `src/skills/registry.ts`. Route device writes through the executor. To combine existing actions, see [workflow skills](skills.md) and `examples/skill-templates/`. The manifests in `test/fixtures/skills/` are development fixtures. They are excluded from the service and desktop packages. Keep regular scripts in `examples/scripts/` and agent tasks in `examples/tasks/`.

## One agent turn

The [run service](../src/service/runs/execution.ts) manages device sessions and persists conversations, runs, events and results. Each chat turn, Bluetooth agent round or custom task round gets its own [AgentTurn](../src/ai/loop/turn.ts). All three share the [model protocol](../src/ai/loop/protocol.ts) and [context builder](../src/ai/loop/context.ts).

1. `AgentTurn` counts model attempts, including retries, separately from returned decisions. It allows one tool call per observation and checks it against the final tool list and argument constraints after context trimming.
2. Domain code rechecks the device state, runs the action or workflow, verifies the outcome and handles recovery.
3. Before requesting another decision, the caller must use `decision.commit(...)` to record the observation, reply and tool receipts as one group. Failed inference leaves committed history intact.

[Chat](../src/ai/conversation/context.ts) puts `dialogue` in the first user message after the system instructions. Each request then includes committed groups from this turn and the latest observation. History omits old screenshots and full skill lists. For dense screens, the host retains evidence for validated references. If even the latest exchange cannot fit, `previousStep` in the current observation preserves just the tool name and outcome, leaving out old arguments.

The [Chat Completions adapter](../src/ai/models/chat.ts) needs no provider-managed session. Only chat sends `observationId` as a required string without a fixed value. The host still checks the exact current ID. Other dynamic choices remain constrained, and Bluetooth and custom tasks keep the single-ID enum on the wire.

The design draws on the [Codex App Server](https://openai.com/index/unlocking-the-codex-harness/) and [agent loop](https://openai.com/index/unrolling-the-codex-agent-loop/). Changing tools or trimming history can break the shared prefix required for [prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching/).

## Goals, permissions and handover

[ConversationGoals](../src/ai/conversation/goals.ts) recognizes common English and Chinese requests for apps, Settings, named switches, searches and returning home. It builds an ordered checklist in `taskProgress`. The host compares the checklist with device observations, including a fresh read before accepting completion. Unrecognized instructions still depend on model judgment. A screen transition alone cannot identify an arbitrary destination.

For “find two distinct videos with over 10,000 likes, list their titles and authors”, `save_finding` takes a current title reference. [FindingList](../src/ai/conversation/findings.ts) reads the fields from the same native card or an unambiguous detail page, rechecks them, and counts distinct items. An unreadable counter or an unsupported filter keeps the collection incomplete. The host returns the verified list and records ordinary checks for replay.

[ActionIntent](../src/execution/intent.ts) limits the offered tools and rechecks the destination of a chat action, including taps inside workflows. Read-only requests allow navigation. “Do not interact” also prevents navigation. Recognized actions such as sending, deleting, purchasing and paying require an explicit instruction for that category. After one acknowledged dispatch, chat asks for review and omits that action from automatic recording. These checks depend on recognizable language and controls. Review scripts separately before manual execution.

Repeating the same sequence of 2–8 screen transitions twice without advancing a goal prompts a change of route. A third cycle pauses the turn. The [workbench](desktop.md) also lets a user take over. A new `Continue` turn in that conversation loads the latest eligible checkpoint and reads the phone again. The service retains the original request, progress, notes, verified items and attempted skill IDs. It discards old screen references and refuses to repeat uncertain writes. An explicit new instruction supersedes the previous task.

## How chat invokes a workflow

1. **L1 device capabilities** bind to the live driver in the [device registry](../src/skills/registry.ts). The host handles readiness, lock state and recovery.
2. **L2 individual actions** come from [conversation tools](../src/ai/conversation/tools.ts) according to the platform, capabilities, controls and current turn restrictions. The model selects one tool. The service validates its arguments and observation ID.
3. **L3 workflows** use the [service adapter](../src/api/chat-skills.ts) to look up permitted workflows or explicitly named personal scripts. [Chat skills](../src/ai/conversation/skills.ts) expose summaries and a single `run_skill` tool. Context trimming also narrows the permitted IDs and versions. The [run service](../src/service/runs/execution.ts) loads and runs a chosen workflow in the current session. Steps, keywords, host paths and fingerprints stay local.

The tool receipt and the next observation's `lastSkill` report the result. See [device and workflow skills](skills.md) for examples and permissions.

After you install `demo.settings@1`, an exact `run demo.settings@1` invocation executes locally without model selection or fallback. A short, single search can also skip inference when a unique search form is visible. Ordinary chat still requires a configured model profile. Use the [task evaluation guide](task-eval.md) to measure model calls, completion time and false success reports with independent observations.

## Entry points and dependencies

- Keep `desktop/main.cjs`, `desktop/preload.cjs` and `desktop/index.html` stable. The renderer imports only renderer modules and reaches the main process through the preload bridge. Add IPC methods to both the bridge and the allowlist in `desktop/main/ipc/requests.cjs`.
- Core modules are independent of Electron. Devices, skills, execution and perception do not import AI, automation, service or storage modules. Pass run context down from the caller.
- After compilation succeeds, `npm run build` prunes JavaScript left by removed source files, preserves native OCR and copies language data. Resolve resources relative to the installation using `src/paths.ts`. The service hashes all JavaScript under `dist/` and the OpenAPI contract when loaded. Its build ID stays fixed for the life of the process.

## Verification

- `npm test` builds and runs unit, integration, desktop, compatibility and architecture suites under `test/`. Shared helpers and samples live in `test/helpers/` and `test/fixtures/`.
- After building, run `node --test "test/architecture/*.test.mjs"` to check output, build IDs, desktop packaging, import casing, dependency boundaries and runtime cycles.
- With desktop dependencies installed, run `npm run smoke` on Windows and macOS to exercise the CLI, OCR and a hidden Electron window. Device responses are simulated. Check device behavior separately on hardware.
- The [desktop workflow](../.github/workflows/desktop.yml) checks recording portability. Run `node scripts/recording-compatibility.mjs record portable-recordings` on the source host, copy the resulting directory to the other host after building, then run `node scripts/recording-compatibility.mjs replay portable-recordings` there. Repeat in the opposite direction.
