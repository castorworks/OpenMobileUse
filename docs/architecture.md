# Architecture and project layout

English · [简体中文](zh-CN/architecture.md)

The CLI and desktop workbench share a service. For a manual action, the renderer calls the preload bridge. The main process submits an HTTP request. The service validates it, queues it by device, runs the action in a session and records the result. CLI device commands enter the same flow at the HTTP boundary. See the [API design](api-design.md) for the contract.

## Where to make changes

| Change | Location | Responsibility |
| --- | --- | --- |
| CLI commands | `src/cli.ts`, `src/cli/` | Keep `dist/cli.js` as the entry point. Put arguments, help, run tracking and artifact downloads in `cli/`. |
| HTTP endpoints | `src/api/`, `docs/openapi.yaml` | `server.ts` manages the request lifecycle. `routes/` handles devices, runs, conversations and skills. Update the contract and client alongside the route. |
| Run management | `src/service/`, `src/storage/` | `runs/` handles submission, sessions, execution, capture and results. Device registration and scheduling live in `devices/` and `scheduler/`. SQLite, history queries and artifacts live in `storage/`. |
| Phone capabilities | `src/devices/`, `src/skills/` | Android, iOS and HarmonyOS own their drivers and screen adapters. Android and iOS share the `appium/` protocol. Device capabilities bind capabilities to a session and handle readiness, lock state and system dialogs. |
| Actions and observations | `src/execution/`, `src/perception/` | Execution validates actions, resolves targets and dispatches commands. Perception handles capture, layouts, image matching and OCR. |
| Skill guidance | `src/guides/`, `src/storage/guides.ts` | Validates SKILL.md, filters demonstrations, drafts and matches guides, and stores each account’s current revisions. |
| Conversations and agent tasks | `src/ai/`, `src/features/`, `src/automation/` | Models, tools and conversations live in `ai/`. Bluetooth, search and video logic live in `features/`. Demonstrations and agent tasks live in `automation/`. |
| Host and shared code | `src/host/`, `src/shared/`, `src/paths.ts` | Host tool discovery, shared validation and installation paths have separate owners. |
| Desktop | `desktop/main/`, `desktop/renderer/`, `desktop/build/` | The main process owns windows, IPC, local service management, preferences and host setup. The renderer groups chat, devices, skills and settings by feature. Native OCR builds and macOS packaging live in `build/`. |

For a new platform capability, implement the driver in `src/devices/<platform>/` and bind it in `src/skills/registry.ts`. Route device writes through the executor. For guidance based on a demonstration see [skills](skills.md). Agent task examples live in `examples/tasks/`.

## One agent turn

The [run service](../src/service/runs/execution.ts) manages device sessions and persists conversations, runs, events and results. Each chat turn, Bluetooth agent round or custom task round gets its own [AgentTurn](../src/ai/loop/turn.ts). All three share the [model protocol](../src/ai/loop/protocol.ts) and [context builder](../src/ai/loop/context.ts).

1. `AgentTurn` counts model attempts, including retries, separately from returned decisions. It allows one tool call per observation and checks it against the final tool list and argument constraints after context trimming.
2. Domain code rechecks the device state, runs the action, verifies the outcome and handles recovery.
3. Before requesting another decision, the caller must use `decision.commit(...)` to record the observation, reply and tool receipts as one group. Failed inference leaves committed history intact.

[Chat](../src/ai/conversation/context.ts) puts `dialogue` in the first user message after the system instructions. Each request then includes committed groups from this turn and the latest observation. History omits old screenshots and skill guidance. For dense screens, the host retains evidence for validated references. If even the latest exchange cannot fit, `previousStep` in the current observation preserves just the tool name and outcome, leaving out old arguments.

The [model adapter](../src/ai/models/chat.ts) binds tools for the current observation on every request. Only chat sends `observationId` as a required string without a fixed value. The host still checks the exact current ID. Other dynamic choices remain constrained, and Bluetooth and custom tasks keep the single-ID enum on the wire.

### Moving screens and task progress

When Android cannot provide a control tree, interactive chat uses [one verified frame per decision](../src/ai/conversation/perception.ts). Local OCR, icon detection and an authorized vision model share that frame. A playing video card remains tappable. Before observing the result, the service allows 500 ms for an ordinary tap or text input, 700 ms for Back, 800 ms for a swipe, 1.5 seconds for search and 2 seconds for launching an app. The model can wait longer if the page is still loading.

