# 架构与目录约定

[English](../architecture.md) · 简体中文

CLI 和桌面工作台共用一套本机服务。以工作台上的单步动作为例，渲染层调用预加载桥，主进程通过 HTTP 提交请求。服务校验请求、按设备排队，在会话内执行动作并记录结果。CLI 从 HTTP 这一步接入。接口约定见 [API 设计](api-design.md)。

## 从哪里改起

| 变更 | 代码位置 | 分工 |
| --- | --- | --- |
| CLI 命令 | `src/cli.ts`、`src/cli/` | 保持 `dist/cli.js` 为启动入口。参数、帮助、运行跟踪和产物下载都放在 `cli/`。 |
| HTTP 接口 | `src/api/`、`docs/openapi.yaml` | `server.ts` 管理请求生命周期，`routes/` 按设备、运行、对话和脚本分发。修改接口时同步契约和客户端。 |
| 运行管理 | `src/service/`、`src/storage/` | `runs/` 负责提交、会话、执行、采集和结果。设备注册与调度分别在 `devices/` 和 `scheduler/`。SQLite、历史查询和产物存储在 `storage/`。 |
| 手机能力 | `src/devices/`、`src/skills/` | Android、iOS、鸿蒙的驱动和屏幕实现跟随平台，Android 和 iOS 共用 `appium/` 协议层。技能在当前会话绑定可用能力，统一处理就绪、锁屏和系统弹窗。 |
| 动作与观察 | `src/execution/`、`src/perception/` | 前者校验动作、定位目标并执行，后者处理画面采集、布局、图像匹配和 OCR。 |
| 对话和业务流程 | `src/ai/`、`src/features/`、`src/automation/` | 模型、工具与对话在 `ai/`。蓝牙、搜索、视频逻辑在 `features/`。脚本编译、录制重放、任务和版本化工作流在 `automation/`。 |
| 主机和通用代码 | `src/host/`、`src/shared/`、`src/paths.ts` | 主机工具查找、通用校验、安装资源路径各自独立。 |
| 桌面工作台 | `desktop/main/`、`desktop/renderer/`、`desktop/build/` | 主进程负责窗口、IPC、本机服务、设置和主机配置。渲染层按对话、设备、脚本和设置拆分。原生 OCR 构建和 macOS 打包在 `build/`。 |

新增平台能力时，先在 `src/devices/<平台>/` 实现驱动，再通过 `src/skills/registry.ts` 绑定。涉及手机写入的操作走执行器。只想组合已有动作时，参考 [业务技能说明](skills.md) 和 `examples/skill-templates/`。仓库中的 `test/fixtures/skills/` 仅用于开发测试，打包服务和工作台时会排除这些文件。普通脚本和 Agent 任务分别放在 `examples/scripts/` 和 `examples/tasks/`。

## Agent 如何完成一轮任务

[运行服务](../../src/service/runs/execution.ts) 管理设备会话，持久化对话、运行记录、事件和结果。每轮对话、蓝牙检查或自定义任务各自创建一个 [AgentTurn](../../src/ai/loop/turn.ts)，共用[模型协议](../../src/ai/loop/protocol.ts)和[上下文构建逻辑](../../src/ai/loop/context.ts)。

1. `AgentTurn` 分别统计模型调用次数（含重试）和返回的决策数。每次观察只允许调用一个工具，调用时按上下文裁剪后的工具列表和参数约束校验。
2. 具体业务模块复核设备状态，执行动作或技能，验证结果并处理异常恢复。
3. 请求下一次决策前，调用方必须通过 `decision.commit(...)` 将本次观察、模型回复和工具回执成组写入历史。推理失败时，已提交的历史保持不变。

[对话模块](../../src/ai/conversation/context.ts) 将 `dialogue` 放在系统指令后的第一条用户消息里，然后依次附上本轮已提交的记录和最新观察。历史中不保留旧截图和完整技能列表。对于控件密集的画面，宿主端按已校验的引用保留相关证据。若最近一组交互也放不下，当前观察中的 `previousStep` 只保留工具名和执行结果，避免重用过期参数。

[模型适配器](../../src/ai/models/chat.ts) 使用兼容 Chat Completions 的接口，无需服务商托管会话。只有对话请求将 `observationId` 声明为必填字符串，由本地严格核对当前观察 ID。其他动态枚举仍按本次观察裁剪。蓝牙和自定义任务发给模型的工具定义仍将 ID 限定为当前唯一取值。

