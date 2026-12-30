# 命令行（CLI）

[English](../cli.md) · 简体中文

CLI 通过 Open Mobile Use 服务发现设备、管理技能、执行对话、单步操作和 Agent 任务，结果以 JSON 输出。`node dist/cli.js --help` 列出所有命令，`node dist/cli.js <命令> --help` 显示该命令的用法。

## 独立服务运行与亮屏

下面是独立命令示例。用实际 ID 替换占位符。只有要停止任务时才执行取消命令。

```text
omu devices --monitor --json
omu anti-idle --json
omu anti-idle --device <uuid> --mode on --json
omu anti-idle --device <uuid> --mode inherit --json
omu chat --device <uuid> --message "<goal>" --max-continuations 2 --detach --json
omu runs --device <uuid> --active --json
omu runs --id <runId> --json
omu runs --id <runId> --wait --json
omu runs --id <runId> --cancel --json
omu chat --device <uuid> --conversation <conversationId> --message "<follow-up>" --json
```

`--detach` 在服务受理后返回运行 `id`，关闭 CLI 或 Desktop 不会中止任务。普通对话默认等待结果。`--timeout-ms` 设置每轮时限，不能超过服务端上限。`omu runs --json` 查看近期记录，传入 `--cursor` 翻页。`--max-continuations` 可设为 0、1、2，默认 2。`--max-model-calls` 限制整条请求链的调用次数，含分类、决策、定位、验收和重试。可传 1 至 10000 覆盖服务的 `OMU_API_LIMITS.defaultMaxModelCalls`，未配置时默认 256。服务只在安全超时后续跑。用初始 ID 查询可查看 `result.continuedBy`，`--wait` 跟到最后一轮，`--cancel` 取消当前一轮。已有对话可通过 `--conversation` 追加请求，CLI 会读取最新版本并校验设备。

`chat --mode observe` 只观察当前页面。`--mode read` 允许导航，禁止编辑和可识别的写入。需要输入文字时可用 `--mode operate`，并用 `--forbid-effects send,publish,submit,delete,order,pay,transfer` 禁止相应操作。可按需选择其中几项。限制不会增加授权。收到 `ACTION_NOT_VERIFIED` 时应核对手机，避免重复执行。