The [executor](../src/execution/executor.ts) dispatches debugging gestures using the controls or coordinates from the decision frame without another screenshot. Payment, send and delete buttons follow the same path. A layout change during inference can put a different control under the tap. Use test devices and accounts. Observe and read modes retain their existing behavior. Existing replay and atomic API observation checks still apply.

The [progress tracker](../src/ai/conversation/progress.ts) suggests another route when calls to unavailable tools or passive waits accumulate. On the same screen, six unavailable calls or twelve decisions without a useful action or new evidence normally stop retries and preserve verified partial results. Changing subtitles and intervening waits do not reset the counts. A newly interactive page gets a chance to recover.

For a compound request that explicitly asks to navigate and record, [recording intent validation](../src/service/recording/intent.ts) uses the existing intent call to extract a mode and a verbatim target. The host verifies permission and parameters. The planner finishes navigation using the player screen. The recorder takes over directly and detects playback progress and the end of the video. The service tracks recording startup and file completion separately.

### LangChain models

Chat, automated tasks and guide learning share the [LangChain adapter](../src/ai/models/langchain.ts). Desktop and CLI settings stay the same. The default path uses `@langchain/core` messages and a `Runnable` with tools bound for the current turn. The [Chat Completions transport](../src/ai/models/transport.ts) handles deadlines, retries and rate limits. The adapter preserves raw tool arguments, call order, DeepSeek reasoning fields and receipt IDs across turns.

