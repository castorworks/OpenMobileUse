# 设备技能和业务技能

[English](../skills.md) · 简体中文

## 准备手机

工作台、CLI 和 API 共用服务端的设备技能。每次驱动会话开始时，服务根据手机平台提供可用操作。画面采集结果的 `screenState` 给出屏幕电源和锁屏状态，`availableSkills` 列出本次驱动支持的接口。执行前还会检查当前窗口、设备锁和敏感控件。

| 手机 | 唤醒和解锁 | 返回桌面的验证方式 |
| --- | --- | --- |
| Android | 确认息屏后唤醒。系统状态明确显示无需认证，且当前窗口是无覆盖的锁屏主页时才上滑。 | 核对系统默认桌面应用 |
| HarmonyOS | 确认息屏后发送一次电源键。核对锁屏服务、焦点窗口和锁屏控件后才上滑。 | 核对 SceneBoard 的桌面焦点窗口 |
| iOS | 驱动无法区分只需上滑与需要认证的锁屏，请在手机上解锁。真机连接需要配置 Xcode 的 Mac。 | 核对未锁屏状态、SpringBoard 和桌面图标 |

对话、脚本和 Agent 启动时会自动准备设备。也可以在工作台选择对应的唤醒或上滑操作，或运行 `omu prepare --device "$DEVICE" --json`。一次准备最多唤醒一次、上滑一次，随后重新检查。刷新画面、连接诊断和常规单步操作不会自动解锁。遇到密码、图案、生物识别或持续显示的系统弹窗时，服务暂停，请在手机上处理。准备步骤不进入录制。

设备技能也包括打开或切换应用、返回、查询前台应用、读取已安装应用和收起键盘。系统暂时读不到画面时，`recoverDevice` 最多重试两次读取。已发送的手势或输入不会因读回失败而重发。收起键盘需要驱动支持和结果验证，服务不会尝试用提交按钮代替。

## 运行业务技能

在工作台的「脚本与技能」中按名称或 ID 搜索，选择与手机平台兼容的版本。也可以按 [CLI 配置](cli.md#准备)连接服务，使用 `devices` 返回的设备 ID。

```sh
node dist/cli.js skills --json
node dist/cli.js run --device "$DEVICE" --skill omu.open-settings@1 --json
node dist/cli.js run --device "$DEVICE" --skill omu.bluetooth@1 --json
```

内置的[打开设置](../../examples/skills/omu.open-settings@1.json)可单独运行。[查看蓝牙页面并返回设置](../../examples/skills/omu.bluetooth@1.json)引用了它，再核对两个页面，不切换蓝牙开关。

## 安装自定义技能

在运行服务的主机上，将以下 UTF-8 文件保存为 `demo.settings@1.json`，放入 API 状态目录下的 `skills` 文件夹。默认位置是用户主目录下的 `.openmobileuse/api/skills`。使用 `serve --state-dir` 或 `OMU_API_STATE_DIR` 时，以实际 API 状态目录为准。重新打开技能列表即可发现新文件。

```json
{
  "schemaVersion": 1,
  "id": "demo.settings",
  "version": 1,
  "title": "从桌面打开设置",
  "platforms": ["android", "harmony", "ios"],
  "steps": [
    { "action": "goHome" },
    { "skillId": "omu.open-settings", "skillVersion": 1 }
  ]
}
```

- 文件名必须匹配 `<id>@<version>.json`。ID 以小写字母开头，最多 64 个字符，可用小写字母、数字、点、下划线和连字符。`omu.` 前缀留给内置技能。版本号为 1 至 2147483647 的整数。更新流程时请发布新版本。
- 每步可使用[脚本动作](cli.md#脚本和条件等待)或引用指定版本的技能。步骤上的 `platforms` 可进一步限定平台。不要加入临时观察令牌、嵌套命令或主机代码。将录制中已验证的步骤移入技能时保留 `inApp` 等检查条件。
- 服务在提交时按目标平台展开依赖并编译，拒绝循环引用、不兼容平台和无效步骤。单文件上限 1 MiB，累计读取预算 4 MiB，最多 8 层、展开后最多 1000 步。接受任务后会保存展开的步骤，后续文件变化不会影响排队中的任务。

通过 `GET /api/skills` 分页获取目录。在 `POST /api/runs` 中使用 `kind: "script"` 和 `input: {"skillId":"demo.settings","skillVersion":1}`。列出技能需要 `scripts:read`，执行还需要 `runs:submit` 和目标设备权限。服务上的授权用户共享这份目录，请勿在技能中写入凭据。详见 [API 设计](api-design.md)。
