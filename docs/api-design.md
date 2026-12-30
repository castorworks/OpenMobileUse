# Open Mobile Use Standalone Service and HTTP API Design

English · [简体中文](zh-CN/api-design.md)

Open Mobile Use runs `omu serve` on the device host to manage phone connections, runs, conversations, skills, and artifacts. The desktop workbench, CLI, and external programs use the same HTTP API to operate devices. The service continues running after the workbench closes or the CLI exits. Windows and macOS use the same service and contract. Device capabilities depend on the host environment.

## Architecture

```mermaid
flowchart LR
    desktop[Desktop] --> http[HTTP API]
    cli[CLI] --> http
    external[External programs] --> http
    http --> service[Device and run service]
    service --> storage[SQLite and artifact directory]
    service --> core[Action, conversation, guidance and agent core]
    core --> drivers[HDC and Appium]
    drivers --> devices[Phones and emulators]
```

| Component | Responsibilities |
| --- | --- |
| `src/api/server.ts`, `src/api/routes/`, `src/api/contract.ts` | Listening, authentication, request validation, status codes, responses, SSE, and OpenAPI. Device runs start through the service layer. |
| `src/service/runs/service.ts`, `src/service/scheduler/scheduler.ts`, `src/service/devices/registry.ts` | Accepts runs, schedules one worker per physical device, checks connection identity and handles cancellation. |
| `src/storage/run-store.ts`, `src/storage/api-data.ts`, `src/storage/artifact-store.ts` | Stores runs, events, conversations and demonstrations in SQLite. Publishes and expires files. |
| `src/execution/executor.ts`, `src/execution/step-model.ts` | Shares preflight checks, target resolution and execution across chat, manual actions and agent tasks. |
| `src/skills/` | Binds device skills to a driver session and evaluates screen state. |
| `src/guides/`, `src/storage/guides.ts` | Validates and drafts SKILL.md, stores each owner’s current revision and matches guidance to chat requests. |
| `src/ai/conversation/conversation.ts`, `src/ai/conversation/dispatch.ts` | Provides the current screen and action receipts to the model. Checks and executes its tool calls. |
| `src/service/devices/drivers.ts` | Manages device adapters, the Appium lifecycle, and session ports in the service process. |
| Core | Reuses `compileCommandStep`, `executeRound`, `runConversation`, `captureView`, and diagnostic probes. Operates independently of HTTP, Electron, and storage. |
| Desktop and CLI | The renderer uses IPC to reach the main process, which calls the HTTP API. CLI device commands call the HTTP API as well. `omu serve` starts the daemon from the CLI. |

Each host with connected phones runs one service instance. The service holds a host-level lock and routes all device operations through the same scheduler. Device locks provide a second level of protection. The standalone `doctor` operation also acquires a device lock. The service runs its diagnostic probes within an existing session to avoid acquiring that lock twice. A registered device can be diagnosed while offline. The service returns as soon as the probes finish, with `controllable` indicating whether the device can be operated. [Device locking](../src/devices/session.ts) · [Diagnostic probes](../src/devices/doctor.ts) · [Workbench sessions](../desktop/main/workbench/workbench.mjs)

## Devices and drivers

- The service assigns a persistent `deviceId` to each physical device. The device registry stores driver identifiers and connection details such as USB and network. It merges identities only after confirmation by a driver or an administrator. When two routes may belong to the same device and their identity is uncertain, the service registers one usable route and marks the others as conflicts. A change in connection route keeps the device ID stable.
- Windows supports Android and HarmonyOS. macOS also supports iPhones that meet the Xcode and WebDriverAgent signing requirements. The service checks each platform's dependencies independently. Missing tools affect their platform alone, and the device and capabilities endpoints report the status. Configure SDK, Java, HDC, Xcode, and signing paths for the service account on the host. [Device setup](setup.md#device-setup)
- The service supervises Appium. In the default managed mode, it allocates a local port and stops only the processes it started. In external mode, it connects to an administrator-configured local Appium instance and manages the sessions it creates. HarmonyOS uses HDC directly. The scheduler reserves Android `systemPort`, iOS `wdaLocalPort`, and any other forwarding ports used by active Appium sessions before starting work. After a failure or cancellation, it confirms the session has closed before releasing resources. [Driver management](../src/service/devices/drivers.ts) · [Driver sessions](../src/devices/appium/webdriver.ts)
- At most one run can open an operation session on any physical device. Runs on different devices can proceed concurrently when their driver resources are available. A read-only preview can stay connected while the device is idle and across runs without reserving an operation session.

## HTTP contract