An embedding host can also supply a [LangChain chat model](https://docs.langchain.com/oss/javascript/langchain/models) when creating the API service. Here `model` is a configured `BaseChatModel` and `options` contains the existing server options.

```ts
const service = await createApiServer({
  ...options,
  profiles: [{ id: 'assistant', allowsImages: false, config: { langChain: model, contextTokens: 32768 } }],
});
```

Clients select `modelProfile: 'assistant'`. Only host code supplies model instances. HTTP requests and environment variables cannot supply them. Tasks with tools require `bindTools` and uniquely identified tool calls. The host selects a trusted model, configures provider retries and disables additional callbacks. Native model calls count once per `invoke`. The adapter rejects native calls before sending prompts if the process enables `LANGCHAIN_VERBOSE` or automatic LangChain or LangSmith tracing. The default path skips those callbacks. Both paths keep action validation, execution and image permissions under host control.

The design draws on the [Codex App Server](https://openai.com/index/unlocking-the-codex-harness/) and [agent loop](https://openai.com/index/unrolling-the-codex-agent-loop/). Changing tools or trimming history can break the shared prefix required for [prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching/).

### LangGraph conversation flow

The [conversation graph](../src/ai/conversation/graph.ts) routes each turn through observation, decision, action and retry. A retry observes the phone again and preserves existing action receipts. A cancellation or an uncertain dispatch stops automatic execution.

Graph state contains only the next node. Device objects, screenshots, conversation history and tool arguments stay outside it. Graph checkpointing is off. The existing service owns conversation recovery. If automatic tracing or verbose logging is enabled, the same nodes run through the local scheduler.

Playback changes alone cannot verify an action. The next observation supplies the result. Repeated text retains its location for layout context without becoming a unique tap reference.

## Goals, permissions and handover

In an ordinary [chat](../src/ai/conversation/conversation.ts), the model interprets the full request alongside the current observation and action receipts. It chooses how to navigate, when to wait or change course and whether it can answer. It can call `finish` as soon as the current evidence supports an answer, even when a search results page was already open. The host checks the tool call and its references. It does not require a matching sequence of earlier actions.

The model may call `save_finding` or `save_item` to retain information using references from the current observation. It can also answer directly, explain which details were unreadable or ask for help. The model writes the final response. Explicit `agent` tasks keep their declared actions and checkpoints.

[ActionIntent](../src/ai/conversation/intent.ts) intersects the inferred task scope with the caller's `constraints`. Observation leaves the screen asleep. Read mode allows navigation. The host limits tools and checks the target, covering controls and forbidden effects before dispatch. Continuations retain those restrictions. Classification and control recognition can be imperfect, so check important outcomes on the device.

[Action receipts](../src/ai/conversation/action-receipts.ts) track dispatch and results separately. During intent classification the model can specify ordered checks for requested writes. Each check describes an observable outcome and a minimum [evidence level](api-design.md#run-requests-and-results). These checks grant no permissions. Caller-specified `forbiddenEffects` continue to apply across resumptions.

Effects form a set. Criteria count each occurrence. A valid operating scope with malformed criteria permits one correction within the existing model budget. The correction must keep the same mode, effects and number of outcomes. Classification has no device tools. A final `INVALID_ACTION_INTENT` means the turn ended before any phone action.

The conversation loop checks evidence against the screen before the action and subsequent observations in the same app. It tracks each requested result separately, even when multiple actions have the same effect type. For example, two outgoing messages need distinct evidence. The host enforces the minimum level for each effect. Insufficient proof can yield `ACTION_NOT_VERIFIED`.

The service counts identical records separately from the draft in the editor. When a new record matches the target and draft, two independent observations across a wait can verify the visible result. If the model proceeds immediately, the service rechecks the result before the next action. Duplicate OCR text remains ineligible as a unique tap target.

For small graphics without text, the service can locally compare the draft with two post-action observations. The graphic must leave the editor and add one matching record in the intended conversation. A new entry can shift the list between observations. A match supports visible completion only and cannot authorize a tap or prove delivery.

Runs refresh the target platform only. Device discovery can still refresh all platforms. On restart an unclaimed write requires an explicit, unexpired queue window. [Recording replay](../src/automation/recording/replay.ts) validates the entire recording, rechecks targets at each step and never resumes across restarts.

Transient screen reads retry within the turn deadline with backoff capped at 15 seconds. A failed safety check or uncertain dispatch ends the run with a failure reason. The service never waits for a user reply. The host can stop repeated navigation, repeated inspections with no progress, and consecutive malformed model replies. A user can also take over in the [workbench](desktop.md). A new `Continue` turn loads the latest eligible checkpoint and observes the phone again. The model receives the original request and saved notes, including available findings from older collection checkpoints. The service discards old control references and refuses to repeat uncertain writes. An explicit new instruction supersedes the previous task.

## How chat uses skill guidance

1. The [client](../src/guides/client.ts) reduces the recording to navigation evidence before sending it. The [learning endpoint](../src/api/routes/guide.ts) rechecks the summary and requests text from a model without tools or a device session. The caller reviews the returned Markdown before saving it.
2. The [library](../src/storage/guides.ts) stores a full document per skill in SQLite. An explicit `guideRef` identifies the owner’s current revision. Otherwise, a new chat task can [match](../src/guides/match.ts) the current request against compatible metadata for the same account. Weak or tied matches yield no guide. Resuming a checkpoint does not inherit a guide.
3. The [chat context](../src/ai/conversation/context.ts) treats `guidance` as untrusted data. The model can see the skill name and Markdown. If the context budget requires a shorter excerpt, the service retains the beginning and end and marks the gap. The host rechecks access and revision during the turn. The guide grants no authority over a device and supplies no evidence of completion.

## Device actions

1. **Device capabilities** bind to the live driver in the [device registry](../src/skills/registry.ts). The host handles readiness, lock state and recovery.
2. **Individual actions** come from [conversation tools](../src/ai/conversation/tools.ts) according to the platform, capabilities, controls and current turn restrictions. The model selects one tool. The service validates its arguments and observation ID.

Ordinary chat requires a configured model profile. Use the [task evaluation guide](task-eval.md) to measure model calls, completion time and false success reports with independent observations.

## Entry points and dependencies

- Keep `desktop/main.cjs`, `desktop/preload.cjs` and `desktop/index.html` stable. The renderer imports only renderer modules and reaches the main process through the preload bridge. Add IPC methods to both the bridge and the allowlist in `desktop/main/ipc/requests.cjs`.
- Core modules are independent of Electron. Device drivers, device capabilities, execution and perception do not import AI, automation, service or storage modules. Pass run context down from the caller.
- After compilation succeeds, `npm run build` prunes JavaScript left by removed source files, preserves native OCR and copies language data. Resolve resources relative to the installation using `src/paths.ts`. The service hashes all JavaScript under `dist/` and the OpenAPI contract when loaded. Its build ID stays fixed for the life of the process.

## Verification

- `npm test` builds and runs unit, integration, desktop and architecture suites under `test/`. Shared helpers and samples live in `test/helpers/` and `test/fixtures/`.
- After building, run `node --test "test/architecture/*.test.mjs"` to check output, build IDs, desktop packaging, import casing, dependency boundaries and runtime cycles.
- With desktop dependencies installed, run `npm run smoke` on Windows and macOS to exercise the CLI, OCR and a hidden Electron window. Device responses are simulated. Check device behavior separately on hardware.
- Verify skill portability by exporting `SKILL.md` on one host and using it for chat on the other. Repeat in the opposite direction with a compatible phone.
