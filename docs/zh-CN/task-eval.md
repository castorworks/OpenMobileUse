# 手机任务评测

[English](../task-eval.md) · 简体中文

在仓库根目录离线检查[样例清单](../../examples/benchmarks/settings.json)。默认命令只读取清单并打印摘要和任务 ID，不连接服务、手机或模型。

```sh
npm run eval:tasks
node scripts/task-eval.mjs --manifest examples/benchmarks/settings.json --dry-run
```

## 真机运行

用 `npm run build` 构建，按 [CLI 说明](cli.md)配置服务、模型和 `OMU_API_TOKEN`。令牌需要目标设备权限以及 `devices:read`、`runs:submit`、`runs:read`、`runs:cancel`、`conversations:write`。要评测技能发现，再授权 `guides:read`。用 `node dist/cli.js devices --json` 刷新设备，解锁测试手机并停在桌面。评测期间请独占这台手机。

将 `DEVICE_UUID` 换成选定设备的 ID。以下命令**会实际操作这台手机**。样例先读取前台应用 ID，再打开系统设置并返回桌面，不要求修改设置。模型仍有可能误操作。请使用测试账号，先审阅自定义清单的所有指令，并在场观察。

```sh
node scripts/task-eval.mjs --live --device DEVICE_UUID --repeat 3 --output report.json
```

可用 `--model-profile NAME` 指定服务的模型配置，用 `--vision` 允许模型在服务许可时接收截图。对比不同版本时请保持两项配置一致。`--repeat` 将清单按顺序执行 1 至 100 轮。每个任务新建一次对话，前后分别采集手机画面。断言失败、对话未完成、观测不可用或接口异常时停止整个清单。评测器不会自动重置手机、重发动作或确认待核对操作。

服务按原有保留策略保存对话和画面产物。对话录制关闭。报告保留用于排查的运行 ID，省略任务原文、回答、画面内容、设备 ID 和凭据。可选的报告文件必须是新文件。

## 自定义任务

用 `--manifest FILE` 指定 UTF-8 JSON 文件。每个任务包含唯一的小写 ID、自然语言指令、起始和终态条件。下面的例子假设设置里能看到对应文字。请先采集测试机画面，按实际控件名称调整。

```json
{
  "schemaVersion": 1,
  "tasks": [
    {
      "id": "display",
      "message": "进入显示页面，保持所有设置不变。",
      "before": { "app": "$settings", "controls": [{ "label": "显示" }] },
      "expect": { "app": "$settings", "controls": [{ "label": "亮度" }] }
    }
  ]
}
```

- `app` 可以填应用 ID、当前手机平台的系统设置 `$settings`，或整次评测第一次采集时的前台应用 `$initial`。默认样例要求第一次采集时位于桌面。
- 只读取当前画面的任务可设置 `readOnly: true`，评测器将请求中的 `constraints.mode` 设置为 `observe`。省略该字段或设置为 false 时沿用服务默认行为。
- 每个控件必须通过 `id` 或 `label` 唯一匹配非敏感节点。两者可以组合，也可以加 `role`。可选的 `checked`、`enabled`、`value` 都核对同一个节点。所有控件都要匹配。
- 导航开始前已在终点时停止。往返任务拆成去程和回程，分别验收中间页和最终页。读取类任务可加 `answer`，填写准确的预期回答，或使用 `$app` 核对最终前台应用 ID。忽略回答首尾空白，此时允许画面不变。

## 判读报告

服务返回成功且独立验收通过才计成功。服务返回成功但终态或答案不符计误报。缺少稳定画面或动作结果未知时计未核实。即使终态匹配，需要人工复核也不计成功。评测只核验声明的状态和回答，无法证明其他设置都没变。

| 字段 | 含义 |
| --- | --- |
| `planned`、`attempted`、`scored` | 计划任务数、尝试提交的对话数、拿到有效终态证据的对话数。评测提前停止时请先看覆盖范围。 |
| `successRate` | 成功数除以尝试数，分母包含未核实的尝试。 |
| `falsePositiveShare` | 误报数除以有独立证据且服务声称成功的次数。分母为零时返回 `null`。 |
| `p50Ms`、`p95Ms` | 客户端从提交到收到终态的对话耗时，按最近秩法取分位数，排除前后独立采集。 |
| `modelCalls`、`missingModelCalls` | 包含初始运行与自动续跑的模型调用总次数。任一轮缺少调用次数时，整次尝试记为缺失，不纳入总数。 |
| `tokenUsage.reportedCalls` | 同时返回有效输入和输出 token 数的调用次数，可与 `modelCalls` 对照判断统计覆盖率。 |
| `tokenUsage.promptTokens`、`tokenUsage.completionTokens` | 上述调用的输入和输出 token 总数，包含返回用量的拒答和截断响应。 |
| `tokenUsage.cachedTokens`、`tokenUsage.cacheMissTokens` | 命中和未命中缓存的输入 token 数。两个字段分别判断，只有全部用量回执都包含该字段才汇总显示。 |

每条任务记录和整套评测的汇总都在收到至少一份有效用量回执后显示 `tokenUsage`。失败的尝试及自动续跑的已知用量均计入。字段缺失表示数值未知。例如，`modelCalls` 为 6、`reportedCalls` 为 4 时，用量合计只覆盖其中 4 次。CLI 采用相同的字段，按对话分段或 Agent 轮次列出用量，并在顶层汇总。

离线检查通过或全部任务通过时退出码为 0，任务失败或未完成时为 1，配置错误时为 2。构建后可运行 `node --test test/integration/task-eval.test.mjs`，通过本机模拟 HTTP 服务验证接线和负例，无需手机。