前台运行 `chat` 后查看 `status`、`reason` 和 `answer`。若有 `completion.criteria`，可逐项查看 `verified` 和[证据等级](api-design.md#运行请求和结果)。运行详情 API 在 `result.completion.criteria` 中返回同一列表。

`devices --monitor` 读取一次设备状态。亮屏设置保存在服务端，支持 Android 和鸿蒙。单机 `on` 或 `off` 优先于全局，`inherit` 恢复跟随。仅设置全局时省略设备 ID，需具备全部设备权限。已熄屏的设备不会被自动解锁。

## 屏幕录像（MP4）

录制单条视频可省略时长。用 `--record-mode video --allow-silent`，或传入 `{"mode":"video","detectLoop":true,"audio":true,"allowSilent":true}`。服务保留 1800 秒安全上限。仅在明确授权时请求声音。降级后 `audio=false` 并返回 `audioFallback`。微信视频号隐藏进度条时，可在目标视频播放中段暂停，露出滑块，发送“录制当前视频”。服务在录制后复核滑块并回到开头，比较连续画面判断片头重现。若核验失败，检查 `parts` 并用 `?part=1` 取回已有原片，不能据此宣称完整。录制前的导航失败没有该视频的录像。

用 `--record-seconds 60 --record-start before_task --no-audio` 录制任务全过程，失败也会封装已有视频。分别检查任务和录屏状态。视频或直播的导航对话可选 `on_target`，成功后后台录制用 `after_success`，直接录屏命令用 `immediate`。

只录制已获授权的内容。请保持亮屏、方向不变，并将目标播放器留在前台。录像会包含通知和浮层。先试录一小段，检查是否有黑屏或静音。

### 录制并保存微信视频号第一条视频

对有可核验进度条、自动循环的微信视频号作品，自动裁剪会等待同一条作品的两次回绕，截取中间完整的一轮。请为录制预留接近两个播放周期和转码的时间。服务通过画面的动态区域识别横版视频边界，竖屏作品可能保留覆盖在画面上的控件。

若工作台重启服务时不会继承终端环境，可在服务主机的 `~/.openmobileuse/ffmpeg.json` 中配置可执行文件，例如 `{"executable":"C:/Tools/ffmpeg/bin/ffmpeg.exe"}`。自定义状态目录时使用 `OMU_STATE_DIR` 下的同名文件。服务优先使用 `OMU_FFMPEG_PATH`，其次读取此文件，均未设置时搜索 `PATH`。

在已登录简体中文微信的 Android 手机上，下面一条指令会打开视频号、静音录制推荐页第一条视频、自动裁剪并保存 MP4。请替换设备 UUID 并指定一个新的文件路径。

```text
omu task --device <uuid> --message "打开微信视频号，静音录制第一条视频，自动裁剪并保存" --output <new.mp4> --json
```

`task` 提交一次 `chat` 运行，等待录制和处理完成，再把成片下载到运行 CLI 的电脑。令牌还需 `conversations:write` 权限。省略 `--output` 时，Windows 默认保存到 `~/Videos/OpenMobileUse/`，macOS 默认保存到 `~/Movies/OpenMobileUse/`。Android 本地导航会核验微信页面、「发现」里的「视频号」入口和「推荐」标签。无法确认导航或播放状态时会停止。可从 `files[].output` 查看保存路径，从 `screenRecording.parts[].crop` 查看成片尺寸和保留的时间范围。

Windows x64 和 macOS x64/arm64 构建内置 FFmpeg 与 FFprobe。启动时优先使用显式配置，再尝试内置程序和系统 PATH。工作台托管的本机服务空闲时，可在仓库根目录运行 `npm --prefix desktop start -- --reload-build` [重载构建](desktop.md#从源码重载本机服务)，工作台会自动重连。显式传入参数时，只有 `--record-mode video` 可配合 `--auto-crop` 使用。

### 搜索后录制指定视频

可以在对话中说「打开视频号，搜索 DeepSeek，把第一个视频录制下来」。需要配置模型。服务会检查本轮指令和录屏权限，让模型在意图分类时提取录制模式和原文目标。服务核对目标、条数、声音和时长，向规划模型提交导航目标。模型根据播放页内容结束导航后，服务直接启动一次录制。可使用 `omu task` 等待并下载成片。

这种说法一次录制一个视频，默认从头开始，最长 30 分钟。若需静音，可说「静音录制第一个视频」。模型没有确认录制范围、导航未完成或只确认了前台应用时，不会启动录制。服务自动续跑会保留已验证的录制参数。手动回复「继续」或「已解锁」不会重新授权录屏，请先核对录像列表，再明确说明需要录制的内容。

### 启动后台录制

以下示例任选一条。前两条从当前屏幕开始，无需模型。第三条先进入微信视频号并核验主播和直播状态，再录到下播，最长两小时。第四条在已有任务成功后从当前播放位置开始录制。

```text
omu video start --device <uuid> --duration-seconds 60 --no-audio --json
omu video start --device <uuid> --record-mode video --video-count 3 --duration-seconds 1800 --json
omu chat --device <uuid> --message "进入微信视频号中 <主播名> 的直播间，核对主播名和直播状态" --record-mode live --record-seconds 7200 --segment-seconds 600 --reconnect-attempts 3 --json
omu agent --device <uuid> --task playback.json --record-mode video --record-seconds 600 --from-current --no-audio --json
```

`video start` 用 `--duration-seconds`，`chat` 和 `agent` 用 `--record-seconds`。总时长上限为 1–14400 秒，涵盖所有视频、换片和重连等待。

- `--record-mode timed` 为默认模式，到时或手动停止。可用 `--segment-seconds`（10–3600 秒）按关键帧分段。
- `--record-mode video` 用 `--video-count` 指定连续录制 1–20 条作品，默认 1 条，每条独立保存。服务会尝试核实每条视频的开头。加 `--from-current` 可跳过重播或拖动进度。自动换片需要核实作品不同。加 `--same-author` 可要求每条作品的可见作者名一致。请另行核对发布时间顺序。
- `--record-mode live` 多次确认下播提示后停止。默认每 600 秒在下一个关键帧处分段，断线最多重试 3 次。可用 `--segment-seconds`（10–3600 秒）和 `--reconnect-attempts`（0–5 次）调整。重连后须核实应用和直播身份一致，录制可能有缺口。

从 `video start` 的 `id`、`chat` 或 `agent` 报告的 `screenRecording.id` 或运行详情的 `result.screenRecording.id` 获取录屏 ID。以上命令成功只表示录屏已启动。若提交超时，先用 `list` 核对，避免重复录制。

```text
omu video list --device <uuid> --json
omu video status --id <recordingId> --json
omu video stop --id <recordingId> --json
omu video download --id <recordingId> --output clip.mp4 --json
omu video download --id <recordingId> --part 1 --output clip-001.mp4 --json
```

仅在需要提前停止时使用 `stop`。已完成的单个文件可省略 `--part`。多个文件按 `parts[].index` 从 1 开始逐个下载。已保存的分段在录制中或失败后仍可下载。请核对 `stopReason`、`completedVideos`、`reconnects` 和失败原因 `reason`。视频或直播模式到时仍未核实结束会报告 `RECORDING_END_UNVERIFIED`。服务重启会中断录制，清理未完成的文件。

CLI 默认要求设备内部声音，需要 Android 11 及以上，录制期间暂停手机外放。较旧的 Android、鸿蒙和 iPhone 请加 `--no-audio`。鸿蒙优先使用 HOScrcpy 视频，不可用时可回退至 HDC 截图。iPhone 需在 macOS 宿主上使用 WebDriverAgent。两种图像流都需要带 `libx264` 的 FFmpeg，默认使用内置版本。

令牌须有目标设备的 `devices:read`、`runs:read`、`runs:submit` 和 `artifacts:read` 权限。仅本人和管理员可访问录像。请在 `expiresAt` 之前下载到新的私密 MP4 文件。服务按 `screenshotRetentionMs` 保留录像，默认 24 小时。

## 录制与重放

```text
omu recording --conversation <uuid> --through 3 --output demo.json --json
omu replay --device <deviceId> --recording demo.json --json
```

导出需要 `artifacts:read`。省略 `--through` 时包含截至最近已完成轮次的全部录制。导出只创建新文件，可能包含原输入、控件文字和局部图像，请妥善保存。Windows 和 macOS 共享 UTF-8 JSON 格式，兼容带 `schemaVersion: 1` 和无版本号的原始对话录制。

第二条命令会**实际操作手机**。请先核对文件的全部内容、设备和起始页面。服务无需模型，支持可验证的原生控件点击、普通输入、应用导航、指定状态检查与有充分页面锚点的纵向滑动。平台不符、敏感步骤、原始坐标点击、未支持的视觉动作等将被拒绝。手势还要求屏幕尺寸及方向一致。用 `check` 或 `waitFor` 核实最终状态。失败时检查 `completedSteps` 和手机实际状态，避免重新执行已经生效的步骤。

## 界面语言

CLI 的帮助、参数错误和诊断建议支持英文和简体中文。用 `--lang en` 或 `--lang zh-CN` 指定当前命令的语言。未指定时使用 `OMU_LANG`，再根据系统区域设置选择，默认回退到英文。

```sh
node dist/cli.js --lang zh-CN --help
node dist/cli.js --lang en --help
```

在 PowerShell 中用 `$env:OMU_LANG = 'zh-CN'` 设置当前终端的语言，在 macOS shell 中用 `export OMU_LANG=zh-CN`。生成的 JSON 和错误码仍可供程序读取。`doctor` 发现可诊断的问题时会把对应语言的建议写到标准错误流，使用 `--json` 时只输出 JSON 报告。

## 准备

在连接手机的 Windows 或 macOS 主机上安装依赖并构建。设备工具链、手机授权及 iPhone 签名由服务宿主准备。 [安装与设备接入](setup.md)

```sh
npm ci
npm run build
node dist/cli.js auth token create --subject my-cli
node dist/cli.js serve
```

从 `npm run package:service` 生成的 npm 包安装后，示例中的 `node dist/cli.js` 可写为 `omu`。 [打包与安装](setup.md#打包服务)

服务默认按需启动本机 Appium。也可在宿主切换到已运行的外置 Appium。 [Appium 模式](setup.md#appium-模式)

在调用 CLI 的终端设置签发的令牌。CLI 默认发现同一状态目录中的本机服务，包括由工作台启动的服务，其次尝试 `http://127.0.0.1:18765`。从其他主机访问时，通过 `OMU_API_URL` 配置宿主的 HTTPS 地址。 [服务部署和权限](api-design.md#访问权限与部署)

```zsh
read -rs 'OMU_API_TOKEN?Open Mobile Use token: ' && export OMU_API_TOKEN
```

Windows PowerShell 7 中执行 `$env:OMU_API_TOKEN = Read-Host 'Open Mobile Use token' -MaskInput`。下文的 `DEVICE='...'` 在 PowerShell 写作 `$DEVICE = '...'`。管理员可在签发令牌时用 `--permissions` 和 `--devices` 限定访问范围。撤销用 `auth token revoke <tokenId>`。服务发现和令牌管理使用同一状态目录，可通过 `OMU_API_STATE_DIR` 指定。

宿主可用 `serve --host <地址> --port <端口> --tls-cert <证书> --tls-key <私钥>` 提供 HTTPS。Windows 和 macOS 可在具备设备权限的登录账户下后台启动同一条命令。退出 CLI 或关闭工作台后，后台服务可继续运行。

## 选择设备

列出设备后，将 `DEVICE` 替换为输出中的设备 `id`。服务分配该标识，`platform` 字段显示手机平台。

```sh
node dist/cli.js devices --json
DEVICE='a8038141-136d-4d60-ad1b-a9cf255e3cc7'
node dist/cli.js doctor --device "$DEVICE" --json
```

`doctor` 检查设备能否控制，见 [诊断与恢复](#诊断与恢复)。

## 外部 Agent 操作闭环

把 [open-mobile-use 目录](../../skills/open-mobile-use/) 复制到外部 Agent 的技能目录。以 Codex 为例，目标路径为 `~/.codex/skills/open-mobile-use/SKILL.md`。按上文为 Agent 配置 CLI 环境。这个 Skill 通过 CLI 调用服务，无需 Desktop 或内置模型，也无需用 `omu guides` 导入。

从设备列表选取已授权手机的 UUID。把每个占位符替换为最近一次响应中的实际值，点击前核对目标。

```sh
node dist/cli.js devices --json
node dist/cli.js observe --device <uuid> --json
node dist/cli.js act tap --device <uuid> --observation <observationId> --ref <ref> --json
node dist/cli.js observe --device <uuid> --json
```

默认 `--format compact` 返回含 `elements` 的精简 JSON。`--format json` 返回完整 `controls` 和边界。两者都不会下载截图。仅在页面稳定、没有 `blockedReason` 时执行动作。引用表示能唯一定位到启用的控件，点击效果仍须再次观察。对可编辑控件可将 `act tap` 换为 `act input`，追加 `--stdin` 并通过标准输入传入文本。其他单步命令也可跟在 `act` 后面，均须指定 `--observation`。

直接调用 HTTP 时，向 `POST /api/runs` 提交 `kind: "capture"` 和 `input: {"includeRefs":true}`。运行完成后读取 `result.observationId` 和 `result.controls[].ref`，再对同一设备提交 `kind: "step"` 和 `input: {"observationId":"<id>","step":{"action":"tap","ref":"<ref>"}}`。遇到 `STALE_OBSERVATION` 或 `INVALID_CONTROL_REF` 时重新观察和判断。动作结果不确定时先核对，避免重复操作。

### 内置图标识别

Windows x64 和 macOS 13 及以上（Apple 芯片和 Intel）安装 OpenMobileUse 时会自动安装 [IconLens](https://github.com/castorworks/icon-lens) 1.0.0、CPU 推理运行时和模型。源码及 npm 首次安装需要联网，打包好的 Mac 应用已包含这些文件。无需系统 Python、显卡或手动启用。

服务首次需要识别图标时加载模型，空闲 60 秒后释放。推理在本机离线完成。即使关闭截图上传，规划模型也可能收到图标名称和中心坐标。图片发送仍遵循原有设置。IconLens 及适用权重遵循[上游许可](https://github.com/castorworks/icon-lens/blob/v1.0.0/LICENSE)，第三方声明见 `vendor/iconlens`。

运行 `omu observe --device <uuid> --icons` 或在 capture 输入中增加 `includeIcons: true`。查看 `iconStatus`，其中 `ok` 表示成功，`disabled` 表示未配置，`busy` 表示正在处理其他截图，`unavailable` 表示识别失败或超过 15 秒，`skipped` 表示页面受限或不稳定。`icons` 每项包含候选名称、检测置信度、截图像素边界框 [左, 上, 右, 下] 和归一化中心 x/y。检测置信度高时名称也可能有误，操作前需核对目标。

## 单步操作

单步命令直接操作前台界面，无需配置模型。

对支持的 Android 和 HarmonyOS 手机，`prepare` 会按需唤醒，并在确认只需上滑时尝试解锁。遇到密码或生物识别提示，请在手机上完成验证。对话和 Agent 任务启动时会自动准备设备。准备完成后请重新采集画面，再使用坐标操作。

```sh
node dist/cli.js prepare --device "$DEVICE" --json
node dist/cli.js goHome --device "$DEVICE" --json
node dist/cli.js recentApps --device "$DEVICE" --json
node dist/cli.js switchApp --device "$DEVICE" --app com.android.settings --json
node dist/cli.js dismissKeyboard --device "$DEVICE" --json
```

`switchApp` 接收已安装应用的包名或 bundle ID。上例用的是 Android 设置。应用已在前台时，服务会跳过启动并核对结果。若驱动无法收起键盘或无法确认结果，请在手机上检查后继续。

`recentApps` 在 Android 和鸿蒙上发送系统最近任务按键，在 iPhone 上执行底部上滑停留手势。成功表示动作已派发，请查看屏幕确认任务列表是否出现。

### 启动指定 App

用 `launch --app` 打开已安装的应用。`settings` 是三端通用的系统设置别名。其他应用在 Android 上传入包名，在鸿蒙和 iOS 上传入 bundle ID。

```sh
node dist/cli.js launch --device "$DEVICE" --app settings --json
# iPhone 计算器示例
node dist/cli.js launch --device "$DEVICE" --app com.apple.calculator --json
```

鸿蒙应用需要指定入口时，可加 `--ability` 和 `--module`。启动后 CLI 会确认应用已到前台，成功时返回 `foregroundVerified: true`。未安装返回 `APP_NOT_INSTALLED`，找不到可启动的入口返回 `APP_NOT_LAUNCHABLE`，没有切到前台返回 `APP_NOT_FOREGROUND`。

### 查看界面、点击、滑动和输入

将目标 App 停在要操作的页面。先运行 `inspect`，在返回的 `directory` 里查看截图 `screen.png` 和 `controls.json`，后者列出可见控件的标识、名称、类型和位置。有诊断权限时，可用 `--include-layout` 同时下载原始布局。采集文件可能包含输入框内容等页面信息。

```sh
node dist/cli.js inspect --device "$DEVICE" --output "$HOME/omu-captures"
```

请使用设备画面显示的控件名称。按名称定位时可加 `--role` 区分同名控件。坐标以当前方向的整张截图为准，左上角为 `(0, 0)`，右下角为 `(1, 1)`。每次执行坐标手势或 `editMenu` 都需要传入本次 `inspect` 返回的 `observationId`。画面变化或观察过期时返回 `STALE_OBSERVATION`，重新采集后即可继续。

```sh
node dist/cli.js tap --device "$DEVICE" --id "$CONTROL_ID"
node dist/cli.js tap --device "$DEVICE" --label '蓝牙'
node dist/cli.js tap --device "$DEVICE" --x 0.50 --y 0.35 --observation "$OBSERVATION_ID"
node dist/cli.js swipe --device "$DEVICE" --from-x 0.5 --from-y 0.8 --to-x 0.5 --to-y 0.25 --duration-ms 400 --observation "$OBSERVATION_ID"
node dist/cli.js longPress --device "$DEVICE" --x 0.5 --y 0.4 --observation "$OBSERVATION_ID"
node dist/cli.js doubleTap --device "$DEVICE" --x 0.5 --y 0.4 --observation "$OBSERVATION_ID"
node dist/cli.js drag --device "$DEVICE" --from-x 0.3 --from-y 0.6 --to-x 0.7 --to-y 0.4 --observation "$OBSERVATION_ID"
node dist/cli.js placeCursor --device "$DEVICE" --x 0.45 --y 0.35 --observation "$OBSERVATION_ID"
node dist/cli.js editMenu --device "$DEVICE" --command-name copy --observation "$OBSERVATION_ID"
node dist/cli.js input --device "$DEVICE" --id "$FIELD_ID" --replace --text '手机 Open Mobile'
printf '%s' ' 中文 "OK" ' | node dist/cli.js input --device "$DEVICE" --stdin
```

`input` 默认追加到原值末尾，省略标识和名称时输入到当前聚焦的普通输入框。`--replace` 替换全文，配合 `--text ''` 可清空。`--stdin` 从标准输入读取文字，适合含引号或首尾空格的文本。

## 对话技能

用 `guides` 管理 [SKILL.md 指引](skills.md)。配置服务后，可以在 PowerShell 或 macOS 终端使用以下命令。第一条命令会**实际操作所选手机**。若本轮有录制，CLI 会再请求一次模型，根据本轮消息的前 500 个字符和已确认操作的摘要提炼草稿。

```sh
node dist/cli.js chat --device "$DEVICE" --message '打开设置，确认蓝牙是否开启' --output ./SKILL.md --json
```

在输出中查看 `guideFile` 或 `guideError`。CLI 不会覆盖已有文件，导出失败也不会撤销手机上已发生的操作。请先审阅草稿、移除隐私信息，再导入，保存为当前账号的新技能。

```sh
node dist/cli.js guides --import ./SKILL.md --json
node dist/cli.js guides --json
```

将下方的 `<UUID>@<version>` 换成返回的 `id` 和当前 `version`。指定版本只在本轮生效。普通对话省略 `--guide` 时，服务可自动匹配已保存的技能。

```sh
node dist/cli.js chat --device "$DEVICE" --guide '<UUID>@<version>' --message '查看蓝牙状态' --json
```

读取或引用技能需要 `guides:read`，导入需要 `guides:write`。提炼时，CLI 会从对话中读取截至本轮的已确认动作，再调用 `/api/guides/learn`。除常规对话权限外，读取录制还需要 `artifacts:read`，提炼需要 `guides:write` 和 `runs:submit`。如果本轮没有已录制的动作，输出中的 `guideError` 为 `NO_RECORDING`。

## 条件等待与导航

iOS 的 `back` 需要指定页面上的导航或取消按钮，鸿蒙与 Android 使用系统返回键。软件键盘打开时，第一次返回可能只收起键盘。

`waitFor` 等待控件出现（`visible`）或消失（`hidden`）。短暂出现多个同名控件时会继续等待，直到出现唯一匹配项或控件全部消失。超时时，同名冲突仍存在会返回 `AMBIGUOUS_ELEMENT`，界面无法读取会返回对应的读取错误，其余情况返回 `WAIT_TIMEOUT`。

## 自由对话

前台 `chat` 自动续跑时，`segments` 列出每次运行的明细，`stepCount`、`confirmedStepCount`、`modelCalls` 汇总本次请求的所有轮次。任一轮缺少计数时会省略相应总数。`durationMs` 从首轮开始算到最后一轮结束。回答和 `runId` 来自最后一轮。本次请求有录制步骤时，`--output` 会提炼截至末轮的对话录制，复用对话时也包含之前轮次的录制。

`chat` 使用与工作台相同的对话引擎处理一条自然语言指令。模型由服务宿主配置。默认使用原生控件和[本机识别文字](setup.md#本机文字和图标识别)，服务允许截图时可加 `--vision` 让模型按需接收截图。`--output` 只接受以 `.md` 结尾的新文件路径。

若返回 `DEVICE_LOCKED`，请在手机上解锁后重新运行命令。对话可以按应用显示名称查找已安装应用。设备未提供名称或有同名应用时，可在指令中写明包名或 bundle ID。单步 `launch --app` 使用应用标识或 `settings`。

```sh
node dist/cli.js chat --device "$DEVICE" --message '打开设置，确认蓝牙是否开启' --json
```

### 按描述定位图形按钮

开启识图后，对话模型可以调用 `locate`。服务把当前截图和目标描述交给定位模型，定位请求不带对话历史、技能正文或操作工具。候选编号仅对本次观察有效。定位本身不会操作手机，点击前服务会重新匹配图像并检查窗口。

例如，读取搜索结果时，模型可以选择带文字的控件，或请定位模型查找没有标签的搜索图标。如果需要的结果已经可见，模型可以直接回答。若双列列表的读取顺序很重要，请在指令中注明。

默认复用当前对话模型进行视觉定位。使用 DeepSeek 时，默认模型 `deepseek-flash` 支持截图输入。服务端须允许图片输入（单模型环境变量 `OMU_ALLOW_MODEL_IMAGES=true`），调用方也须开启 `--vision` 或 `useImages: true`。关闭识图时仍可使用本地 OCR 和已启用的 IconLens。旧版仅限本机的 `/locate` 诊断命令已停用，其参数不会转给远程模型。

如果需要单独的视觉模型，可在 `OMU_MODEL_PROFILES` 中将主模型的 `locatorProfile` 指向另一配置的 ID。两个配置都须允许接收截图。省略 `locatorFormat` 时，定位模型返回候选编号 `{"ref":"i2"}`、归一化坐标 `{"x":0.87,"y":0.09}` 或 `null`。显式设置 `locatorFormat: "point-1000"` 时，返回千分制整数坐标对或 `[-1,-1]`。

可用 `node scripts/locator-eval.mjs https://api.deepseek.com deepseek-flash` 评测视觉定位。需配置 `DEEPSEEK_API_KEY`。评测会将合成画面发送给指定模型并产生 API 费用。

## Agent 自主导航

`agent` 按任务文件让模型逐步操作手机。主机只执行任务允许的动作，并根据新的观察独立核对检查点。用 `--repeat` 指定运行 1 至 100 轮，用 `--output <目录>` 保存 JSON 报告。

通过 `--model-profile` 选择宿主授权的模型配置。省略时使用宿主默认配置。服务启动时读取 `OMU_MODEL_BASE_URL`、`OMU_MODEL` 和 `OMU_MODEL_KEY_ENV`，模型密钥也在宿主配置。要允许默认模型查看截图，启动服务前设置 `OMU_ALLOW_MODEL_IMAGES=true`。多模型配置可用 `OMU_MODEL_PROFILES` 指定 JSON 数组。

对于支持长上下文的模型，可设置 `OMU_MODEL_CONTEXT_TOKENS=1000000`，或在模型配置或工作台的 `desktop-settings.json` 中设置 `"contextTokens": 1000000`。重启本机服务后生效。工作台会为单次回复预留 1536 个 token，再按每个 token 约 3 个 UTF-8 字节估算输入预算。实际限制由模型服务决定。未配置时，对话的估算输入上限为 128,000 字节，其中历史工具交互最多占 64,000 字节。

模型服务报告回复被截断时，工作台会丢弃这次回复中的工具调用。下一次决策可在剩余空间内临时使用最多 3072 个回复 token。若已配置上下文窗口且请求包含图片，仍沿用原额度。

服务会计入工具参数定义，并根据缩放后的图片尺寸估算图像开销。遇到控件密集的页面，对话优先保留与指令匹配的控件、新出现的标签、本机识别文字和近期笔记。裁剪控件时会同步移除工具参数中的对应引用。如果上下文无法同时容纳截图和本轮请求，对话会改用原生控件和本机文字识别。

对话会根据用户语言选用中文或英文提示，每轮只加入与当前工具和证据相关的规则。用户目标、屏幕内容和技能指引单独传递，不会写入系统指令。前台应用名只能证明当前打开的应用。

在仓库根目录运行 `npm run eval:prompts` 可离线比较系统提示和完整请求的大小。评估使用模拟设备和模型回复，不向在线模型发请求。输出以 UTF-8 字节计量，实际 token 用量和任务成功率需要单独评测。

下例从 Android 简体中文设置首页打开搜索，其他设备换用对应的任务文件：[Android](../../examples/tasks/agent-open-search-android.json) · [鸿蒙](../../examples/tasks/agent-open-search-harmony.json) · [iPhone](../../examples/tasks/agent-open-search-ios.json)。这个任务使用视觉定位，所选模型需要支持图像和函数调用。

```sh
node dist/cli.js launch --device "$DEVICE" --app settings
node dist/cli.js agent --device "$DEVICE" --task examples/tasks/agent-open-search-android.json --vision --json
```

检查点全部通过时返回成功。遇到无法自主处理的阻碍、权限不足、模型或设备故障、预算耗尽时，返回失败及原因。

### 任务文件与视觉定位

[跨应用往返示例](../../examples/tasks/agent-switch-roundtrip-android.json) 从微信切到抖音再回到微信。请在两款应用都已安装且允许测试的手机上运行。只需要前台验证时，使用 `"foreground": true` 代替 `target` 和 `state`。`afterAction` 必须是切换或启动相同目标包的操作。Android 可另用 `window` 限定 Activity。服务检查动作回执和两次前台观察。只核对应用时不能据此声称已打开某个栏目、找到内容或提交搜索。要验证页面内容，仍需单独的控件或读屏证据。

Android 简体中文微信的原生树不可用时，可使用受限的本地导航。可在 `actions` 中加入 `{"name":"discover","app":"com.tencent.mm","route":"wechatDiscovery"}`，并在 `checkpoints` 中加入 `{"name":"verified","app":"com.tencent.mm","route":"wechatDiscovery","afterAction":"discover"}`。每种路线最多使用一次，配对时省略 `step`、`visual` 和控件选择器。此类任务在微信内仅允许受限导航、启动或切换应用。模型不会收到屏幕图像或聊天文字。

- `wechatHome` 核验微信主界面底栏。仅当刚从其他应用切到微信且已确认恢复到没有活动输入框的 `ChattingUI` 时，才可执行一次返回。不会从搜索页自动返回。
- `wechatDiscovery` 核验「发现」底栏，必要时选中，再检查选中状态和「视频号」「扫一扫」入口。
- `wechatSearch` 必须在「发现」页找到「搜一搜」入口并核验独立的搜一搜页面。找不到入口时停止。
- `wechatGlobalSearch` 通过「发现」页的放大镜进入并核验全局搜索页。两种搜索路线都不会输入查询词。

[Android 超时恢复示例](../../examples/tasks/agent-settings-recovery-android.json) 使用华为 Android 10 简体中文设置中的“显示和亮度”页面作为起点。先核对页面和控件名称。示例会等待不存在的条目，核实超时后返回设置首页，再重新进入“显示和亮度”并核对两项内容。模型可能选错操作，请在测试设备上运行。

为验证异常恢复，可在检查点加 `"afterOutcome": "WAIT_TIMEOUT"`。此时 `afterAction` 必须指向同一应用中的 `waitFor`，目标选择器相同且状态相反。例如等待某控件出现超时后，必须连续两次核实该控件仍不可见。处于该应用时，模型必须先执行指定的等待，才可走后续路径。若等待意外成功，运行返回 `UNEXPECTED_WAIT_RESULT`。仅在目标确实要求验证超时时使用此选项，普通任务省略。

任务 JSON 包含 `schemaVersion: 1`、`id`、`goal`、允许的前台 `apps`、命名的 `actions`、有序 `checkpoints`，以及可选的 `limits.turns`（默认 20，最多 100）、`limits.ms`（默认 120000，最多 600000）。每个动作指定所在 App 和一项允许的设备操作。检查点指定所需动作 `afterAction`、目标 App、控件及所需状态。

对于需要看图才能定位的控件（例如画布），在动作中声明 `visual: true`，并用 `id` 或 `label` 唯一指定控件。启用 `--vision` 后，模型可以用 `request_view` 请求该控件区域的截图。若配置了独立定位模型，服务只将这块截图和从动作名称提取的描述交给它。建议坐标只在当前观察中有效。主模型核对截图后可用 `tap_visual` 选择区域内的点击位置，主机会将其换算成设备坐标。

## 诊断与恢复

`doctor` 依次检查连接、工具链、会话和界面读取，报告设备能否控制（`controllable`）和待核对动作（`pendingActions`），失败时给出错误码和处理提示。桌面工作台的「连接诊断」执行同样的检查。

按 Ctrl+C 会请求服务取消，并等待运行结束。同一台设备只能有一个活动操作，第二个命令会收到 `DEVICE_BUSY`。动作已发出而回执丢失时，服务返回 `ACTION_OUTCOME_UNKNOWN`。此时用 `doctor` 查看待核对动作，采集新画面并通过 API 确认处理结果，之后才能继续写操作。 [调度、取消与故障恢复](api-design.md#调度取消与故障恢复)
