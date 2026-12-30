# Open Mobile Use 独立服务与 HTTP API 设计

[English](../api-design.md) · 简体中文

Open Mobile Use 由运行在设备宿主上的 `omu serve` 统一管理手机连接、运行、对话、技能和产物。Desktop、CLI 和外部程序通过同一套 HTTP API 操作设备。关闭 Desktop 或退出 CLI 后，服务继续工作。Windows 和 macOS 使用同一个服务程序及接口契约，具体设备能力由宿主环境决定。

## 运行架构

```mermaid
flowchart LR
    desktop[Desktop] --> http[HTTP API]
    cli[CLI] --> http
    external[外部程序] --> http
    http --> service[设备与运行服务]
    service --> storage[SQLite 与产物目录]
    service --> core[动作 对话 指引与 Agent 核心]
    core --> drivers[HDC 与 Appium]
    drivers --> devices[手机与模拟器]
```

| 边界 | 职责 |
| --- | --- |
| `src/api/server.ts`、`src/api/routes/`、`src/api/contract.ts` | 监听、鉴权、请求校验、状态码、响应、SSE、OpenAPI。通过服务层发起设备运行。 |
| `src/service/runs/service.ts`、`src/service/scheduler/scheduler.ts`、`src/service/devices/registry.ts` | 受理运行，按物理设备串行调度，校验连接身份并响应取消。 |
| `src/storage/run-store.ts`、`src/storage/api-data.ts`、`src/storage/artifact-store.ts` | 在 SQLite 中保存运行、事件、对话和示范，管理文件发布、过期与清理。 |
| `src/execution/executor.ts`、`src/execution/step-model.ts` | 对话、手动操作和 Agent 任务共用写入前检查、控件定位和动作执行。 |
| `src/skills/` | 将设备技能绑定到驱动会话，判断屏幕状态。 |
| `src/guides/`、`src/storage/guides.ts` | 校验或提炼 SKILL.md，按账号存储当前版本，并为对话匹配指引。 |
| `src/ai/conversation/conversation.ts`、`src/ai/conversation/dispatch.ts` | 向模型提供当前画面和操作回执，校验并执行模型选择的工具调用。 |
| `src/service/devices/drivers.ts` | 在服务进程下管理设备适配器、Appium 生命周期和会话端口。 |
| 现有核心 | 复用 `compileCommandStep`、`executeRound`、`runConversation`、`captureView` 和诊断探针。保持与 HTTP、Electron 和存储无关。 |
| Desktop 与 CLI | Desktop 保留 IPC 作为界面与主进程之间的桥，主进程调用 HTTP。CLI 的设备命令也调用 HTTP。`omu serve` 从 CLI 进入守护进程入口。 |

每台接手机的宿主运行一个服务实例。启动时持有宿主级锁，设备操作都经过同一调度器。沿用本机设备锁作为底层保护。现有 `doctor` 内部也会获取设备锁，提取可在既有会话中执行的诊断探针，防止同一次运行重复加锁。诊断可对已登记但离线的设备运行，探针执行完即返回结果，由 `controllable` 表达设备是否可用。 [设备锁](../../src/devices/session.ts) · [现有诊断](../../src/devices/doctor.ts) · [现有工作台会话](../../desktop/main/workbench/workbench.mjs)

## 设备与驱动

- 服务为每个物理设备分配持久 `deviceId`。驱动标识和 USB、网络等连接信息存在设备注册表内。只有经过驱动或管理员确认的身份才合并。无法确认两条通路是否属于同一设备时，登记一条可操作的通路，其他通路显示冲突。设备标识随连接通路切换保持稳定。
- Windows 支持 Android 和鸿蒙。macOS 支持 Android、鸿蒙和满足 Xcode、WDA 签名要求的 iPhone。服务按平台独立检查依赖。一个平台的工具缺失只影响该平台，状态由设备和能力接口返回。SDK、Java、HDC、Xcode 和签名路径由宿主服务账户配置。 [设备接入](setup.md)
- Appium 由服务监督。默认托管模式使用服务分配的本机端口，只回收由服务启动的进程。外置模式连接管理员配置的本机 Appium，服务管理自己创建的会话。鸿蒙直接用 HDC。为活跃 Appium 会话预留 Android `systemPort`、iOS `wdaLocalPort` 和实际使用的其他转发端口，无冲突资源后才启动。故障或取消后确认关闭再释放资源。 [服务驱动管理](../../src/service/devices/drivers.ts) · [驱动会话](../../src/devices/appium/webdriver.ts)
- 同一物理设备任意时刻只有一个运行可以打开操作会话。不同设备在各自驱动资源可用时并行。只读预览在空闲时和任务执行期间都可以保持连接，无需另开操作会话。

## HTTP 契约