设计参考了 [Codex App Server](https://openai.com/index/unlocking-the-codex-harness/) 和 [Agent 循环](https://openai.com/index/unrolling-the-codex-agent-loop/)。工具变化或历史裁剪可能打断[提示词缓存](https://developers.openai.com/api/docs/guides/prompt-caching/)所需的相同前缀。

## 任务验收、权限和接管

[ConversationGoals](../../src/ai/conversation/goals.ts) 从常见中英文指令中识别打开应用、进入设置、读写具名开关、搜索和返回桌面等目标，按顺序写入 `taskProgress`。宿主用设备观测核对进度，结束前重新读取结果。无法识别的指令仍依赖模型判断。对任意页面来说，画面发生变化本身不能证明已到达目标。

例如“找到点赞超过一万的两个不同视频，整理它们的标题和作者”。模型通过 `save_finding` 提交当前标题的控件引用。[FindingList](../../src/ai/conversation/findings.ts) 从同一张原生卡片或信息唯一的详情页读取相关字段，再次核对并去重计数。点赞数不可读或筛选条件无法核实时，收集任务保持未完成。宿主根据已核实的条目生成清单，并把相应检查写入现有录制格式。

[ActionIntent](../../src/execution/intent.ts) 限制模型可以选择的工具，派发时再次核对落点，对话中展开的技能也经过检查。只读任务可以导航，“不要操作手机”还会限制导航。能识别的发送、删除、下单、支付等动作需要用户明确要求对应操作。派发一次并收到回执后，对话暂停请用户核对，该动作不会写入自动录制。识别依赖指令用词和手机提供的控件信息。手动运行脚本前需单独审阅内容。

在没有目标进展时，连续两次重复同一组 2 至 8 步的跨页操作会提示模型换一条路径，第三次循环后暂停。用户也能在[工作台](desktop.md)接管。在原对话发送“继续”会新建一轮运行，读取最近可恢复的断点并重新观察手机。服务保留原指令、进度、笔记、已核实的条目和尝试过的技能 ID，舍弃旧控件引用。结果不确定的写入不会自动重试。明确的新指令会取代之前的任务。

## 对话如何调用技能

1. **L1 设备能力**由 [设备注册表](../../src/skills/registry.ts) 绑定到当前驱动会话。就绪检查、锁屏处理和动作恢复留在宿主端。
2. **L2 原子操作**由 [对话工具](../../src/ai/conversation/tools.ts) 根据平台、可用能力、屏幕控件和本轮限制生成。模型每次选择一个工具，服务端复核参数和观察标识。
3. **L3 业务技能**在 [服务入口](../../src/api/chat-skills.ts) 按权限查询技能目录或点名的个人脚本。[对话技能](../../src/ai/conversation/skills.ts) 只暴露候选摘要和 `run_skill`。上下文裁剪同时缩小允许调用的 ID 和版本范围。模型选定后，[运行服务](../../src/service/runs/execution.ts) 在当前会话中加载流程并执行。步骤、关键词、主机路径和内容指纹留在本地。

工作流的执行结果会通过工具回执和下一次观察的 `lastSkill` 返回。技能目录、示例和权限见[设备技能和业务技能](skills.md)。

安装 `demo.settings@1` 后，输入 `运行 demo.settings@1` 这样的精确指令会在本地执行指定版本。执行失败时停止，不交给模型重新选择。只有一条简短搜索指令且当前页面有唯一的搜索表单时，也可跳过模型推理。普通对话仍需要配置模型。[手机任务评测](task-eval.md)说明如何独立采集结果，统计模型调用次数、任务耗时和误报。

## 入口与依赖

- 保留 `desktop/main.cjs`、`desktop/preload.cjs` 和 `desktop/index.html`。渲染层只导入本层模块，通过预加载桥访问主进程。新增 IPC 方法时同步预加载桥和 `desktop/main/ipc/requests.cjs` 的允许列表。
- 核心模块独立于 Electron。设备、技能、执行和感知层不向上导入 AI、自动化、服务或存储模块。需要运行上下文时由上层传入。
- `npm run build` 在编译成功后清理已移除源文件对应的 JS，保留原生 OCR 程序，并复制语言数据。通过 `src/paths.ts` 按安装目录定位资源。服务加载时对整个 `dist/` 下的 JS 和 OpenAPI 契约计算构建标识，运行期间保持不变。

## 验证

- `npm test` 先构建，再运行 `test/` 下的单元、集成、桌面、兼容性和架构测试。共享辅助代码与样本放在 `test/helpers/` 和 `test/fixtures/`。
- 构建后可单独运行 `node --test "test/architecture/*.test.mjs"`，检查产物、服务构建标识、桌面打包文件、导入大小写、分层与运行时循环依赖。
- 在 Windows 和 macOS 上安装桌面依赖后运行 `npm run smoke`，验证 CLI、OCR 和隐藏的 Electron 窗口。设备响应由测试提供。涉及设备行为时另做真机验证。
- 录制兼容性由 [双平台工作流](../../.github/workflows/desktop.yml) 验证。在源主机运行 `node scripts/recording-compatibility.mjs record portable-recordings`，把该目录复制到另一台已构建的主机，运行 `node scripts/recording-compatibility.mjs replay portable-recordings`。两端交换角色再测一次。
