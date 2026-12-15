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

新增平台能力时，先在 `src/devices/<平台>/` 实现驱动，再通过 `src/skills/registry.ts` 绑定。涉及手机写入的操作走执行器。只想组合已有动作时，参考 [业务技能说明](skills.md) 和 `examples/skills/`。普通脚本和 Agent 任务分别放在 `examples/scripts/` 和 `examples/tasks/`。

## 入口与依赖

- 保留 `desktop/main.cjs`、`desktop/preload.cjs` 和 `desktop/index.html`。渲染层只导入本层模块，通过预加载桥访问主进程。新增 IPC 方法时同步预加载桥和 `desktop/main/ipc/requests.cjs` 的允许列表。
- 核心模块独立于 Electron。设备、技能、执行和感知层不向上导入 AI、自动化、服务或存储模块。需要运行上下文时由上层传入。
- `npm run build` 在编译成功后清理已移除源文件对应的 JS，保留原生 OCR 程序，并复制语言数据。通过 `src/paths.ts` 按安装目录定位资源。服务加载时对整个 `dist/` 下的 JS 和 OpenAPI 契约计算构建标识，运行期间保持不变。

## 验证

- `npm test` 先构建，再运行 `test/` 下的单元、集成、桌面、兼容性和架构测试。共享辅助代码与样本放在 `test/helpers/` 和 `test/fixtures/`。
- 构建后可单独运行 `node --test "test/architecture/*.test.mjs"`，检查产物、服务构建标识、桌面打包文件、导入大小写、分层与运行时循环依赖。
- 在 Windows 和 macOS 上安装桌面依赖后运行 `npm run smoke`，验证 CLI、OCR 和隐藏的 Electron 窗口。设备响应由测试提供。涉及设备行为时另做真机验证。
- 录制兼容性由 [双平台工作流](../../.github/workflows/desktop.yml) 验证。在源主机运行 `node scripts/recording-compatibility.mjs record portable-recordings`，把该目录复制到另一台已构建的主机，运行 `node scripts/recording-compatibility.mjs replay portable-recordings`。两端交换角色再测一次。