业务路径统一用 `/api`。服务从同一份 OpenAPI 3.1.2 契约提供 `/openapi.json`，构建和测试按这份契约校验请求、响应、鉴权和错误。 [OpenAPI 契约（英文）](../openapi.yaml) · [OpenAPI 3.1.2](https://spec.openapis.org/oas/v3.1.2.html)

| 方法与路径 | 契约 |
| --- | --- |
| `GET /healthz`、`GET /readyz` | 进程存活、服务能否接单。驱动依赖和各平台状态另由能力接口报告。 |
| `GET /openapi.json` | 返回服务的 OpenAPI 契约。 |
| `GET /api/capabilities` | 平台、驱动、模型、运行种类、有效限制，以及 `version`、`buildId`、`protocolVersion` 和 `desktopManaged`。 |
| `POST /api/local/stop-if-idle` | 仅限工作台托管的本机回环服务。要求全设备管理令牌、`desktop-local` 主体和匹配的 `X-OMU-Instance`。除只读预览流外，有其他请求或未结束任务时返回 `409`，允许停止时返回 `204`。 |
| `GET /api/devices`、`GET /api/devices/{deviceId}` | 获得授权范围内的设备、通路、可用性和当前占用。列表可传 `refresh=true` 刷新发现。 |
| `GET /api/anti-idle`、`PUT /api/anti-idle` | 服务能力包含 `antiIdle: true` 时，使用 `devices:read` 读取全局亮屏设置和授权设备的状态。写入还需要 `devices:control`。具备全设备权限时可提交 `{"mode":"on"}` 或 `{"mode":"off"}` 设置全局开关。带上 `deviceId` 单独设置 Android 或鸿蒙手机，用 `"mode":"inherit"` 恢复跟随全局。 |
| `GET /api/devices/{deviceId}/preview` | 持续读取画面，断开后停止。响应头包含实时操作所需的连接标识。不支持 H.264 解码的客户端可传 `images=true`。 |
| `POST /api/devices/{deviceId}/preview/touch` | 向已就绪的原生控制通道发送触摸事件。除预览权限外还需 `devices:control`。 |
| `POST /api/devices/{deviceId}/preview/clipboard` | 在 Android 实时画面中复制或粘贴纯文本。除预览权限外还需 `devices:control` 和 `devices:clipboard`。 |
| `POST /api/devices/{deviceId}/preview/keyboard` | 向 Android 发送电脑输入法确认的文字或编辑键。与剪贴板接口共用权限和序号。 |
| `GET /api/devices/{deviceId}/pending-actions` | 查询尚待核对的已派发动作。 |
| `POST /api/devices/{deviceId}/pending-actions/{actionId}/ack` | 持有设备锁，核验该次动作之后的同设备观测记录，并保存核对结果。 |
| `GET /api/tasks`、`GET /api/tasks/{taskId}` | 列出或读取可运行的注册 Agent 任务。 |
| `POST /api/runs` | 受理运行。事务提交后返回 `202`、运行摘要和 `Location`。 |
| `GET /api/runs`、`GET /api/runs/{runId}` | 按设备和状态列历史，或读取单次运行的状态、结果、失败步骤、事件游标和产物。 |
| `POST /api/runs/{runId}/cancel` | 停止后续操作。正在取消时返回 `202`，已进入终态时返回 `200` 和当前运行。 |
| `GET /api/runs/{runId}/events` | 使用 `Accept: text/event-stream` 订阅事件，或读取分页 JSON 事件。 |
| `GET /api/runs/{runId}/artifacts/{artifactId}` | 下载该运行的 PNG、布局 或其他登记产物。 |
| `GET`、`POST /api/guides` | 列出当前账号的[技能摘要](skills.md)，或保存审阅后的指引。 |
| `GET`、`PUT`、`DELETE /api/guides/{guideId}` | 读取当前技能及 Markdown 正文、替换或删除技能。 |
| `POST /api/guides/learn` | 调用已配置的模型，根据目标和示范提炼技能草稿。 |
| `GET`、`POST /api/conversations` | 列出对话，或为空对话指定设备和标题。 |
| `GET`、`PATCH`、`DELETE /api/conversations/{conversationId}` | 查询、改标题或删除对话。设备绑定在创建时确定。 |
| `GET /api/conversations/{conversationId}/turns` | 从最新一轮开始分页返回对话。轮次保留用户消息、回复、状态、原因和结束时间。仅手动录制的步骤不占对话列表行。 |
| `GET /api/conversations/{conversationId}/messages` | 按消息顺序查询。用户回复通过新建 `chat` 运行提交。 |
| `GET /api/conversations/{conversationId}/recording` | 获取供学习使用的已确认操作。用 `throughTurn` 指定截止轮次，默认取到最近已完成的轮次。 |

资源 ID 由服务分配。列表用不透明 `cursor` 和 `limit`。历史按创建时间倒序，时间相同时按 ID 排序。消息和事件按序号正序。`PATCH`、`PUT` 和 `DELETE` 使用资源详情返回的强 `ETag` 与 `If-Match`，缺失时返回 `428`，不匹配时返回 `412`。`conversationETag` 来自对话详情。活跃对话的改名和删除返回 `409`。 [HTTP 条件请求](https://www.rfc-editor.org/rfc/rfc9110.html#section-13.1.1) · [HTTP 428](https://www.rfc-editor.org/rfc/rfc6585.html#section-3)

运行列表支持 `activeOnly=true`。会话轮次摘要的保留时间与会话一致。运行详情清理后仍可查看原状态，旧数据库无法恢复的字段留空。

### 运行请求和结果

Android 原生树不可用且页面持续变化时，只有同一窗口连续通过安全核验，采集才可降级为 `stable: false` 的只读帧。此帧不会签发手势、返回或核对凭据。对话只采用连续两帧里可复核的稳定文字，保存和完成前再次检查。微博访客首页的“发现”仅在明确请求、同一安全窗口内固定底栏和相邻文字反复核验后才可点击。拒绝在变化的信息流内容上猜点。

滚动采集时，`evidence[].afterAction` 区分操作前后保存的记录。仅看到新文字可以说明内容变化。若要求验证实际滚动距离，需要同一列表里的多行唯一文字锚点在前后视图中有一致位移。缺少重叠内容、方向切换、发生重排或跨轮恢复时，不将手势长度换算为已浏览屏数。

对话的 `result.tokenUsage` 和 Agent 每轮的 `result.rounds[i].tokenUsage` 提供模型服务商实际报告的输入、输出和可选缓存计数。只有同时收到有效的 `promptTokens` 和 `completionTokens` 才计入 `reportedCalls`。若该值小于 `modelCalls`，计数只覆盖部分请求。缺失的用量不会补零。参见[任务评测](task-eval.md)。

`POST /api/runs` 用 `kind` 决定 `input` 的结构。共同字段为 `deviceId`、`kind`、`input`，以及可选的 `onBusy`、`startWithinMs`、`timeoutMs` 和 `preview`。`onBusy` 默认 `reject`。`queue` 表示允许等待，此时需要给出最长等待时间 `startWithinMs`。需要已有画面观测的单步动作使用 `reject`。`timeoutMs` 从会话开始准备时计时，由服务限制上限。`preview` 默认为 `false`，开启后可收到 PNG 产物事件。

| `kind` | 输入 | 主要结果 |
| --- | --- | --- |
| `capture` | `includeLayout?`、`includeRefs?`、`includeIcons?` | `observedAt`、前台应用、截图和控件坐标系各自的尺寸、方向、控件、稳定性、可操作时的 `observationId`、PNG 产物。启用 `includeIcons` 后返回 `iconStatus` 和本地图标候选 `icons`。原始布局需要诊断权限。 |
| `diagnose` | 空对象 | 工具链、`probes`、`controllable` 和待确认动作摘要。 |
| `step` | `step`、`observationId?`、`livePreview?`、`recordSkill?`、`conversationId?`、`conversationETag?` | 操作结果和核验。可选择返回临时录制步骤或将动作加入指定对话的录制。 |
| `chat` | `message`、`conversationId?`、`conversationETag?`、`modelProfile?`、`useImages?`、`record?`、`guideRef?` | `conversationId`、轮次、`answer`、`replyRequested`、可选的 `autoContinuable`、`modelCalls` 和已确认动作数 `confirmedStepCount`。省略对话 ID 时创建新对话。模型参考技能时，结果中的 `guideRef` 包含 ID、版本和名称。 |
| `agent` | `taskId` 或现有 `task` 文件正文二选一。可传 `modelProfile`、`useImages`、`repeat`。 | 每轮含检查点证据、失败原因、`decisions`、`modelCalls`、`durationMs` 和 `missing`。 |
| `replay` | `recording` 为审阅过的 `{schemaVersion: 1, platform, steps}` 或录制下载接口的原格式。 | `completedSteps` 为已完成步骤数。不使用模型，不排队，不自动重试。 |

`chat.input.constraints.mode` 可选 `observe`（只看当前屏幕）、`read`（允许导航，禁止编辑和已识别的写入）或 `operate`（按请求操作）。可用 `forbiddenEffects` 数组禁止 `send`、`publish`、`submit`、`delete`、`order`、`pay`、`transfer`。显式限制只会收紧模型判断的范围，在同一任务的断点恢复中继续生效。需要输入搜索词时使用 `operate` 并按需排除外部操作。

`input.maxModelCalls` 取值 1 到 10000，优先于服务默认值（未配置时为 256 次）。启动前可将 `OMU_API_LIMITS` 设为 `{"defaultMaxModelCalls":2000}`。额度在受理时确定，原轮与自动续跑共用。用完返回 `MODEL_CALL_BUDGET`，连续模型错误达到重试上限时停止。`result.modelUsage` 按 `intent`、`planning`、`perception`、`review` 统计调用尝试，`retries` 是其中的传输层重试数。验收默认与规划共用 128,000 字节的输入上限。证据过大时分批校验，再核对整体验收条件。无法完整核验时不报成功。

`replay` 需要目标设备的 `runs:submit`。录制以临时输入传给执行器，运行表只保存空输入和幂等摘要。原对话录制按原规则保留。重放前先校验所有步骤，执行时校验平台、应用、目标和已录制的状态。`completedSteps` 只说明步骤通过，需在录制中加入 `check` 或 `waitFor` 来验证预期终态。详见[录制与重放](cli.md#录制与重放)。

运行详情因数量上限淘汰后，服务仍按 `runRetentionMs` 保存幂等摘要。同键同请求返回 `409 IDEMPOTENCY_RESULT_EXPIRED`，详情包含原运行 ID，不再操作手机。仍在续跑时，父运行保留供查询与取消。服务重启时，默认写请求即便尚未领取也会以 `RUN_INTERRUPTED` 结束。只有显式排队且仍在开始期限内的写请求才能恢复。

Android 的 `diagnose`、`capture` 或 `step` 结果中，`visualFallback: true` 表示本次使用截图代替缺失的控件树。采集结果的 `controls` 为空，不能据此判定控件已消失。使用有效的 `observationId` 和归一化坐标发送点击或滑动，服务会复核窗口身份和截图内容。操作后如有 `frame`，以该帧的模式为准。

对话的答复在 `result.answer` 中。模型可以直接根据画面回答，也可以先记录个别条目。`result.items` 和 `result.partialItems` 是可选字段，即使消息指定了列表或条数，也应检查这些字段是否存在。

模型用 `finish` 或 `finish_visual` 收尾时，先检查运行状态，再读 `result.completion`。`method: direct` 表示在动作回执和当前画面校验后采用执行模型的判断。模型要求复核，或已有计划、跨页记录、工作笔记时，完整完成的声明还会经过同一模型的独立只读复核，标记为 `method: review`。

复核接收原始目标、候选答复、当前观察和已核实的记录，以及服务记录的计划事件、重规划次数、动作计数和最近 24 个动作的摘要。动作派发仅说明执行过程，不能单独证明结果。复核不能操作手机。首次输出上限为 4096 tokens，遇到输出截断时只用相同证据重试一次，上限为 8192 tokens。`run.progress` 会报告 `REVIEW_TRUNCATED_RETRY`。两次调用都受可用上下文和原任务时限约束，并计入 `modelCalls`。

证据中可选的 `pageLabel` 是连续两次读取一致的标题或顶部文字，只用于辅助判断页面归属。`afterAction` 表示采集前已记录的动作数。同一应用和页面标签下，若新读数包含原记录的全部字段，且只有一条匹配记录，服务沿用证据 ID 并补齐属性。冲突字段或不同页面标签的记录分开保留。

复核模型还需单独判断答复是否包含用户要求的内容和格式。仅保存了数据或说明“已采集”不能代替交付结果。若证据已经充分，重新规划时应优先用现有证据组织答案，避免重复操作手机。

| `completion.state` | 调用方处理 |
| --- | --- |
| `complete` | 运行状态为 `succeeded` 时可读取最终答复和可选的 `items`。 |
| `partial` | `failed` 和 `GOAL_INCOMPLETE` 表示仍有要求未满足。保留 `partialItems`，查看 `missing` 和答复。 |
| `unverified` | `failed` 和 `GOAL_UNVERIFIED` 表示证据或复核结果不足。先核对实际状态，避免重复执行。 |

涉及写入的对话任务可在 `result.completion.criteria` 中按请求顺序返回最多 8 项验收结果。逐项读取验收条件 `condition` 和核实结果 `verified`，同类操作也要分开检查。可选字段 `afterAction` 指向对应的派发动作序号，从 1 开始。`source` 表示证据来自原生控件、OCR 或图像。旧版分类模型可能省略验收条件，服务仍会校验动作回执。

| `level` | 该目标的证据 |
| --- | --- |
| 省略 | 尚无证据。 |
| `L1` | 已派发动作。 |
| `L2` | 页面出现相关变化。 |
| `L3` | 操作前后的画面表明应用内已出现预期结果。例如，新增己方消息可证明客户端已显示该消息，无法单凭这一点确认送达。 |
| `L4` | 应用提供了与该操作对应的明确业务回执。 |

`minimum` 表示验收所需的最低证据等级。发送消息（`send`）和其他状态变更（`state`）至少要求 `L3`。转账、支付、下单、删除、发布和提交要求 `L4`。收到 `ACTION_NOT_VERIFIED` 时，保留已核实的结果，先核对手机。不要因为缺少回执就自动重试写入。

`result.evidence` 中每条记录有本任务内的 ID、应用、观察时间和来自原生控件或 OCR 的字段。`completion.cited` 引用这些 ID。复核模型给出所需条数 `expected` 时，服务会按首字段规范化去重后检查引用数量。模型工作笔记和旧断点中的自由文本不能用作引用。语义和条数由模型判断，同名条目可能需要人工核对。用户交接、提前中止、旧版记录和本地指令可能没有 `completion`，始终以运行状态和原因码为准。

原生控件字段带有 `truncated: true` 时，服务只保存了原文开头，无法据此判断原文结尾。旧版响应可能不含该标记。

要用 API 获取搜索结果的前 N 个名称，可向 `POST /api/runs` 发送以下请求。将示例设备 ID 换成 `GET /api/devices` 返回的目标 ID，并提供 Bearer 令牌和 `Idempotency-Key` 请求头。

```json
{
  "deviceId": "ed1dfe34-816b-4e44-a281-0d79fbe0663a",
  "kind": "chat",
  "input": {
    "message": "打开大众点评，搜索羊肉粉，滚动屏幕获取前5个结果的店铺名称，返回 JSON 列表。",
    "record": false
  }
}
```

在 `input.message` 中说明完整任务，包括筛选条件、顺序和输出格式。首次决策时模型就能看到原始指令和当前画面。上下文空间允许时，模型可用 `plan_goal` 列出目标、验收条件和策略，也可以直接执行简单任务。计划仅供后续决策参考，不能授权操作或证明完成。已制定计划的任务在报告成功前会再次复核。

当模型仅完成部分要求或复核发现证据不足时，服务可以在同一个 `chat` 运行中调用只读的 `replan_goal`。模型根据原始目标、当前证据和缺口选择调整策略、停止或请求用户介入。采纳新策略后，服务重新观察手机，由模型选择下一步动作，随后按原目标复核。对于指定的不同记录数量，调整计划不能降低已确定的最低要求。

`run.progress` 事件的 `data.status` 可为 `planned` 或 `replanned`。可选的 `result.replans` 表示已采纳的调整次数，初次制定计划不计入。计划和次数随断点恢复，最多采纳三次调整。页面和已核实记录均未变化时，服务不会在同一轮连续重新规划。模型调用共用时间预算并计入 `modelCalls`。操作结果未明、存在待核对的写入或模型复核响应无效时，不自动追加动作。新任务不等待用户回复，无法自主处理时返回失败原因。

轮询 `GET /api/runs/{runId}` 至终态，检查状态和 `result.answer`。上例中，调用方可以把答复解析为 JSON，在使用前校验数组、元素类型和条数。若可读的名称少于五个，模型也可能在答复中说明缺项。

模型调用、执行和重试共用本轮剩余时间，最长 10 分钟。API 省略 `timeoutMs` 时使用服务默认值，初始为 5 分钟。Desktop 请求 10 分钟或服务允许的上限，取较小值。可通过 `GET /api/capabilities` 查看 `limits.defaultTimeoutMs` 和 `limits.maximumTimeoutMs`。遇到临时网络故障、模型输出不完整或页面尚未稳定时，服务会在本轮内重试。`result.modelCalls` 包含恢复和重试的调用次数。取消、权限不足或需要人工核对的操作会中止自动重试。

若时间用完仍未完成，服务可返回 `failed` 和 `TIME_BUDGET`。从旧版采集断点继续时，模型会收到原始指令和已保存的条目作为参考。服务不会自动重放旧采集计划。

主动重试已结束的任务时，用原 `conversationId`、最新 `conversationETag` 和 `message: "继续"` 新建一次 `chat` 运行。期间的手动步骤不会覆盖可恢复进度。如果之前的动作需要核对，请查看手机并明确说明余下的任务。详见[任务验收、权限和接管](architecture.md#任务验收权限和接管)。

仅当 `chat` 运行以 `failed` 和 `TIME_BUDGET` 结束，且 `result.replyRequested` 为 `false`、`result.autoContinuable` 为 `true` 时，服务才可按请求额度自动续跑。服务只在保存了可安全恢复的检查点后才返回此标记。若标记缺失、动作结果不确定、需要人工核对、运行已取消或清理失败，服务将停止自动续跑。

服务通过 `GET /api/capabilities` 返回 `maxContinuations: 2`。提交 chat 时在 input 中设置 `maxContinuations`（默认 2，设为 0 可禁用续跑）。SDK 的 waitRun 默认跟随续跑，传入 followContinuations: false 可只等待指定轮次。每次续跑都重新校验权限、设备、断点以及对话版本，在同一事务中保存原轮结果和下一轮任务，不会插队。每轮沿用超时、录制、模型和识图选项，重新读取页面。

`result.continuedBy` 指向已受理的下一轮运行。客户端只需读取该运行，切勿重复提交。SDK 可使用 `waitRun(id, { followContinuations: true })`。向初始 ID 的取消接口发送请求时，服务会沿关联取消当前一轮。客户端断开不影响服务续跑。

`stable` 表示截图前后两次观察通过了稳定性检查。鸿蒙桌面的时钟图标会随时间更新。比较时，服务忽略图标内部不可交互的指针图层转动，仍检查图标本身的位置和其他控件。返回的控件边界和动作执行前的目标校验都使用原始坐标。

截图结果中的 `blockedReason` 表示画面可读但操作受限。即使持有稳定的 `observationId` 也应停用常规操作，直到取得允许操作的新画面。可根据 `screenState` 和 `availableSkills` 判断是否提供准备设备的入口。提交 `kind: "step"`，`input` 只传 `{"step":{"action":"ensureDeviceReady"}}`。服务会在派发前重新核对当前状态。准备完成后重新采集画面。

基于静态截图的坐标点击和滑动必须带本服务采集的 `observationId`。服务在拿到设备锁后比对前台窗口、目标区域、方向和观测有效期，失败返回 `STALE_OBSERVATION` 并停止派发。安卓截图前后控件有变化时，结果可提供 `gestureObservationId`。点击和滑动可将它作为 `observationId` 提交，服务会同时核对截图两侧的控件树及执行前的实时目标。鸿蒙或安卓截图时若仅有小型轮播内容变化，结果可提供 `backObservationId`。仅系统返回（不带控件选择器的 `{"action":"back"}`）可将它作为 `observationId` 提交，服务会在执行前重新核对页面。独立核对、指定控件的返回和输入仍需稳定观测。采集请求可带 `reconcilePendingActions`，服务在同一次采集中确认窗口和显示尺寸后，将较早的待核对操作登记为接受当前状态。图片产物有独立 ID，使视频等控件树不变的画面也能定位到具体帧。 [观察采集](../../src/perception/capture.ts) · [现有动作校验](../../src/execution/executor.ts)

带 `preview` 的单步和对话运行可以在结果的 `frame` 中返回最终采集的控件和观测标识，对应 PNG 通过该运行的截图产物下载。抖音关闭评论经核对后才返回 `commentPanelClosed` 和实际像素落点 `tapPoint`。面板仍在时返回 `failed`，旧预览的点击在派发前取消并返回新画面。

提交示例使用 `Authorization: Bearer <token>`、`Content-Type: application/json` 和 `Idempotency-Key: <key>`。

```json
{
  "deviceId": "a8038141-136d-4d60-ad1b-a9cf255e3cc7",
  "kind": "step",
  "input": {
    "step": { "action": "waitFor", "label": "蓝牙", "timeoutMs": 5000 }
  }
}
```

运行摘要包含 `id`、`deviceId`、`kind`、`status`、时间和 `lastEventId`。运行详情另含 `result`、`reason`、`cleanupError` 及产物引用。`reason` 是稳定的机器可读错误码。属于某个端点请求的错误用 `application/problem+json`，扩展字段 `code` 与现有错误码对应。请求结构错误为 `400`，动作语义校验失败为 `422`，忙碌或幂等冲突为 `409`。已经受理的运行即使失败，查询该运行仍返回 `200`。 [HTTP 202](https://www.rfc-editor.org/rfc/rfc9110.html#section-15.3.3) · [Problem Details](https://www.rfc-editor.org/rfc/rfc9457.html#section-3)

### 提炼和引用技能

1. 使用具备 `guides:write` 和 `runs:submit` 权限的令牌，将下方请求体发给 `POST /api/guides/learn`。可选的 `modelProfile` 指定已配置的模型。目标最多 500 个字符，录制包含 1 至 1000 个动作。服务将筛选、限长后的摘要交给模型，返回 `{"markdown":"…"}`。此过程不创建运行、不操作设备、不保存技能。
2. 审阅 [SKILL.md](skills.md) 正文。用 `POST /api/guides` 提交 `{"markdown":"…"}` 保存，响应包含 UUID、版本 1 和 ETag。新建、替换和删除均需 `guides:write`。替换或删除时在 `If-Match` 中携带当前 ETag。替换后版本递增。
3. 列出或读取技能需要 `guides:read`。明确指定技能时，提交 `kind: "chat"`，在消息之外传入 `input.guideRef`，值为 `{"id":"<UUID>","version":1}`。请使用当前版本。旧版本返回 `412 GUIDE_VERSION_MISMATCH`，手机平台不兼容返回 `422 GUIDE_PLATFORM_MISMATCH`。

```json
{
  "goal": "查看蓝牙是否开启，不修改设置",
  "language": "zh-CN",
  "recording": {
    "platform": "android",
    "steps": [
      {"action": "launchApp", "app": "settings"},
      {"action": "check", "label": "蓝牙", "reading": {"checked": true}}
    ]
  }
}
```

普通对话未指定技能时，服务可自动匹配一份明确相关的指引。没有 `guides:read` 权限则跳过自动匹配。模型根据当前画面选择单步工具，读取指引本身不会触发手机操作。

## 调度、取消与故障恢复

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

1. **受理。** 在一个短 SQLite 事务内按调用主体和 `Idempotency-Key` 查询原运行，校验请求摘要和当前权限，检查对话上下文，写入运行与首个事件。相同键和请求返回原运行。相同键、不同请求返回 `409 IDEMPOTENCY_CONFLICT`。重复请求先查已有映射，再判断对话是否已更新。
2. **调度。** 同设备的队列按受理顺序出队。`reject` 使用同一事务检查并预留即时运行名额，避免并发受理绕过 `DEVICE_BUSY`。后台出队时检查期限、权限、设备连接及可用驱动端口。排队超时以 `failed` 和 `QUEUE_TIMEOUT` 结束。跨进程锁覆盖会话创建、实际调度及关闭。运行结果未知的设备先允许采集和诊断，暂停后续写操作。
3. **取消与超时。** 排队中的运行可直接取消。已开始的运行改为 `cancelling`，通过 `AbortSignal` 停止后续调度。主动取消通常以 `cancelled` 和 `CANCELLED` 结束。运行超时通常以 `failed` 和 `RUN_TIMEOUT` 结束。若对话已生成超时报告，服务会保留 `failed`、`TIME_BUDGET` 和已核实的进度。设备动作可能已经发出，须等回执和清理。回执仍无法确认时，以 `failed` 和 `ACTION_OUTCOME_UNKNOWN` 结算，保留待核对标记。客户端断开 HTTP 或 SSE 连接时，已受理运行继续执行。设备资源释放后才提交终态。
4. **恢复。** 重启可继续派发未被领取、仍在有效期内的排队运行。已领取的运行以 `failed` 和 `RUN_INTERRUPTED` 结算。发现待确认动作时使用 `ACTION_OUTCOME_UNKNOWN` 并保留记录。运行中的 Agent 任务、聊天和单步动作不会自动续跑。确认接口要求核对同一设备的新观测，将处理人和结果写入审计。需要操作时由调用方发起新的运行。
5. **关闭。** 服务先停止受理，协作取消已开始运行，等待设备会话关闭后回收自管 Appium 和转发。超出关闭期限的会话标记为待恢复。重启先清理服务能够确认拥有的遗留会话，再允许设备进入可运行状态。 [现有动作流水](../../src/devices/session.ts)

如果 Android 读取失败且重新扫描确认原连接已断开，运行会报告 `DEVICE_OFFLINE`。已派发但结果不明的动作仍按 `ACTION_OUTCOME_UNKNOWN` 处理。会话关闭失败后，服务仅针对自己持有的会话重试清理，重试间隔逐步延长至 60 秒。手机离线时设备状态为 `offline`。重新上线后若清理仍未完成，状态为 `driver_unavailable`，错误码为 `DEVICE_SESSION_CLOSE_FAILED`。提交 `diagnose` 可立即重试。确认会话已关闭后自动解除该项限制，历史回执保持不变。

### 屏幕录制

只录制已获授权的内容。录屏会包含通知、评论和浮层。请保持亮屏、方向不变，并将播放器留在前台。先试录一小段检查画面和声音。受保护的区域可能出现黑屏或静音，即使 MP4 文件可正常播放。

| 接口 | 行为 |
| --- | --- |
| `POST /api/recordings` | 从当前屏幕开始录制。携带 `Idempotency-Key` 和请求体，例如 `{"deviceId":"<uuid>","mode":"live","durationSeconds":7200,"segmentSeconds":600,"reconnectAttempts":3}`。相同键和参数的重试返回原录屏 ID。 |
| `GET /api/recordings?deviceId=<uuid>` | 按时间倒序列出最多 100 条可见记录。 |
| `GET /api/recordings/{id}` | 查询 `status`、停止条件 `stopReason`、可用文件和失败原因 `reason`。 |
| `POST /api/recordings/{id}/stop` | 提前停止。重复停止已结束的录屏会返回原记录。 |
| `GET /api/recordings/{id}/file` | 下载已完成的单个 MP4。多文件录屏按 `parts` 中的序号逐个下载，从 `?part=1` 开始。已过期返回 `410`。 |

如需先导航，在 `chat` 或 `agent` 的 `input.screenRecording` 中传入相同参数，省略 `deviceId`。省略 `startPolicy` 时沿用最后一轮成功后启动的行为（`after_success`）。`before_task` 适用于 timed，在设备会话就绪后、执行任务前开始，任务结束、失败、取消、超时或达到录制上限时封装已录内容。自动续执行按轮生成文件并扣减剩余秒数。检查每轮的 `result.screenRecording`，包括失败轮次。授权丢失、安全拦截或未收到有效帧时可能没有可交付文件。`on_target` 用于 chat 的 video/live，核对目标播放器后录制。`immediate` 仅用于直接录屏命令。以下说明适用于后台录屏。任务成功只表示已启动，需用 `result.screenRecording.id` 单独查询最终结果。关闭 CLI 或工作台后仍能继续录制。`durationSeconds` 为 1–14400 秒，限制整次录制的总时长，包含换片和重连等待。

如需一条命令完成导航、录制、裁剪和本地保存，请指定一个新的输出文件。

```text
omu task --device <uuid> --message "打开微信视频号，静音录制第一条视频，自动裁剪并保存" --output <new.mp4> --json
```

CLI 向 `POST /api/runs` 提交 `chat` 运行，等待录屏完成后下载成片。Android 本地导航会先核验微信页面、「发现」入口和「推荐」标签，再录制第一条视频。手机需已登录简体中文微信，令牌还需 `conversations:write` 权限。省略 `--output` 时，文件保存在运行 CLI 的电脑上，Windows 默认目录为 `~/Videos/OpenMobileUse/`，macOS 为 `~/Movies/OpenMobileUse/`。

录制单条视频可省略时长。用 `--record-mode video --allow-silent`，或传入 `{"mode":"video","detectLoop":true,"audio":true,"allowSilent":true}`。服务保留 1800 秒安全上限。仅在明确授权时请求声音。降级后 `audio=false` 并返回 `audioFallback`。微信视频号隐藏进度条时，可在目标视频播放中段暂停，露出滑块，发送“录制当前视频”。服务在录制后复核滑块并回到开头，比较连续画面判断片头重现。若核验失败，检查 `parts` 并用 `?part=1` 取回已有原片，不能据此宣称完整。录制前的导航失败没有该视频的录像。

结构化参数可用 `{"mode":"video","durationSeconds":1800,"audio":false,"autoCrop":true}` 请求静音录制和自动裁剪。仅视频模式支持 `autoCrop`，对应 CLI 的 `--record-mode video --auto-crop`。状态为 `processing` 时继续查询。完成后，`parts[].crop` 的 `width`、`height` 为成片宽高（像素），`startMs`、`endMs` 为保留片段在原录像中的起止时间（毫秒）。服务构建内置 FFmpeg 与 FFprobe，支持通过 `OMU_FFMPEG_PATH` 指定其他版本。工作台托管的本机服务空闲时，可用 `npm --prefix desktop start -- --reload-build` [加载最新构建](desktop.md#从源码重载本机服务)。

| 模式 | 参数和停止条件 |
| --- | --- |
| `timed`（默认） | 到时或手动停止，视频播完不会提前停止。可用 `segmentSeconds`（10–3600 秒）在达到指定时长后的下一个视频关键帧处切分。 |
| `video` | 每条视频单独保存。`count` 为 1–20，默认 1。`fromStart` 默认开启，可能拖动播放进度或重播，设为 `false` 则从当前位置开始。服务根据播放时间、循环回到开头或结束提示判断是否播完，核实换片后才录下一条。对话 `observe` 模式要求 `fromStart: false` 且 `count: 1`。 |
| `live` | 检查直播状态，多次确认下播提示后停止。`segmentSeconds` 默认 600 秒（10–3600 秒），`reconnectAttempts` 默认 3 次（0–5 次）。断线后须核实应用和直播身份一致才能继续。若 `reconnects` 大于零，录制可能有缺口。 |

对话可直接使用「静音录屏 30 秒」「连续录制 3 条视频」「录制当前直播直到主播下播」，并用「录屏状态」「录屏列表」「停止录屏」管理录像。这些指令无需模型。未指定时长的短视频指令按每条 30 分钟计算总上限，整批最多 4 小时。未指定时长的直播指令上限为 4 小时。播放器可用控件和文字识别效果会影响核验。批量录制按当前播放列表换片。可用 `sameAuthor: true` 要求下一条作品的原生作者名与首条一致，缺失或不匹配时会停止。作者同名或推荐流改变排序时，仍需核对账号和发布时间。

请核对 `completedVideos` 是否达到所需条数，并检查 `stopReason` 是 `videoEnded`、`liveEnded`、`manual` 还是 `duration`。自动监测模式达到时限仍未核实播完或下播时，返回 `failed` 和 `RECORDING_END_UNVERIFIED`。已保存的分段可通过 `parts[].downloadUrl` 下载，录制中或失败后也可用。服务重启会中断录制并清理未完成的文件。各分段保留独立的时长和大小，按 `screenshotRetentionMs` 过期，默认保留 24 小时。

Android 在 Windows 和 macOS 上使用内置 scrcpy，默认要求设备内部声音，需 Android 11 及以上。录音转发期间手机外放暂停。较旧的 Android 请设置 `audio: false`。鸿蒙和 iPhone 仅支持画面，API 默认关闭声音。鸿蒙优先使用 HOScrcpy 的 H.264 视频，不可用时可回退至 HDC 截图。iPhone 需在 macOS 宿主上使用 WebDriverAgent。图像流编码需要带 `libx264` 的 FFmpeg，默认使用内置版本。

微信视频号在部分 Android 手机上只显示倒计时，不提供原生播放控件。在竖屏推荐页，服务可以通过多帧画面的进度条和标题区域核验当前视频。只有进度前移、标题和进度条位置一致时，才会尝试拖回开头。倒计时、静止画面或单独一次进度归零都不足以证明播完。屏幕录制可能包含拖动过程和识别循环所需的少量重播画面。

接口需目标设备的 `devices:read`、`runs:submit`、`runs:read` 和 `artifacts:read` 权限。仅创建主体或管理员能访问录像。同设备只允许一条活跃录屏。自动监测模式和所有 iPhone 录屏会占用设备操作会话。参见 [CLI 录屏示例](cli.md#屏幕录像mp4)。

### 事件和实时画面

预览需要目标设备的 `devices:read`、`runs:submit`、`runs:read` 和 `artifacts:read` 权限。服务在传输期间持续核对令牌和设备通路。非管理员无法观看其他主体正在执行的任务。每台设备最多同时支持四个观看者。后续观看者使用独立图片，避免重复占用手机的视频编码器。

`application/vnd.omu.preview` 二进制流每条记录由 1 字节类型、4 字节大端长度和最多 16 MiB 的内容组成。类型 0 为空心跳，1 为 JPEG，2 为 PNG，3 为含 SPS/PPS 的关键帧，4 为差分帧。两种视频帧均采用 H.264 Annex B 格式，一个记录承载一个访问单元。编码器不可用时，视频流可转为连续图片。预览不会产生观测凭据、运行事件或产物。响应头 `X-OMU-Preview` 标识本次连接。

原生手动操作需要带有 `devices:control` 权限的令牌，请求视频时附上 `X-OMU-Touch: 1`。零长度的类型 5 和 6 分别表示原生触控就绪或不可用。只有类型 1 至 4 计入帧序号。每次触摸向 touch 接口依次提交 `down`、零到多个 `move` 和一次 `up` 或 `cancel`。同一次触摸使用相同的预览标识、令牌、设备和 `gestureId`，同一预览内的 `sequence` 跨手势递增。每次均提供当前显示帧的序号、解码宽高和归一化坐标。

要获知剪贴板是否可用，请在请求视频时同时附上 `X-OMU-Clipboard: 1`。零长度记录 7 表示触控和剪贴板均就绪，此时类型 5 表示仅触控可用，6 表示两者均不可用。向 clipboard 接口发送 `id`、`frame`、`width`、`height`、与触控共用的下一个 `sequence` 以及 `action: "copy"` 或 `action: "paste"`。复制会请求手机执行复制，再返回剪贴板中的 `text`。应用忽略复制键时可能返回原有内容。粘贴需附上 `text`（1 至 262130 个 UTF-8 字节），会覆盖手机剪贴板，派发后返回 `{}`。

预览响应头含 `X-OMU-Keyboard: 1` 且收到记录 7 后，可向 keyboard 接口提交相同的预览引用和下一个 `sequence`。使用 `action: "type"` 和 `text` 提交输入法已确认的文字，每次最多 300 个 UTF-8 字节，不含控制字符。非 ASCII 文字会覆盖手机剪贴板并请求粘贴。使用 `action: "key"` 和 `key` 发送编辑键，可选值见 OpenAPI。

剪贴板和键盘接口本身不会生成运行或录制步骤。仅在[录制技能示范](desktop.md#在投屏上演示)时，工作台才会把已确认派发的键入和粘贴文字合并为本地 `input` 步骤。向 `/api/guides/learn` 提交摘要前，工作台会过滤输入原文。对话录制不收录这些操作。

原生通道允许用户直接操作手机，只应向可信操作者授权。服务检查权限、连接、设备锁、待核对操作和已知的受限状态，省去每次触摸前的控件树采集。按下至抬起共用一把设备锁，断开或超过 30 秒会结束触摸。接口成功表示控制通道已接受事件，实际效果请查看画面，结果不明时请勿自动重发。有 `conversations:write` 权限时可在 `down` 中附上 `conversationId` 和当前 `conversationETag`，抬起时会返回录制版本或录制错误。

原生触摸通道不可用或执行系统返回时，使用同一设备和令牌单独提交 `step` 运行。将 `input.livePreview` 设为 `{"id":"<X-OMU-Preview>","frame":12,"width":540,"height":960}`，填入实际显示帧的序号和解码宽高。只计画面帧，序号从 1 起算。使用归一化坐标，省略 `observationId`，保持 `preview` 关闭并使用 `onBusy: "reject"`。文字输入可单独提交，由服务核对当前聚焦的原生输入框。

要将手动提交的 `step` 运行加入示范，请将 `input.recordSkill` 设为 `true`，不传对话字段，使用 `onBusy: "reject"`。此模式也支持在实时预览上长按。除提交运行的权限外，令牌还需具备预览权限 `devices:read`、`runs:read` 和 `artifacts:read`。

成功后在 60 秒内从 `GET /api/runs/{id}` 读取 `result.skillStep`。可选的 `skillLaunch` 提供直接启动应用的建议，`skillList` 用于判断是否在同一列表中操作。可用这些线索整理供模型学习的示范。服务重启会清除临时回执。运行状态、幂等摘要及显式请求的截图按原规则保留。回执缺失时先核对手机，避免重复执行。

在启用 `X-OMU-Touch: 1` 且具有 `devices:control` 权限的 Android 预览中，内置驱动可直接通过 ADB 派发实时手势和系统返回，包括 `images=true` 的预览。服务按手机主屏尺寸换算坐标，跳过控件树和截图比对。`result.directInput: true` 表示已直接派发，实际效果以手机画面为准。视觉模式仍停用键盘和剪贴板直传。

服务检查连接、设备通路和权限，每次操作都会单独获取设备锁。未启用直控时，服务还会核对帧时效、屏幕尺寸比例、锁屏状态和当前操作目标。静止画面的最后一帧在新帧到达前持续有效。使用 Appium 的采集或操作可在同一预览内复用连接，最多保留 45 秒空闲时间。确认的步骤沿用现有录制格式。

每个运行有持久、递增的事件序号。事件至少包括 `run.status`、`run.progress`、`step.result`、`message.completed`、`artifact.available`。状态及关联事件在同一事务提交。SSE 事件 `id` 为该序号，`GET` 运行详情返回 `lastEventId`。客户端可以从该游标接续，并以序号去重。

SSE 使用 `Last-Event-ID`，JSON 查询用 `after` 和 `limit`。服务按持久游标补发后继续读取新事件，补发与实时连接之间允许重复，避免丢事件。历史已清理时返回 `410 EVENT_CURSOR_EXPIRED` 和运行查询地址。心跳使用 SSE 注释，终态事件发送后关闭。Bearer 客户端使用支持请求头的流式 HTTP 客户端。PNG 通过产物 URL 读取，事件只发元数据和引用。 [SSE 与 Last-Event-ID](https://html.spec.whatwg.org/multipage/server-sent-events.html#the-last-event-id-header)

## 数据所有权

API 服务是运行、对话和已保存技能的唯一写入者。工作台通过接口读取对话历史和已确认的步骤。服务使用宿主本地的 SQLite 数据库，产物由服务管理的子目录保存。数据库事务只处理本地状态，设备和模型 I/O 在事务外执行。

工作台可以从对话中已确认的动作提炼技能。未保存的草稿不会加入账号的技能库，导出的 `SKILL.md` 文件由调用方保存。

| 数据 | 存储规则 |
| --- | --- |
| 设备和通路 | 稳定设备 ID、驱动标识、能力、最后发现时间及冲突状态。 |
| 运行、事件和幂等键 | 保存请求快照、状态、结果、事件序号和受理映射。每次状态变更和事件同事务提交。 |
| 对话 | 绑定设备。每个对话一次只接受一个活跃的追加运行。底层为每次对话或单步录制追加分配轮次。追加前检查 `conversationETag`，轮次、用户消息（如有）、运行记录与幂等键同事务写入。 |
| 技能 | SQLite 按账号保存当前 `SKILL.md` 正文及元数据。每次编辑都会替换当前版本，删除技能会保留原始录制。 |
| 已确认动作和产物 | 记录回调提交成功后再继续下一个动作。录制只包含已确认且已写入的步骤。写入失败以 `RECORDING_WRITE_FAILED` 报告，保留此前已确认的动作。二进制文件先写临时文件并原子发布，再提交其产物记录。重启后清理没有产物记录的临时和孤立文件。 |
| 凭据 | 按主体管理可撤销的 API 令牌，服务端保存令牌摘要。模型凭据单独交由宿主的凭据存储或进程环境加载。 |

对话录制接口返回供学习使用的 `{platform, steps}`，按提交顺序收集截至指定轮次的已确认操作。录制与对话一同保留至删除。默认运行与其幂等记录保留 30 天，事件 7 天，截图 24 小时，坐标观测 ID 60 秒。运行记录同时按设备组成环形队列。每台设备只保留最新的 `runHistoryLimit` 条运行，默认 256 条。活跃中的运行和仍持有设备会话的运行不会被淘汰。运行被淘汰后，对话仍保留已记录的轮次、回复和结果。运行详情返回 `404`，工作台显示详情已过期。通过 `OMU_API_LIMITS` JSON 中的 `runRetentionMs`、`eventRetentionMs`、`screenshotRetentionMs`、`observationTtlMs` 和 `runHistoryLimit` 调整。受理的队列项和未核对的回执问题保留到处理完成。已过期产物返回 `410 ARTIFACT_EXPIRED`。

## 访问权限与部署

- 手动启动的服务默认监听 `127.0.0.1:18765`。工作台自动启动时使用可用的本机端口。本机 HTTP 服务在状态目录发布连接信息，工作台和 CLI 用 `/healthz` 的进程标识核实实例。连接信息仅包含地址和进程标识。
- 本机和远程请求使用同一套 Bearer 鉴权。宿主管理员通过 `omu auth token create` 和 `omu auth token revoke` 管理本地令牌，分配设备范围及读取设备、提交和取消运行、管理技能与对话、读取产物、诊断等权限。同一主体下的多个令牌遵循各自权限。工作台自动为本机模式签发令牌，并通过系统凭据存储保存。令牌撤销后拒绝后续请求，排队运行重新校验权限，已开始的运行在下一次动作前请求取消。
- 对其他机器开放时由显式启用的 HTTPS 入口提供服务。Appium、HDC 及设备桥接留在宿主内部。浏览器跨域访问按配置允许具体来源。令牌只放在请求头，截图、录制和对话响应使用 `Cache-Control: no-store`。资源访问同时检查设备范围和资源归属，越权请求不返回资源元数据。
- 模型配置在服务端声明。请求通过 `modelProfile` 选择获准配置，`useImages` 默认关闭，并受宿主策略约束。原始截图、输入、对话及布局属于受权限保护的内容，日志只记录请求 ID、主体、操作、结果、错误码和耗时。设备桥接子进程的环境只传递工具链配置。 [现有模型配置](../../src/ai/models/chat.ts)
- `omu serve` 可以由工作台启动并独立于工作台继续运行，也可以前台运行或交给系统管理。macOS 使用有设备与签名权限的登录用户 LaunchAgent。Windows 使用有相应工具链权限的用户后台任务。需要在无人登录时启动的部署应使用专用服务账户，并在该账户下验证设备授权和签名。SDK 安装确认、驱动签名和设备授权在宿主完成。
- 独立分发包含 Node 服务、离线 OCR 资源，以及托管模式所需的 Appium 和移动驱动运行依赖。服务按配置探测外置 Appium，诊断分别报告本地组件和运行中的驱动版本。 [当前构建与依赖](../../package.json)

## 验收

在仓库根目录执行 `npm ci` 和 `npm --prefix desktop ci` 安装依赖。`npm test` 构建服务并运行回归测试，`npm run smoke` 还会构建桌面组件，验证双语 CLI、本机 OCR、Electron 预加载和隐藏窗口中的交互。冒烟测试通过模拟 IPC 提供画面，避免接触已连接的手机。请在 Windows 和 macOS 上分别进行真机验收。

| 场景 | 通过条件 |
| --- | --- |
| 完全脱离 Desktop | Windows 与 macOS 各自构建、关闭 Electron，经 HTTP 发现设备、截图、操作、对话并引用技能。各实测结果单独记录。 |
| 跨主机技能 | 在一端审阅并导出 `SKILL.md`，另一端导入后在兼容设备的对话中引用，检查模型能否根据不同起始页面调整操作。 |
| 并发和幂等 | CLI、Desktop 和 HTTP 同时请求同一物理设备只有一方取得会话。同一提交键不会重复派发，不同设备按驱动端口容量并行。 |
| 取消和重启 | 排队取消不执行，派发中取消不提前释放锁。模拟服务崩溃，重启后停在待核对状态，派发计数保持为一。 |
| 观测和事件 | 过期画面、跨设备观测和不同窗口的坐标动作被拒绝。SSE 断线、重连与历史过期都有稳定响应。 |
| 存储和权限 | 旧版本技能引用会被拒绝，对话并发追加被拒绝，低权限令牌无法下载产物或操作其他设备。 |
| OpenAPI | 契约验证通过，测试用同一份契约验证路由、请求、成功响应和错误响应，所有受支持运行类型均有端到端用例。 |
