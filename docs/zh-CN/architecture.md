# 架构与目录约定

[English](../architecture.md) · 简体中文

CLI 和桌面工作台共用一套本机服务。以工作台上的单步动作为例，渲染层调用预加载桥，主进程通过 HTTP 提交请求。服务校验请求、按设备排队，在会话内执行动作并记录结果。CLI 从 HTTP 这一步接入。接口约定见 [API 设计](api-design.md)。

## 从哪里改起

| 变更 | 代码位置 | 分工 |
| --- | --- | --- |
| CLI 命令 | `src/cli.ts`、`src/cli/` | 保持 `dist/cli.js` 为启动入口。参数、帮助、运行跟踪和产物下载都放在 `cli/`。 |
| HTTP 接口 | `src/api/`、`docs/openapi.yaml` | `server.ts` 管理请求生命周期，`routes/` 按设备、运行、对话和技能分发。修改接口时同步契约和客户端。 |
| 运行管理 | `src/service/`、`src/storage/` | `runs/` 负责提交、会话、执行、采集和结果。设备注册与调度分别在 `devices/` 和 `scheduler/`。SQLite、历史查询和产物存储在 `storage/`。 |
| 手机能力 | `src/devices/`、`src/skills/` | Android、iOS、鸿蒙的驱动和屏幕实现跟随平台，Android 和 iOS 共用 `appium/` 协议层。设备能力在当前会话绑定到驱动，统一处理就绪、锁屏和系统弹窗。 |
| 动作与观察 | `src/execution/`、`src/perception/` | 前者校验动作、定位目标并执行，后者处理画面采集、布局、图像匹配和 OCR。 |
| 技能指引 | `src/guides/`、`src/storage/guides.ts` | 校验 SKILL.md，筛选示范内容，提炼与匹配指引，按账号保存当前版本。 |
| 对话和 Agent 任务 | `src/ai/`、`src/features/`、`src/automation/` | 模型、工具与对话在 `ai/`。蓝牙、搜索、视频逻辑在 `features/`。示范录制和 Agent 任务在 `automation/`。 |
| 主机和通用代码 | `src/host/`、`src/shared/`、`src/paths.ts` | 主机工具查找、通用校验、安装资源路径各自独立。 |
| 桌面工作台 | `desktop/main/`、`desktop/renderer/`、`desktop/build/` | 主进程负责窗口、IPC、本机服务、设置和主机配置。渲染层按对话、设备、技能和设置拆分。原生 OCR 构建和 macOS 打包在 `build/`。 |

新增平台能力时，先在 `src/devices/<平台>/` 实现驱动，再通过 `src/skills/registry.ts` 绑定。涉及手机写入的操作走执行器。从示范生成指引时请参考[技能指南](skills.md)。Agent 任务样例放在 `examples/tasks/`。

## Agent 如何完成一轮任务

[运行服务](../../src/service/runs/execution.ts) 管理设备会话，持久化对话、运行记录、事件和结果。每轮对话、蓝牙检查或自定义任务各自创建一个 [AgentTurn](../../src/ai/loop/turn.ts)，共用[模型协议](../../src/ai/loop/protocol.ts)和[上下文构建逻辑](../../src/ai/loop/context.ts)。

1. `AgentTurn` 分别统计模型调用次数（含重试）和返回的决策数。每次观察只允许调用一个工具，调用时按上下文裁剪后的工具列表和参数约束校验。
2. 具体业务模块复核设备状态，执行动作，验证结果并处理异常恢复。
3. 请求下一次决策前，调用方必须通过 `decision.commit(...)` 将本次观察、模型回复和工具回执成组写入历史。推理失败时，已提交的历史保持不变。

[对话模块](../../src/ai/conversation/context.ts) 将 `dialogue` 放在系统指令后的第一条用户消息里，然后依次附上本轮已提交的记录和最新观察。历史中不保留旧截图和技能正文。对于控件密集的画面，宿主端按已校验的引用保留相关证据。若最近一组交互也放不下，当前观察中的 `previousStep` 只保留工具名和执行结果，避免重用过期参数。

[模型适配器](../../src/ai/models/chat.ts) 在每次请求时按当前画面生成工具列表。只有对话请求将 `observationId` 声明为必填字符串，由本地严格核对当前观察 ID。其他动态枚举仍按本次观察裁剪。蓝牙和自定义任务发给模型的工具定义仍将 ID 限定为当前唯一取值。

### 动态页面与任务进展