Application routes use the `/api` prefix. The service exposes the same OpenAPI 3.1.2 contract at `/openapi.json` that builds and tests use to validate requests, responses, authentication, and errors. [OpenAPI contract](openapi.yaml) · [OpenAPI 3.1.2](https://spec.openapis.org/oas/v3.1.2.html)

| Method and path | Contract |
| --- | --- |
| `GET /healthz`, `GET /readyz` | Report process health and whether the service can accept runs. The capabilities endpoint reports driver dependencies and platform status. |
| `GET /openapi.json` | Returns the service's OpenAPI contract. |
| `GET /api/capabilities` | Reports platforms, drivers, models, run kinds, limits, `version`, `buildId`, `protocolVersion` and `desktopManaged`. |
| `POST /api/local/stop-if-idle` | For a desktop-managed loopback service only. Requires the `desktop-local` principal, an all-device administrator token and matching `X-OMU-Instance`. Returns `409` for an unfinished run or another active request, except read-only preview streams. Returns `204` on shutdown. |
| `GET /api/devices`, `GET /api/devices/{deviceId}` | Returns authorized devices, connection routes, availability, and current usage. Pass `refresh=true` to refresh discovery when listing devices. |
| `GET /api/anti-idle`, `PUT /api/anti-idle` | When capabilities include `antiIdle: true`, read the service default and authorized device statuses with `devices:read`. Writes also require `devices:control`. Send `{"mode":"on"}` or `{"mode":"off"}` for the default with all-device access. Include `deviceId` to override one Android or HarmonyOS phone or use `"mode":"inherit"` to remove its override. |
| `GET /api/devices/{deviceId}/preview` | Streams frames until the viewer disconnects. The response includes an identifier for live gestures. Use `images=true` for a client without H.264 support. |
| `POST /api/devices/{deviceId}/preview/touch` | Send a pointer event to a negotiated native control channel. Requires `devices:control` in addition to preview permissions. |
| `POST /api/devices/{deviceId}/preview/clipboard` | Copy or paste plain text on a live Android screen. Requires preview permissions, `devices:control` and `devices:clipboard`. |
| `POST /api/devices/{deviceId}/preview/keyboard` | Send committed text or an editing key on Android. Shares the clipboard permissions and sequence. |
| `GET /api/devices/{deviceId}/pending-actions` | Lists dispatched actions awaiting review. |
| `POST /api/devices/{deviceId}/pending-actions/{actionId}/ack` | Holds the device lock, verifies a later observation from the same device, and saves the review outcome. |
| `GET /api/tasks`, `GET /api/tasks/{taskId}` | Lists runnable registered agent tasks or retrieves a task. |
| `POST /api/runs` | Accepts a run. Returns `202`, a run summary, and `Location` after the transaction commits. |
| `GET /api/runs`, `GET /api/runs/{runId}` | Lists history by device and status or returns a run's status, result, failed step, event cursor, and artifacts. |
| `POST /api/runs/{runId}/cancel` | Stops subsequent operations. Returns `202` while cancellation is in progress, or `200` and the current run when the run has already reached a terminal state. |
| `GET /api/runs/{runId}/events` | Use `Accept: text/event-stream` to subscribe, or read paginated JSON events. |
| `GET /api/runs/{runId}/artifacts/{artifactId}` | Downloads a PNG, layout or another registered artifact from the run. |
| `GET`, `POST /api/guides` | List the current account’s [skill summaries](skills.md) or save a reviewed document. |
| `GET`, `PUT`, `DELETE /api/guides/{guideId}` | Read the current skill including Markdown, replace it or delete it. |
| `POST /api/guides/learn` | Draft a skill from a goal and demonstration with a configured model. |
| `GET`, `POST /api/conversations` | Lists conversations or creates an empty conversation with a device and title. |
| `GET`, `PATCH`, `DELETE /api/conversations/{conversationId}` | Reads, renames, or deletes conversations. Each conversation is bound to a device when created. |
| `GET /api/conversations/{conversationId}/turns` | Pages through user turns, newest first. Each summary retains the request, reply, status, reason and finish time. Manual recording steps have no user message and are omitted. |
| `GET /api/conversations/{conversationId}/messages` | Lists messages in order. Submit user replies through a new `chat` run. |
| `GET /api/conversations/{conversationId}/recording` | Read confirmed actions for learning. Use `throughTurn` to include actions through a specified completed turn. The default is the latest completed turn. |

The service assigns resource IDs. Lists use an opaque `cursor` and a `limit`. History sorts by creation time, newest first, and uses the ID to break ties. Messages and events sort by ascending sequence number. `PATCH`, `PUT` and `DELETE` use the strong `ETag` returned with resource details and pass it in `If-Match`. A missing tag returns `428`, and a mismatch returns `412`. Use the tag from the conversation details as `conversationETag`. Renaming or deleting an active conversation returns `409`. [HTTP conditional requests](https://www.rfc-editor.org/rfc/rfc9110.html#section-13.1.1) · [HTTP 428](https://www.rfc-editor.org/rfc/rfc6585.html#section-3)

Use `activeOnly=true` for unfinished runs. Turn summaries last as long as their conversation. After run details expire, the original turn status remains available. Fields unavailable during an older database migration are omitted.

### Run requests and results

When an Android hierarchy is unavailable and pixels keep changing, a capture may return a read-only `stable: false` frame after consecutive safety checks in the same window. It has no gesture, back or acknowledgement token. Chat uses matching text from two observations and checks it again before saving or finishing. An explicitly requested Discover tab on the Weibo visitor feed requires separate verification of the fixed footer and adjacent labels. Changing timeline content is never a coordinate target.

For scrolling tasks, `evidence[].afterAction` distinguishes readings before and after device actions. New text indicates a content change. To measure travel, multiple distinct rows must move together in the same list. Without matching anchors, or after a reversal, layout change or resumption, the service cannot infer a viewport distance from a gesture.

Chat `result.tokenUsage` and Agent `result.rounds[i].tokenUsage` include provider-reported input, output and optional cache counts. Only responses with valid `promptTokens` and `completionTokens` contribute to `reportedCalls`. Totals are partial if `reportedCalls` is below `modelCalls`. Missing usage remains unknown. See [task evaluation](task-eval.md).

For `POST /api/runs`, `kind` determines the shape of `input`. The common fields are `deviceId`, `kind`, and `input`, with optional `onBusy`, `startWithinMs`, `timeoutMs`, and `preview`. `onBusy` defaults to `reject`. Use `queue` to wait for an available slot and provide the maximum wait in `startWithinMs`. Single-step actions that depend on an existing observation use `reject`. `timeoutMs` starts when session preparation begins and is capped by the service. `preview` defaults to `false`. Enabling it allows clients to receive PNG artifact events.

| `kind` | Input | Main result |
| --- | --- | --- |
| `capture` | `includeLayout?`, `includeRefs?`, `includeIcons?` | `observedAt`, foreground app, screenshot and control coordinate dimensions, orientation, controls, stability, `observationId` when actions are allowed, and the PNG artifact. Request `includeIcons` for `iconStatus` and local icon predictions in `icons`. Raw layout requires diagnostic permission. |
| `diagnose` | Empty object | Toolchain, `probes`, `controllable`, and a summary of actions awaiting review. |
| `step` | `step`, `observationId?`, `livePreview?`, `recordSkill?`, `conversationId?`, `conversationETag?` | Action result and verification. Choose a temporary recorded step or the specified conversation recording. |
| `chat` | `message`, `conversationId?`, `conversationETag?`, `modelProfile?`, `useImages?`, `record?`, `guideRef?` | `conversationId`, turn, `answer`, `replyRequested`, optional `autoContinuable`, `modelCalls`, and `confirmedStepCount`. Omitting the conversation ID creates a conversation. When the model uses a skill the result includes `guideRef` with its ID, revision and name. |
| `agent` | Either `taskId` or the contents of an existing `task` file. `modelProfile`, `useImages`, and `repeat` are optional. | Per-round evidence, failure reason, `decisions`, `modelCalls`, `durationMs` and `missing`. |
| `replay` | `recording` contains a reviewed `{schemaVersion: 1, platform, steps}` or the versionless recording download. | `completedSteps` counts completed steps. No model, queueing or automatic retries. |

For `chat`, set `input.constraints.mode` to `observe` for the current screen, `read` for navigation without editing or recognized writes, or `operate` for requested operations. Use `forbiddenEffects` to exclude any of `send`, `publish`, `submit`, `delete`, `order`, `pay` and `transfer`. Explicit limits narrow the model's assessment and survive continuation. Use `operate` for tasks that need search text entry, excluding external actions as appropriate.

`input.maxModelCalls` accepts 1 to 10000 attempts, overriding the service default (256). Set `OMU_API_LIMITS` to `{"defaultMaxModelCalls":2000}` before startup to change it. The budget is fixed at submission, shared across automatic continuations. Exhaustion yields `MODEL_CALL_BUDGET`. Repeated model errors also have a retry ceiling. `result.modelUsage` counts attempts by `intent`, `planning`, `perception` and `review`. The `retries` count is a subset of those attempts. Review and planning share a default input limit of 128,000 bytes. Large reviews use bounded batches followed by an overall assessment. Incomplete verification cannot count as success.

`replay` requires `runs:submit` on the device. The service holds submitted steps in memory and stores an empty run input and the idempotency digest. The original conversation keeps its recording. The service validates every step before execution and checks the platform, app, target and recorded state during replay. Include `check` or `waitFor` for a verifiable final state. See [Recording and replay](cli.md#recording-and-replay).

After history eviction, the service keeps deduplication metadata for `runRetentionMs`. An identical retry returns `409 IDEMPOTENCY_RESULT_EXPIRED` with the original ID and does not dispatch. Active continuations retain their parents for lookup and cancellation. A restart interrupts unclaimed writes with `RUN_INTERRUPTED` unless explicitly queued with a valid start deadline.

On Android, `visualFallback: true` in a `diagnose`, `capture` or `step` result indicates that the service used a screenshot because the native hierarchy was unavailable. An empty `controls` array in this mode cannot prove that a control disappeared. Send taps or swipes using a valid `observationId` and normalized coordinates. The service checks the window identity and image content again. Use the mode of the returned `frame`, if present, for the next action.

For `chat`, read `result.answer` for the model’s response. The model can answer directly from the screen or choose to save individual findings. Treat `result.items` and `result.partialItems` as optional. Asking for a list or a particular count does not guarantee structured fields.

When the model ends with `finish` or `finish_visual`, check run status first, then `result.completion`. The `direct` method uses the acting model's assessment after live evidence and action receipt checks. A claim of full completion with a plan, saved findings or working notes, or an explicit request for review, triggers a separate read-only assessment by the same model.

The reviewer receives the original goal, proposed answer, current observation, checked readings and a host trace of planning, revisions, action counts and the last 24 actions. Dispatch alone cannot establish an effect. The reviewer has no device tools. Its initial output limit is 4096 tokens. On truncation the service emits `REVIEW_TRUNCATED_RETRY` in `run.progress` and retries once with identical evidence and up to 8192 tokens. Both calls respect the remaining context and original deadline and count toward `modelCalls`.

Evidence may include `pageLabel`, a native heading or top text consistent across two reads, and `afterAction`, the number of recorded actions before the reading. Treat the label as a hint. Within an app and label, a richer reading that contains all fields of one matching record retains its evidence ID. Conflicting details or different page labels stay separate.

The reviewer must also assess whether the answer delivers the requested content and format. Saving records or reporting that collection finished is insufficient when the user requested the actual results. If only delivery is missing, the planner should use existing evidence to compose the answer without further phone operations.

| `completion.state` | Client behavior |
| --- | --- |
| `complete` | On `succeeded`, use the answer and optional `items`. |
| `partial` | On `failed` with `GOAL_INCOMPLETE`, keep `partialItems` and inspect the answer and any `missing` requirements. |
| `unverified` | On `failed` with `GOAL_UNVERIFIED`, verify the outcome before taking further action. |

For chat requests that change app state, `result.completion.criteria` can report up to eight checks in request order. Read each `condition` and `verified` flag separately, including repeated actions of the same type. When present, `afterAction` identifies the dispatched action, starting at 1, and `source` identifies native controls, OCR or visual evidence. Older classifiers may omit the checks. The service still checks action receipts.

| `level` | Evidence for this condition |
| --- | --- |
| Omitted | No evidence yet. |
| `L1` | The device action was dispatched. |
| `L2` | A related part of the screen changed. |
| `L3` | Before and after observations support the requested result in the app. A new outgoing message alone cannot establish delivery. |
| `L4` | The app provided an explicit receipt for the requested effect. |

`minimum` specifies the evidence required for each check. Sending a message (`send`) and other state changes (`state`) require at least `L3`. Transfers, payments, orders, deletions, publications and submissions require `L4`. On `ACTION_NOT_VERIFIED`, keep any verified results and check the device before considering another write. Never retry automatically based on a missing receipt.

Each entry in `result.evidence` has a task-local ID, app, timestamp and native or OCR readings. The reviewer cites these IDs in `completion.cited`. For an `expected` count supplied by the model, the service counts distinct normalized first fields among cited records. Model notes and legacy free text cannot supply citations. Semantic checks and the requested count depend on the model. Identically named entries may need manual review. Early exits, handoffs, older results and local commands may omit `completion`. Always check the run status and reason.

A native field with `truncated: true` contains only a prefix shortened by the service. It cannot verify the end of the text. Older responses may omit this marker.

To collect the first N result titles, send this body to `POST /api/runs` with a bearer token and an `Idempotency-Key` header. Replace the example device ID with the target ID from `GET /api/devices`.

```json
{
  "deviceId": "ed1dfe34-816b-4e44-a281-0d79fbe0663a",
  "kind": "chat",
  "input": {
    "message": "Open Dianping, search for 羊肉粉, and scroll to collect the first five shop names in order. Return a JSON array.",
    "record": false
  }
}
```

Describe the entire task in `input.message`, including filters, ordering and the desired format. The first model call receives the instruction and current screen. When context permits, the model can use `plan_goal` to outline objectives, acceptance criteria and strategy. Simple tasks can proceed directly. A plan guides decisions and grants neither authority nor proof. Planned tasks require a fresh review before success.

After a partial answer or an evidence gap, the service can call the read-only `replan_goal` tool within the same `chat` run. The model compares the original request, evidence and gaps to choose a new strategy, stop or ask the user. After accepting a revision the service observes again, lets the model choose a fresh action and verifies the original goal. Revising a plan cannot lower an established minimum number of distinct records.

The `data.status` field of `run.progress` can report `planned` or `replanned`. Optional `result.replans` counts accepted revisions, excluding the initial plan. Checkpoints retain the plan and the budget of up to three revisions. Unchanged pages with no new checked readings prevent repeated revisions in the same turn. All calls share the deadline and contribute to `modelCalls`. Uncertain dispatches, pending writes and invalid reviews do not authorize further actions. New runs never wait for a reply. A blocker ends the run with a failure reason.

Poll `GET /api/runs/{runId}` until the run finishes. Check the status and `result.answer`. For the example above, parse the answer as JSON and validate the array, element types and length before using it. The model may report that fewer than five titles were readable.

Model calls, execution and retries share the remaining run time, up to 10 minutes per chat turn. If an API request omits `timeoutMs`, the service uses its configured default, initially 5 minutes. Desktop requests the smaller of 10 minutes and the service maximum. Check `limits.defaultTimeoutMs` and `limits.maximumTimeoutMs` in `GET /api/capabilities`. The service retries temporary network failures, incomplete model responses and unstable screen observations within the same turn. `result.modelCalls` includes recovery and retry attempts. Automatic retries stop if the run is canceled, permissions are missing or an action requires human review.

If the turn runs out of time, the service can return `failed` with reason `TIME_BUDGET`. When resuming an older collection, the model receives the original request and the saved findings as context. The service does not automatically replay the old collection plan.

To continue a paused chat, submit a new `chat` run with the same `conversationId`, a fresh `conversationETag` and `message: "Continue"`. The service reloads eligible progress across intervening manual steps. If the previous action needs review, inspect the phone and explicitly describe the remaining work. See [goals and handover](architecture.md#goals-permissions-and-handover).

The service may continue automatically only when a `chat` run ends with `failed`, reason `TIME_BUDGET`, `result.replyRequested: false` and `result.autoContinuable: true`. The service sets this flag only after saving a safe checkpoint. Stop if the flag is absent, an action has an uncertain outcome, human review is needed, the run was canceled or cleanup failed.

Check `GET /api/capabilities` for `maxContinuations: 2`. Set `input.maxContinuations` on a chat request to authorize up to two further runs. The API defaults to two. Set zero to disable automatic continuation. SDK waitRun follows linked runs by default. Pass followContinuations: false to wait for only the specified run. The service checks current grants, device availability, checkpoint and conversation revision. It commits the completed turn and the next job atomically, without jumping an existing queue. Each turn inherits the timeout, recording, model and image settings and observes the screen again.

Follow `result.continuedBy` to the accepted child. Never post a duplicate. SDK callers can use `waitRun(id, { followContinuations: true })`. Cancel the root to stop the current linked run. Disconnecting a client does not cancel the task.

`stable` indicates that the observations before and after the screenshot passed the stability check. On the HarmonyOS home screen, the comparison ignores rotating, noninteractive hands inside the clock icon. It still checks the icon's position and other controls. Returned bounds and pre-dispatch target checks use the original coordinates.

A capture with `blockedReason` is read-only. Disable ordinary actions even when it has a stable `observationId` until a new capture allows them. Use `screenState` and `availableSkills` to determine whether to offer screen preparation. Submit `kind: "step"` with only `{"step":{"action":"ensureDeviceReady"}}` in `input`. The service checks the current state again before dispatch. Refresh the capture after preparation.

For a still image, coordinate taps and swipes require an `observationId` from this service. After acquiring the device lock, the service checks the foreground window, target region, orientation, and observation age. Failed checks return `STALE_OBSERVATION` and prevent dispatch. If Android controls change during screenshot capture, the result may include `gestureObservationId`. A tap or swipe can submit it as `observationId`, and the service checks the control trees on both sides of the screenshot along with the live target immediately before dispatch. When only a small carousel changes on HarmonyOS or Android, the result may include `backObservationId`. Submit it as `observationId` only for system Back (`{"action":"back"}` without a selector). The service checks the page again before dispatch. Text entry, targeted Back, and standalone acknowledgment still require a stable observation. Set `reconcilePendingActions` on a capture request to confirm the window and display dimensions and acknowledge older pending actions against the current state in the same capture. Each image artifact has its own ID, so you can refer to a specific video frame even when the control tree stays the same. [Observation capture](../src/perception/capture.ts) · [Action validation](../src/execution/executor.ts)

Single-step and conversation runs with `preview` can return the controls and observation ID from the final capture in `frame`. Download the corresponding PNG from the run's screenshot artifacts. In Douyin, closing the comments panel returns `commentPanelClosed` and the actual pixel coordinates as `tapPoint` after verification. If the panel stays open, the run returns `failed`. Taps based on a stale preview are canceled before dispatch and return a fresh capture.

The example uses `Authorization: Bearer <token>`, `Content-Type: application/json`, and `Idempotency-Key: <key>`. Its `waitFor` label matches the text on a Chinese-language phone.

```json
{
  "deviceId": "a8038141-136d-4d60-ad1b-a9cf255e3cc7",
  "kind": "step",
  "input": {
    "step": { "action": "waitFor", "label": "蓝牙", "timeoutMs": 5000 }
  }
}
```

Run summaries include `id`, `deviceId`, `kind`, `status`, timestamps, and `lastEventId`. Run details also include `result`, `reason`, `cleanupError`, and artifact references. `reason` is a stable, machine-readable error code. Endpoint request errors use `application/problem+json` with the extension field `code`. A malformed request returns `400`. An action that fails semantic validation returns `422`, and a busy device or idempotency conflict returns `409`. Looking up an accepted run returns `200` even if that run failed. [HTTP 202](https://www.rfc-editor.org/rfc/rfc9110.html#section-15.3.3) · [Problem Details](https://www.rfc-editor.org/rfc/rfc9457.html#section-3)

### Draft and use a skill

1. With `guides:write` and `runs:submit`, post the following body to `/api/guides/learn`. The optional `modelProfile` selects a configured model. A goal can contain up to 500 characters and a recording can contain 1–1,000 actions. The service sends a limited, filtered summary to the model. It returns `{"markdown":"…"}` without creating a run, operating a device or saving a skill.
2. Review the [SKILL.md](skills.md) content. To save it, send `{"markdown":"…"}` to `POST /api/guides`. The response includes a UUID, version 1 and an ETag. Saving, replacing and deleting require `guides:write`. For replacement or deletion use the current ETag in `If-Match`. Replacing increments the version.
3. List or read skills with `guides:read`. For an explicit reference, set `input.guideRef` to `{"id":"<UUID>","version":1}` in a `kind: "chat"` request with a message. Use the current revision. A stale version returns `412 GUIDE_VERSION_MISMATCH`. An incompatible phone returns `422 GUIDE_PLATFORM_MISMATCH`.

```json
{
  "goal": "Check whether Bluetooth is on without changing the setting",
  "language": "en",
  "recording": {
    "platform": "android",
    "steps": [
      {"action": "launchApp", "app": "settings"},
      {"action": "check", "label": "Bluetooth", "reading": {"checked": true}}
    ]
  }
}
```

For ordinary chat without an explicit reference, a single clear match can supply guidance. Without `guides:read`, automatic matching is skipped. The model checks the current screen and selects individual actions. Reading a guide never dispatches a phone operation.

## Scheduling, cancellation, and recovery

```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> running
    queued --> cancelled
    queued --> failed
    running --> succeeded
    running --> cancelling
    running --> failed
    cancelling --> cancelled
    cancelling --> failed
```

1. **Submission.** In one short SQLite transaction, the service looks up the existing run by caller subject and `Idempotency-Key`, validates the request digest and current permissions, checks the conversation context, and writes the run and its first event. Repeating the same key and request returns the original run. Reusing the key with a different request returns `409 IDEMPOTENCY_CONFLICT`. The service checks the existing mapping before comparing the current conversation version.
2. **Scheduling.** The service dequeues runs for each device in submission order. For `reject`, one transaction checks and reserves the immediate slot, preventing simultaneous submissions from bypassing `DEVICE_BUSY`. At dequeue time the service checks deadlines, permissions, connection status, and available driver ports. A queue timeout ends the run as `failed` with `QUEUE_TIMEOUT`. A cross-process lock covers opening the session, dispatching operations, and closing the session. If an action outcome is unknown, capture and diagnostics remain available while further writes pause.
3. **Cancellation and timeouts.** A queued run can be canceled immediately. A started run moves to `cancelling` and uses an `AbortSignal` to stop dispatching further operations. A user cancellation normally ends with `cancelled` and `CANCELLED`. A run timeout normally ends with `failed` and `RUN_TIMEOUT`. When a chat produces a timeout report, the service preserves `failed`, `TIME_BUDGET` and any verified progress. If an operation may already have been sent, the service waits for acknowledgment and cleanup. When it still cannot confirm the receipt, it records `failed` with `ACTION_OUTCOME_UNKNOWN` and keeps the pending review flag. An accepted run continues if the HTTP or SSE client disconnects. The service commits the terminal state after freeing the device resources.
4. **Recovery.** On restart, the service can dispatch unclaimed queued runs whose deadlines remain valid. It marks claimed runs as `failed` with `RUN_INTERRUPTED`. If it finds an unconfirmed action, it uses `ACTION_OUTCOME_UNKNOWN` and retains the record. Agent tasks, chats and single-step actions that were in progress require a new run to continue. The acknowledgment endpoint requires a fresh observation from the same device and records the reviewer and outcome for audit. The caller submits the next run when ready.
5. **Shutdown.** The service stops accepting submissions, cooperatively cancels started runs, and waits for device sessions to close before shutting down managed Appium and forwarding. It marks sessions still open at the shutdown deadline for recovery. On restart, it cleans up remaining sessions it can verify it owns before accepting new operations for their devices. [Action journal](../src/devices/session.ts)

When an Android read fails and discovery confirms the original connection is gone, the run reports `DEVICE_OFFLINE`. An uncertain write still takes precedence as `ACTION_OUTCOME_UNKNOWN`. The service retries cleanup only for sessions it owns, with the retry interval increasing to 60 seconds. A disconnected device reports `offline`. Once connected, a device still awaiting cleanup reports `driver_unavailable` with `DEVICE_SESSION_CLOSE_FAILED`. Submit `diagnose` to retry immediately. Confirmed cleanup clears the restriction and preserves historical receipts.

### Screen recording

Only record authorized content. The whole display is captured, including notifications and overlays. Keep the player in front and the screen awake in one orientation. Check a short sample first. Content protection can produce black video or silent audio even in a valid MP4.

| Endpoint | Behavior |
| --- | --- |
| `POST /api/recordings` | Start on the current screen with an `Idempotency-Key` and a body such as `{"deviceId":"<uuid>","mode":"live","durationSeconds":7200,"segmentSeconds":600,"reconnectAttempts":3}`. Identical retries return the same ID. |
| `GET /api/recordings?deviceId=<uuid>` | List up to 100 accessible recordings, newest first. |
| `GET /api/recordings/{id}` | Read `status`, `stopReason`, available files and any failure `reason`. |
| `POST /api/recordings/{id}/stop` | Stop early. Repeated calls return the terminal record. |
| `GET /api/recordings/{id}/file` | Stream a completed single MP4. For multiple files use `?part=1`, then each subsequent index in `parts`. Expired files return `410`. |

To navigate first, set `input.screenRecording` on `chat` or `agent` to the same options without `deviceId`. Omitting `startPolicy` retains capture after the last successful round (`after_success`). Use `before_task` for timed capture inside the device session. It seals the file on success, failure, timeout, cancellation or the duration limit. Automatic continuations use the remaining seconds and produce separate files. Inspect each run’s `result.screenRecording` even on failure. Revocation, safety checks or missing frames can prevent publication. Use `on_target` for video/live chat navigation to a verified player and `immediate` for direct recording commands. For background capture the following applies. Use `result.screenRecording.id` to follow it separately. A successful run confirms startup. The recording can continue after the CLI and Desktop exit. The duration limit of 1–14,400 seconds covers the entire recording, including transitions and reconnection delays.

For a single request through local saving, use the CLI with a new output path.

```text
omu task --device <uuid> --message "打开微信视频号，静音录制第一条视频，自动裁剪并保存" --output <new.mp4> --json
```

The CLI submits a `chat` run to `POST /api/runs`, waits for the recording to complete and downloads the file. The local Android route checks the WeChat screen, Discover entry and Recommended tab before recording the first video. It requires a signed-in Simplified Chinese WeChat session. The token also needs `conversations:write`. Omitting `--output` saves to `~/Videos/OpenMobileUse/` on Windows or `~/Movies/OpenMobileUse/` on macOS, on the CLI host.

For one video, omit the duration. Use `--record-mode video --allow-silent` or `{"mode":"video","detectLoop":true,"audio":true,"allowSilent":true}`. A 1800-second safety limit applies. Request audio only with permission. A silent fallback reports `audio=false` and `audioFallback`. For a hidden Channels timeline, pause mid-video to expose the thumb before “录制当前视频”. After starting capture, the service checks two views, rewinds and compares moving frames to find the returning intro. On verification failure, check `parts` and fetch the available source with `?part=1`. Report it as unverified. Navigation can fail before the recording starts.

With structured options, set `{"mode":"video","durationSeconds":1800,"audio":false,"autoCrop":true}` for a silent, automatically cropped video. Only video mode supports `autoCrop` (CLI `--record-mode video --auto-crop`). During `processing`, keep polling the recording. On completion, `parts[].crop` reports output `width` and `height` in pixels and the retained source interval `startMs` to `endMs`. The service includes FFmpeg and FFprobe. Set `OMU_FFMPEG_PATH` to override the encoder. To apply a new build on an idle desktop-managed host, run `npm --prefix desktop start -- --reload-build` as described in [Desktop](desktop.md#reload-the-local-service-from-source).

| Mode | Options and stop conditions |
| --- | --- |
| `timed` (default) | Runs until the deadline or manual stop, even after playback ends. Optional `segmentSeconds` (10–3600) splits at the next video key frame. |
| `video` | Saves each video separately. `count` is 1–20, default 1. `fromStart` defaults to true and may seek or replay. Set it to false to start at the current position. The service checks playback time, loops or end markers and verifies a distinct item before recording the next one. Chat in `observe` mode requires `fromStart: false` and `count: 1`. |
| `live` | Checks the live status and repeated end markers. `segmentSeconds` defaults to 600 (10–3600). `reconnectAttempts` defaults to 3 (0–5). On a dropped connection, resumption requires matching app and stream identity. Check `reconnects` for possible gaps. |

Direct chat examples include “record the screen for 30 seconds”, “record the next 3 videos” and “record the current live stream until it ends”. Use “screen recording status”, “list screen recordings” or “stop screen recording” to manage them. These commands work without a model. Video commands without a duration allow 30 minutes per requested item, capped at four hours for the batch. Live commands without a duration allow four hours. Available controls and local text recognition vary by player. A batch follows the current feed. Set `sameAuthor: true` to require a matching native author label for each item. An absent or different label stops the batch. Check account identity and publication order separately.

Check `completedVideos` against the requested count and `stopReason` for `videoEnded`, `liveEnded`, `manual` or `duration`. If a monitored recording reaches its limit without a confirmed end, it fails with `RECORDING_END_UNVERIFIED`. Download published parts through each `parts[].downloadUrl` even while recording or after a failure. A restart interrupts active recordings and removes unfinished files. Published files retain their individual sizes and durations and expire per `screenshotRetentionMs` (24 hours by default).

Android uses bundled scrcpy on Windows or macOS. The API requests device audio by default on Android, redirecting it from the phone speaker. This requires Android 11+. Set `audio: false` on older devices. HarmonyOS and iPhone support video only and default to silent recording. HarmonyOS prefers HOScrcpy H.264 and can fall back to HDC screenshots. An iPhone needs WebDriverAgent on a macOS host. Image streams require FFmpeg with `libx264` in the service's `PATH` or at the absolute path in `OMU_FFMPEG_PATH`.

On some Android devices, WeChat Channels exposes only a countdown and no native playback controls. In the portrait recommendation feed the service can verify the progress bar and caption across several frames. Seeking requires a moving indicator, matching caption and stable bar geometry. A countdown, a still frame or a single reset to zero cannot establish completion. Screen recordings may include the seek gesture and a short replay while the service verifies the loop.

All endpoints require `devices:read`, `runs:submit`, `runs:read` and `artifacts:read` for the device. Only the owner and administrators can access the recordings. One capture can be active per device. Monitored recordings and all iPhone captures hold the device session. See the [CLI examples](cli.md#screen-recording-mp4).

### Events and live previews

The device preview requires `devices:read`, `runs:submit`, `runs:read` and `artifacts:read` for the selected device. The service checks the live grant and device route while streaming. A non-admin viewer cannot watch another subject's active run. Each device accepts up to four viewers. Additional viewers use independent images so that one phone only needs one video encoder.

The `application/vnd.omu.preview` stream carries binary records with a one-byte type and four-byte big-endian payload length (up to 16 MiB). Type 0 is an empty heartbeat, 1 a JPEG, 2 a PNG, 3 a key frame with SPS/PPS and 4 a delta frame. Both video types use H.264 Annex B access units. A viewer can receive images after video if the encoder fails. The stream creates no observations, run events or artifacts. The `X-OMU-Preview` response header identifies the current stream.

For direct manual control, request the video stream with `X-OMU-Touch: 1` and a token with `devices:control`. Zero-length records 5 and 6 indicate that native touch became available or unavailable. Count only types 1–4 as frames. For each contact, post `down`, then zero or more `move` events and one `up` or `cancel` to the touch endpoint. Use the same preview ID, token, device and `gestureId` throughout a contact. Increase `sequence` across all contacts on a stream and send the displayed frame number, decoded dimensions and normalized coordinates with each event.

To discover clipboard support, also request `X-OMU-Clipboard: 1`. Empty record 7 indicates both touch and clipboard are ready. Record 5 then means touch only and 6 disables both. Send `id`, `frame`, `width`, `height` and the next shared `sequence` to the clipboard endpoint with `action: "copy"` or `action: "paste"`. Copy returns `text` from the phone clipboard after requesting Copy. The previous text may remain if the app ignores the key. Paste requires `text` (1–262130 UTF-8 bytes), replaces the phone clipboard and returns `{}` on dispatch.

When the preview response includes `X-OMU-Keyboard: 1` and record 7 arrives, use the same preview reference and the next `sequence` at the keyboard endpoint. Use `action: "type"` with `text` for committed text up to 300 UTF-8 bytes without control characters. Non-ASCII text replaces the phone clipboard and requests Paste. Use `action: "key"` with an editing `key` from the OpenAPI list.

The clipboard and keyboard endpoints create no runs or recordings. During a [skill demonstration](desktop.md#demonstrate-on-the-phone-preview), the workbench groups typing and pastes into local `input` steps after the service confirms dispatch. It removes the entered text before submitting the summary to `/api/guides/learn`. These actions stay out of chat recordings.

Native input gives a human operator direct control of the screen. Grant this permission only to trusted operators. The service checks authorization, the stream and device lock, outstanding reviews and known blocked states. This path skips per-event control-tree capture. Each contact takes one lock and expires after 30 seconds. Disconnecting ends the contact. A successful response means the transport accepted an event. Check the picture for the result and never retry uncertain input automatically. Optionally include `conversationId` and the current `conversationETag` on `down` with `conversations:write`. The release response reports the recording revision or a recording error.

When native touch is unavailable or for system Back, send a separate `step` run using the same device and token. Set `input.livePreview` to `{"id":"<X-OMU-Preview>","frame":12,"width":540,"height":960}` using the displayed frame’s sequence number and decoded dimensions. Count picture records starting at one. Use normalized coordinates, omit `observationId`, keep `preview` off and use `onBusy: "reject"`. A focused text input can be sent separately using the current native editor.

To include a manual `step` run in a demonstration, set `input.recordSkill` to `true`. Omit conversation fields and use `onBusy: "reject"`. This also enables long presses on the live preview. In addition to run submission, the token needs the preview permissions `devices:read`, `runs:read` and `artifacts:read`.

On success, read `result.skillStep` from `GET /api/runs/{id}` within 60 seconds. The optional `skillLaunch` suggests a direct launch, and `skillList` identifies actions on the same list. Use these cues when summarizing a demonstration for learning. These transient fields expire on restart. Normal status, idempotency and explicitly requested captures retain their usual lifetimes. If the receipt is missing, check the phone before any further action.

On Android streams opened with `X-OMU-Touch: 1` and `devices:control`, the built-in driver can dispatch live gestures and system Back directly over ADB, including on `images=true` streams. It scales coordinates to the phone’s primary display and skips control-tree and screenshot comparisons. A receipt with `result.directInput: true` confirms dispatch. Check the phone for the outcome. Visual mode still disables direct keyboard and clipboard transfers.

The service verifies the stream, device route and permissions and acquires the device lock for each action. Without direct control, it also checks frame freshness, screen geometry, lock state and the current target. The last frame on a static screen stays valid until superseded. Captures and gestures using Appium can reuse the connection for up to 45 seconds of inactivity on the same stream. Confirmed steps use the existing recording format.

Each run has a persistent, increasing event sequence. Event types include `run.status`, `run.progress`, `step.result`, `message.completed`, and `artifact.available`. States and their associated events commit together. The SSE event `id` is its sequence number, and the run details return `lastEventId`. Clients can resume from that cursor and deduplicate by sequence number.

SSE uses `Last-Event-ID`. JSON queries use `after` and `limit`. The service replays events from the persisted cursor and then streams new events. It may send duplicates between replay and live delivery to avoid gaps. When history has expired, it returns `410 EVENT_CURSOR_EXPIRED` with a URL to query the run. Heartbeats use SSE comments, and the stream closes after sending the terminal state. A Bearer token client needs a streaming HTTP client that can send request headers. Fetch PNG files through their artifact URLs. Events contain metadata and references. [SSE and Last-Event-ID](https://html.spec.whatwg.org/multipage/server-sent-events.html#the-last-event-id-header)

## Data ownership

The service is the sole writer for runs, conversations and saved skills. The workbench reads conversation history and confirmed steps through the API. The service uses a local SQLite database on the host and stores artifacts in service-managed subdirectories. Database transactions update local state. Device and model I/O run outside those transactions.

The workbench can learn from confirmed conversation actions. An unsaved draft remains separate from the account’s skill library. The caller controls any exported `SKILL.md` files.

| Data | Storage rules |
| --- | --- |
| Devices and connection routes | Stable device IDs, driver identifiers, capabilities, last discovery time, and conflict status. |
| Runs, events, and idempotency keys | Preserve request snapshots, state, results, event sequence numbers, and submission mappings. Each state change commits together with its event. |
| Conversations | Bind each conversation to a device and allow one active append run at a time. An append from chat or single-step recording is assigned a turn. The service checks `conversationETag` before appending, then writes the turn, any user message, the run record, and the idempotency key in one transaction. |
| Skills | SQLite stores the current `SKILL.md` body and metadata by account. Each edit replaces that revision. Deleting a skill leaves its source recordings intact. |
| Confirmed actions and artifacts | The recording callback must commit before the next action. Recordings include confirmed steps that were written successfully. Write failures return `RECORDING_WRITE_FAILED` and preserve earlier confirmed actions. For binaries, the service writes a temporary file, publishes it atomically, then inserts the artifact record. Restart removes temporary and orphaned files that have no artifact record. |
| Credentials | Revocable API tokens belong to subjects, and the service stores their digests. The host loads model credentials separately from its credential store or process environment. |

The conversation recording endpoint returns `{platform, steps}` for learning. It collects confirmed actions in submission order through the requested turn. The service keeps the recording with the conversation until deletion. By default, runs and their idempotency records are kept for 30 days, events for 7 days, screenshots for 24 hours, and coordinate observation IDs for 60 seconds. Runs also form a per-device ring buffer. Each device keeps only its newest `runHistoryLimit` runs, 256 by default. Active runs and runs holding an open device session are never evicted. After a run is evicted, its conversation still keeps the recorded turns, replies and outcomes. Run details return `404` and the workbench shows them as expired. Set `runRetentionMs`, `eventRetentionMs`, `screenshotRetentionMs`, `observationTtlMs`, and `runHistoryLimit` through the `OMU_API_LIMITS` JSON value. Accepted queue entries and unconfirmed action receipts remain until resolved. Expired artifacts return `410 ARTIFACT_EXPIRED`.

## Access and deployment

- A manually started service listens on `127.0.0.1:18765` by default. The workbench uses an available local port when starting the service automatically. A local HTTP service publishes connection details in its state directory, and the workbench and CLI verify the instance through the process identifier returned by `/healthz`. The connection record contains only the address and process identifier.
- Local and remote requests use the same Bearer authentication. Host administrators manage local tokens with `omu auth token create` and `omu auth token revoke` and assign device scope and permissions for reading devices, submitting or canceling runs, managing skills and conversations, reading artifacts, and diagnostics. Tokens for the same subject each have their own permissions. In local automatic mode, the workbench issues a token and stores it in the system credential store. After revocation, subsequent requests are rejected, queued runs undergo another permission check, and started runs are asked to cancel before their next action.
- Remote clients use an explicitly enabled HTTPS endpoint. Appium, HDC, and device bridges stay on the host. Cross-origin browser requests are limited to configured origins. Send tokens in request headers. Screenshot, recording, and conversation responses use `Cache-Control: no-store`. Access checks include device scope and resource ownership. Unauthorized requests disclose no resource metadata.
- Model profiles are configured on the server. Requests use `modelProfile` to select an authorized profile. `useImages` defaults to off and is subject to host policy. Permissions protect raw screenshots, inputs, conversations, and layouts. Logs contain only the request ID, subject, operation, result, error code, and duration. Device bridge subprocesses receive only toolchain settings in their environment. [Model configuration](../src/ai/models/chat.ts)
- The workbench can start `omu serve` and leave it running independently. Alternatively, run it in the foreground or under system management. On macOS, use a LaunchAgent for a signed-in user with device and signing permissions. On Windows, use a background task for a user with the required toolchain permissions. To start without a signed-in user, use a dedicated service account and verify device authorization and signing under that account. Complete SDK installation consent, driver signing, and device authorization on the host.
- Standalone distribution includes the Node service, offline OCR resources, and the Appium and mobile driver runtime dependencies for managed mode. When configured for external Appium, the service probes that instance. Diagnostics report local components and the running driver versions separately. [Build and dependencies](../package.json)

## Acceptance criteria

From the repository root, install dependencies with `npm ci` and `npm --prefix desktop ci`. Run `npm test` for the service build and regression suite. Run `npm run smoke` for a desktop build, bilingual CLI checks, local OCR and hidden Electron window interactions with the real preload and simulated IPC. Run hardware acceptance separately on Windows and macOS.

| Scenario | Passing condition |
| --- | --- |
| Standalone operation | Build separately on Windows and macOS. Close Electron, then discover devices, capture screenshots, perform actions, chat and reference a skill over HTTP. Record each host's results separately. |
| Cross-host skills | Review and export `SKILL.md` on one host and import it on the other. Use the skill in chat on a compatible phone and check that the model adapts to different starting screens. |
| Concurrency and idempotency | When CLI, workbench, and HTTP request the same physical device simultaneously, exactly one obtains a session. Reusing a submission key produces no duplicate dispatch. Different devices run in parallel within driver port capacity. |
| Cancellation and restart | Canceling a queued run performs no action. Canceling during dispatch keeps the lock until cleanup. Simulating a service crash leaves the restarted service awaiting review, with a dispatch count of one. |
| Observations and events | Stale captures, observations from another device, and coordinate actions against another window are rejected. SSE disconnects, reconnects, and expired history yield stable responses. |
| Storage and permissions | Stale skill references are rejected. Concurrent conversation appends are rejected. A low-privilege token cannot download artifacts or operate other devices. |
| OpenAPI | The contract validates successfully. Tests use the same contract for routes, requests, success responses, and error responses. Every supported run kind has end-to-end coverage. |
