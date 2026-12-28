# <img src="docs/brand/open-mobile-use-icon.png" width="36" height="36" alt=""> Open Mobile Use

[English](README.md) · 简体中文

通过独立 HTTP 服务操作已授权的手机。外部 Agent 可使用 [Open Mobile Use Skill](skills/open-mobile-use/SKILL.md) 和 [CLI](docs/zh-CN/cli.md) 直接提交自然语言任务，服务端智能体负责规划、执行、核验和安全续跑。无需启动 Desktop。未配置模型时也可观察页面、执行单步动作并核验结果。

**操作权限**　对话和手动操作可以直接点击发送、删除、付款等按钮，无需在工作台二次确认。请仔细核对操作对象和请求。设备解锁、登录验证和敏感输入仍需在手机上处理。

在连接手机的主机运行 `omu serve`。服务管理设备、运行、对话、技能和截图，以下客户端使用同一套接口。

- **桌面工作台**支持对话、手机预览、手动操作和技能示范教学。
- **CLI** 提供 `node dist/cli.js` 命令，支持自由对话、技能管理、单步操作和预定义 Agent 任务，结果以 JSON 输出。
- **HTTP API**：支持自动化和外部应用调用，可通过受保护的 HTTPS 接入设备宿主。 [API 设计](docs/zh-CN/api-design.md) · [OpenAPI 契约（英文）](docs/openapi.yaml)

## 平台支持

| 功能 | macOS 主机 | Windows 主机 |
| --- | --- | --- |
| 桌面工作台 | 从源码运行，或打包为 `.app` | 从源码运行 |
| 独立服务与 CLI | 支持 | 支持（鸿蒙、Android） |
| 鸿蒙真机 | 支持，需要 DevEco Studio 的 HDC | 支持，需要 DevEco Studio 的 HDC |
| Android 真机 | 支持，需要 Android SDK 和 Java | 支持，需要 Android SDK 和 Java |
| [定时、短视频和直播录屏（MP4）](docs/zh-CN/cli.md#屏幕录像mp4) | Android、鸿蒙和 iPhone | Android 和鸿蒙 |
| Android 模拟器 | 工作台可创建并启动 API 35 模拟器 | 用 Android Studio 设备管理器启动 |
| iPhone 真机 | 支持，需要 Xcode 和开发者签名 | 不支持 |
| [本机识别画面文字](docs/zh-CN/setup.md#本机文字和图标识别) | 优先 Apple Vision，其次 RapidOCR、Tesseract | x64 优先 RapidOCR，Tesseract 备用 |
| 模型识图 | 支持 | 支持 |

### 对话如何定位和输入

程序优先读取原生控件。控件不足时，它会在本机识别画面文字，并尝试在当前画面重新匹配搜索、返回等通用图标。图标来自同一用户、设备和应用的成功对话录制，删除相关历史后不再复用。只有开启模型识图时，才会在本地信息不足或需要核对画面时向模型发送截图。关闭识图仍会在本机截屏，并将识别出的文字提供给模型。

Android 应用没有提供可用控件时，程序还会通过系统布局定位唯一的输入框，并核对当前输入焦点。输入时会临时使用 Appium 输入法，一次在光标处插入整段中英文，不清空、不按回车。录制会保存输入原文。请勿分享含有隐私信息的录制。

## 快速开始

macOS 可直接打开打包后的 `Open Mobile Use.app`。从源码运行时，在 Windows 或 macOS 上安装 Node.js（22.x 需 22.13.0 及以上，或使用 24.0.0 及以上版本）和 npm 10 及以上版本，在仓库根目录执行：

```sh
npm ci
npm ci --prefix desktop
npm run desktop
```

工作台会自动启动或复用本机 `omu serve`，并配置自己的访问令牌。连接手机并完成授权即可查看设备。已配置模型时，可以在对话中输入「打开设置，告诉我蓝牙是否开启」。 [启动工作台](docs/zh-CN/setup.md#启动工作台) · [设备接入](docs/zh-CN/setup.md#设备接入)

CLI 可凭单独签发的令牌连接同一个服务。也可通过 `npm run package:service` 打包 `omu`，在设备主机上独立部署。 [CLI 配置](docs/zh-CN/cli.md#准备) · [打包服务](docs/zh-CN/setup.md#打包服务)

工作台支持英文和简体中文。在「工作台设置 → 界面语言」中切换，或用 `node dist/cli.js --lang zh-CN --help` 查看简体中文命令帮助。 [工作台设置](docs/zh-CN/desktop.md#工作台设置) · [CLI 语言](docs/zh-CN/cli.md#界面语言)

## 文档

- [安装与设备接入](docs/zh-CN/setup.md)：从源码运行或打包，鸿蒙、iPhone、Android 的首次准备
- [桌面工作台](docs/zh-CN/desktop.md)：对话、识图、技能制作和工作台设置
- [命令行（CLI）](docs/zh-CN/cli.md)：单步操作、技能、Agent 任务和诊断
- [技能指南](docs/zh-CN/skills.md)介绍如何编写、审阅指引，以及模型如何在对话中参考技能。
- [手机任务评测](docs/zh-CN/task-eval.md)介绍如何离线检查清单，以及在测试手机上独立核验任务结果。
- [独立服务与 HTTP API](docs/zh-CN/api-design.md)：接入、权限和运行契约
- [架构与目录约定](docs/zh-CN/architecture.md)介绍代码分层、功能入口和验证方法。

开发约定见 [AGENTS.md](AGENTS.md)。

## 许可证

[MIT + NO CLAUDE License (MITNC-1.0)](LICENSE)