Android 缺少控件树时，操作型对话使用[单帧决策](../../src/ai/conversation/perception.ts)。本机 OCR、图标识别和获准接收图片的模型共用一张已校验的截图。播放中的视频卡片也能点击。点击、滑动、返回或输入后，服务会在下一次观察前留出动画时间。普通点击和输入等待 500 毫秒，返回等待 700 毫秒，滑动等待 800 毫秒，搜索等待 1.5 秒，启动应用等待 2 秒。加载未结束时模型仍可选择等待。

[执行器](../../src/execution/executor.ts)按决策时的控件或坐标直接派发调试手势，不额外截图确认目标。支付、发送和删除按钮也走这条路径。如果模型决策期间页面移动，操作可能落在新出现的控件上。建议使用测试设备和测试账号。纯观察和读取任务保留原有行为。脚本重放及原子 API 的观察令牌仍受原有校验约束。

[进展检查](../../src/ai/conversation/progress.ts)会在工具不可用或等待过多时提示模型改道。通常在同一页面累计 6 次工具不可用，或 12 次决策仍无有效动作或新证据时，服务停止重试并返回已核实的部分结果。字幕变化和穿插等待不会重置计数。页面刚恢复交互时允许再判断一次。

对于本轮用户明确要求先导航再录制的复合任务，[录屏意图校验](../../src/service/recording/intent.ts)在已有意图分类中提取录制类型和原文目标。服务核对授权和参数，模型负责导航。模型根据播放页内容结束导航后，服务直接交给录制器，无需再次调用模型审批。录制器负责检测播放进度和结束位置，录制开始与文件完成是两个不同状态。

### LangChain 模型接入

对话、自动任务和技能学习共用 [LangChain 适配器](../../src/ai/models/langchain.ts)。桌面和 CLI 沿用原有模型配置。默认路径用 `@langchain/core` 的消息类型和 `Runnable` 绑定本轮工具，通过[现有传输层](../../src/ai/models/transport.ts)调用 Chat Completions 接口。传输层负责超时、重试和限流等待。工具的原始参数、调用顺序、DeepSeek 推理字段和回执 ID 会保留到下一轮。

嵌入服务的宿主还可以在创建 API 服务时传入已构造的 [LangChain 聊天模型](https://docs.langchain.com/oss/javascript/langchain/models)。假设 `model` 是一个 `BaseChatModel` 实例，`options` 是现有服务配置。

```ts
const service = await createApiServer({
  ...options,
  profiles: [{ id: 'assistant', allowsImages: false, config: { langChain: model, contextTokens: 32768 } }],
});
```

客户端选择 `modelProfile: 'assistant'`。模型实例由宿主代码提供，不能通过 HTTP 或环境变量传入。需要工具的任务要求模型实现 `bindTools`，返回带唯一 ID 的工具调用。宿主负责选择可信的模型、配置服务商重试和关闭额外回调。原生模型按每次 `invoke` 计数。若进程启用 `LANGCHAIN_VERBOSE` 或 LangChain、LangSmith 的自动追踪，原生模型会在读取提示前拒绝调用。默认路径不加载这些自动回调。两条路径都由宿主校验操作并执行，截图仍需原有授权。

设计参考了 [Codex App Server](https://openai.com/index/unlocking-the-codex-harness/) 和 [Agent 循环](https://openai.com/index/unrolling-the-codex-agent-loop/)。工具变化或历史裁剪可能打断[提示词缓存](https://developers.openai.com/api/docs/guides/prompt-caching/)所需的相同前缀。

### LangGraph 对话流程

[对话图](../../src/ai/conversation/graph.ts)负责在观察、决策、操作和重试四个节点之间切换。重试会重新观察手机并保留已经执行的动作回执。用户取消或设备未能确认动作是否派发时，自动执行会停止。

图状态只记录下一节点。设备对象、截图、对话历史和工具参数均保留在图状态之外。图的检查点功能关闭，对话恢复仍由原有服务管理。启用自动跟踪或详细日志时，由本地调度器运行相同节点。

视频变化本身无法证明操作成功。服务根据动作后的新页面判断结果。重复出现的文字保留位置供模型理解页面布局，不作为唯一点击引用。

## 任务验收、权限和接管

在普通[对话](../../src/ai/conversation/conversation.ts)中，模型结合完整请求、当前画面和操作回执理解任务，自行决定如何导航、何时等待或更换方法、能否回答。即使任务开始时就已打开搜索结果页，只要画面足以支持回答，模型就可以调用 `finish`。宿主校验工具调用及其引用，不要求按固定顺序执行过特定动作。

模型可以调用 `save_finding` 或 `save_item`，通过当前观察中的引用记录信息。模型也可以直接回答、说明哪些内容读不到，或向用户求助。最终答复由模型撰写。明确指定的 `agent` 任务仍按其声明的动作和检查点执行。

[ActionIntent](../../src/ai/conversation/intent.ts) 将模型识别的任务范围与调用方的 `constraints` 取交集。仅观察时不唤醒设备，读取模式允许导航。服务限制工具并在派发前核对目标、遮挡控件及禁止的操作。续跑继承限制。分类和控件识别都有误差，重要操作仍需核对实际效果。

[动作回执](../../src/ai/conversation/action-receipts.ts) 分别记录派发和结果。操作型对话不使用意图分类器的动作清单审批点击。调用方明确提供的 `forbiddenEffects` 对续跑仍然生效。服务利用下一轮正常观察记录同一应用中新出现的结果提示，缺少完成证据时返回 `ACTION_NOT_VERIFIED`。

普通运行只扫描目标平台，设备列表仍可刷新全部平台。重启后，未领取的写任务只有显式排队且仍在开始期限内才可重新调度。录制重放使用[独立校验器](../../src/automation/recording/replay.ts)，校验整份录制后逐步复核目标，重启时不恢复。

临时读屏失败时，服务在本轮时限内退避重试，单次等待最长 15 秒。安全检查失败或动作是否送达无法确认时，运行以失败结束并记录原因，不等待用户回复。宿主也会检测重复导航、无变化的反复读屏和连续无效的模型回复，必要时终止循环。用户也能在[工作台](desktop.md)接管。在原对话发送“继续”会新建一轮运行，读取最近可恢复的断点并重新观察手机。模型会收到原指令和已保存的笔记，包括旧版采集断点中的可用条目。服务会舍弃旧控件引用，结果不确定的写入不会自动重试。明确的新指令会取代之前的任务。

## 对话如何使用技能指引

1. [客户端](../../src/guides/client.ts)在发送前将录制压缩成导航线索。[学习接口](../../src/api/routes/guide.ts)再次筛选摘要，向模型请求文本，不提供工具或设备会话。调用者审阅返回的 Markdown 后再保存。
2. [技能库](../../src/storage/guides.ts)在 SQLite 中保存每份技能的全文。显式 `guideRef` 指定当前账号下的最新版本。未指定时，新对话任务可根据本轮消息，在同账号下兼容当前手机的元数据中[查找指引](../../src/guides/match.ts)。匹配过弱或并列时不加载。恢复断点不会自动继承上轮技能。
3. [对话上下文](../../src/ai/conversation/context.ts)将 `guidance` 作为不可信的参考资料。模型能看到技能名称和 Markdown。上下文预算不足时，服务保留开头和结尾，标记中间的省略部分。服务在本轮中复核权限和版本。技能不会授予设备操作权限，也不能用作任务完成的证据。

## 设备操作

1. **设备能力**由 [设备注册表](../../src/skills/registry.ts) 绑定到当前驱动会话。就绪检查、锁屏处理和动作恢复留在宿主端。
2. **原子操作**由 [对话工具](../../src/ai/conversation/tools.ts) 根据平台、可用能力、屏幕控件和本轮限制生成。模型每次选择一个工具，服务端复核参数和观察标识。

普通对话需要配置模型。[手机任务评测](task-eval.md)说明如何独立采集结果，统计模型调用次数、任务耗时和误报。

## 入口与依赖

- 保留 `desktop/main.cjs`、`desktop/preload.cjs` 和 `desktop/index.html`。渲染层只导入本层模块，通过预加载桥访问主进程。新增 IPC 方法时同步预加载桥和 `desktop/main/ipc/requests.cjs` 的允许列表。
- 核心模块独立于 Electron。设备驱动、设备能力、执行和感知层不向上导入 AI、自动化、服务或存储模块。需要运行上下文时由上层传入。
- `npm run build` 在编译成功后清理已移除源文件对应的 JS，保留原生 OCR 程序，并复制语言数据。通过 `src/paths.ts` 按安装目录定位资源。服务加载时对整个 `dist/` 下的 JS 和 OpenAPI 契约计算构建标识，运行期间保持不变。

## 验证

- `npm test` 先构建，再运行 `test/` 下的单元、集成、桌面和架构测试。共享辅助代码与样本放在 `test/helpers/` 和 `test/fixtures/`。
- 构建后可单独运行 `node --test "test/architecture/*.test.mjs"`，检查产物、服务构建标识、桌面打包文件、导入大小写、分层与运行时循环依赖。
- 在 Windows 和 macOS 上安装桌面依赖后运行 `npm run smoke`，验证 CLI、OCR 和隐藏的 Electron 窗口。设备响应由测试提供。涉及设备行为时另做真机验证。
- 验证技能可移植性时，在一端导出 `SKILL.md`，另一端导入后在兼容手机的对话中引用。两端交换角色再测一次。
