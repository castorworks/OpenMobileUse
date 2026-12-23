# 仓库开发约定

## 核心目标：LLM 驱动的自主任务执行

- OpenMobileUse 的核心能力是让用户或外部 Agent 用自然语言委托手机任务。内置智能体负责理解目标、规划步骤、感知实时页面、决定并执行动作、验证结果、从异常中恢复并整理答案。
- 以用户目标是否达成为完成标准。动作成功只说明执行了该步骤。智能体应依据可核验的页面状态、操作回执和已采集信息判断进度，明确报告未完成部分、结果不确定的操作和需要用户介入的原因。
- 优先提升复杂任务完成率、跨应用泛化能力和执行可靠性，同时关注耗时及模型调用成本。评测应覆盖从自然语言目标到最终结果的完整链路。

## API First 开发原则

- 独立服务及其公开 API 是核心交付形式，Skill 是外部 Agent 的主要接入入口。默认由调用方提交目标、约束和必要参数，由服务端智能体自主执行。CLI、SDK 和 MCP 应复用同一套任务契约。
- 通用设备操作、页面感知、任务执行、脚本管理及运行管理能力优先在服务端实现，并提供稳定、可供程序调用的接口。
- Desktop 是可选的设备管理、调试、示范录制和可视化客户端。核心业务逻辑不得依赖 Electron、Desktop 生命周期或桌面界面。
- 页面感知和原子动作是智能体的执行基础。保留无需配置模型即可独立调用的能力，支持调试、测试和外部程序直接控制设备。
- 新增核心能力时，同步考虑 API 契约、CLI 调用、外部 Skill 使用、自动化测试及 Windows 与 macOS 兼容性。

## Windows 与 macOS 兼容性

**Windows 和 macOS 都是必须支持的桌面主机平台。** 本要求适用于整个仓库，包括桌面工作台、CLI、设备连接、构建脚本和依赖变更。

- 对话执行、画面识别、脚本录制、管理和重放等通用功能必须在两端可用。两端应使用同一套录制格式，使一台主机录制的脚本能在另一种主机系统上对兼容的手机重放。
- 优先使用跨平台 API。用 `node:path` 拼接路径，用 `path.delimiter` 处理 `PATH`，通过可执行文件和参数数组启动进程。引入原生依赖时，确认它支持两端的安装和运行。
- 将系统专属实现放在平台或能力检测之后。通用功能使用系统专属优化时，必须提供另一端可用的实现。例如 macOS 可使用 Apple Vision，Windows 可使用多模态模型识图。对于确实依赖特定主机的功能，如通过 Xcode 签名并连接 iPhone，应在界面和文档中说明限制，并保证其他功能可以正常启动和使用。
- 验证涉及运行行为的改动时，在 Windows 和 macOS 上分别构建，并走通受影响的用户操作。涉及录制格式时，还要验证跨主机重放及已有脚本的兼容性。交付时分别说明两端的验证结果。缺少某一端的运行环境时，明确标注该端尚未实测。

## Shell Execution and Anti-Hanging Rules

### 1. General Principles

- Always prefer non-interactive, deterministic, self-terminating commands.
- Execute complete and syntactically valid commands in a single invocation.
- Never leave commands waiting indefinitely for input, confirmation,
  additional syntax, or external resources.
- Prefer direct command execution over interactive terminal sessions.
- Avoid allocating a TTY or PTY unless explicitly required.
- Prefer simple, readable commands over complex shell expressions.
- Prefer dedicated file editing and execution tools when available.
- Never assume that a command will terminate automatically.
- Verify exit status and relevant output after execution.

### 2. Disable Interactive Pagers

- Disable interactive pagers for all automated shell commands.
- Apply the following environment variables where applicable:
  - PAGER=cat
  - GIT_PAGER=cat
  - SYSTEMD_PAGER=cat
  - AWS_PAGER=""
  - MANPAGER=cat
  - PSQL_PAGER=cat
  - GH_PAGER=cat
- Always use `git --no-pager` for Git commands.
- Use `--no-pager` or equivalent options whenever supported.
- Use `aws --no-cli-pager` for AWS CLI v2.
- Never invoke `less`, `more`, `most`, or other interactive pagers.
- Limit large output using native options, `head`, or `tail`.

### 3. Shell Syntax and Quoting

- Ensure all quotes, parentheses, brackets, braces, and command
  substitutions are properly balanced and closed.
- Avoid nested quoting and complex escaping.
- Avoid multiline shell commands when a simpler alternative exists.
- Never submit incomplete commands.
- Never split a command across multiple terminal interactions.
- Never leave trailing backslashes or dangling shell operators.
- Avoid backtick command substitution. Prefer `$()`.
- Avoid `eval` and dynamically constructed shell commands.
- Avoid unnecessary nested `bash -c`, `sh -c`, or `zsh -c` calls.
- Quote file paths and variables correctly.
- Prefer passing arguments directly instead of interpolating shell strings.
- Validate complex shell scripts with `bash -n` or `zsh -n`
  before execution when appropriate.

### 4. Heredocs and Inline Scripts

- Avoid heredocs (`<<EOF`, `<<'PY'`, etc.) whenever possible.
- Avoid here-strings (`<<<`) when simpler alternatives exist.
- Never use heredocs through interactive terminal typing.
- Use `python3 -c` for short, simple Python expressions.
- Use `node -e` for short, simple JavaScript expressions.
- Use temporary script files for multiline or complex scripts.
- Create temporary files using dedicated file tools or `mktemp`.
- Avoid generating complex source code through shell echo commands.
- Clean up temporary files created during execution.

If a heredoc is unavoidable:

- Submit the entire heredoc in a single tool invocation.
- Use a quoted delimiter unless expansion is explicitly required.
- Use a unique delimiter that does not occur in the content.
- Place the closing delimiter on its own line.
- Never indent the closing delimiter or add trailing whitespace.
- Never split heredoc content across multiple tool calls.

### 5. Standard Input and Interactive Sessions

- Avoid commands that implicitly wait for standard input.
- Redirect stdin from `/dev/null` when no input is required.
- Provide explicit input when a command requires stdin.
- Never invoke a bare interpreter or interactive REPL unless requested.
- Avoid interactive shells, editors, debuggers, and terminal applications.
- Never open `vim`, `vi`, `nano`, `emacs`, or similar interactive editors.
- Avoid commands such as `read`, `select`, and `pause`.
- Avoid clipboard-dependent or terminal-dependent workflows.
- Do not wait for keyboard input that cannot be provided automatically.
- Do not use `yes` to blindly answer interactive prompts.
- Never bypass required authentication or safety confirmations.

### 6. Git Commands

- Always use `git --no-pager`.
- Set `GIT_TERMINAL_PROMPT=0` for unattended Git operations.
- Use `git --no-pager log --oneline -n 20` for recent history.
- Use bounded output for large diffs and logs.
- Use `git commit -m` or `git commit -F` when committing.
- Avoid commands that automatically open an editor.
- Avoid interactive rebase, patch selection, and interactive staging
  unless explicitly required.
- Disable external diff tools when unnecessary using `--no-ext-diff`.
- Never wait indefinitely for credentials, SSH passphrases,
  signing prompts, or editor input.
- Do not disable commit signing or security checks to avoid prompts.
- Never perform destructive Git operations without authorization.
- Preserve existing user changes and untracked files.

### 7. Programming Languages and Build Tools

- Never invoke bare `python`, `python3`, `node`, `ruby`, `php`,
  `irb`, `jshell`, or similar interpreters without an explicit task.
- Use explicit script paths or inline execution flags.
- Avoid interactive debuggers such as `pdb`, `ipdb`, and `gdb`
  unless explicitly requested.
- Disable watch mode for automated builds and tests.
- Prefer single-run test commands.
- Use non-interactive or CI modes when supported and appropriate.
- Avoid starting development servers in the foreground.
- Ensure build and test processes terminate after completion.
- Avoid commands that indefinitely wait for file changes.

### 8. Package Managers

- Prefer non-interactive package manager operations.
- Use `pip --no-input` where applicable.
- Avoid interactive project initialization commands.
- Use explicit package names and versions when required.
- Avoid commands that unexpectedly install packages or modify
  dependency files.
- Do not automatically accept license agreements.
- Do not automatically approve destructive installation,
  removal, upgrade, or overwrite operations.
- Apply reasonable network and execution timeouts.
- Respect existing lockfiles and project package manager choices.

### 9. Docker, Kubernetes, and Remote Execution

- Avoid `docker run -it` and `docker exec -it`.
- Avoid `kubectl exec -it`.
- Use `docker compose exec -T` for non-interactive execution.
- Use bounded log output such as `docker logs --tail 100`.
- Avoid `docker logs -f` and `kubectl logs -f` unless requested.
- Avoid indefinite `kubectl get --watch` operations.
- Specify timeouts for readiness checks and rollout operations.
- Use `ssh -o BatchMode=yes -o ConnectTimeout=10 -T`
  for unattended remote commands.
- Always provide an explicit remote command when using SSH.
- Avoid interactive SSH sessions.
- Never disable SSH host key verification to suppress prompts.
- Do not automatically accept unknown host keys.

### 10. Databases

- Always execute explicit queries in non-interactive mode.
- PostgreSQL: use `psql -X -w -P pager=off -c`.
- MySQL: use `mysql --batch -e`.
- SQLite: use `sqlite3 -batch` with an explicit SQL statement.
- Redis: use `redis-cli` with an explicit command.
- MongoDB: use `mongosh --quiet --eval`.
- Avoid opening interactive database consoles.
- Apply query timeouts and result limits where appropriate.
- Avoid unbounded queries against large datasets.
- Never expose credentials in command arguments or output.
- Do not execute destructive queries without authorization.

### 11. Network Requests

- Always apply reasonable connection and request timeouts.
- Prefer `curl -fsSL --connect-timeout 10 --max-time 60`
  for ordinary HTTP requests.
- Use bounded retries with appropriate backoff.
- Never retry indefinitely.
- Avoid retrying non-idempotent operations unless safe.
- Avoid indefinite network listeners or connections.
- Use bounded `ping` requests such as `ping -c 4`.
- Avoid interactive authentication flows unless required.
- Never disable TLS certificate verification to avoid failures.

### 12. Long-Running Commands and Streaming

- Avoid unbounded commands unless explicitly requested or
  necessary for the task.
- Avoid:
  - `tail -f`
  - `watch`
  - `top`
  - `htop`
  - `less`
  - `docker logs -f`
  - `kubectl logs -f`
  - `journalctl -f`
  - `git log` without appropriate output limits
  - indefinite `ping`
  - infinite loops
  - test watch modes
  - foreground development servers
- Prefer bounded alternatives:
  - `tail -n 100`
  - `head -n 100`
  - `docker logs --tail 100`
  - `kubectl logs --tail=100`
  - `journalctl --no-pager -n 100`
  - `git --no-pager log --oneline -n 20`
- Use finite loops, bounded polling, and explicit deadlines.
- Never wait indefinitely for a process to produce output.

### 13. Timeouts and Execution Limits

- Apply execution timeouts using the execution tool's native
  timeout mechanism whenever available.
- Distinguish polling intervals from actual execution timeouts.
- Use the following default timeout guidelines:
  - Simple local commands: 10 seconds.
  - File searches and repository inspection: 30 seconds.
  - Network requests: 60 seconds.
  - Dependency installation: 5 minutes.
  - Builds and test suites: 10 minutes.
- Adjust timeouts according to workload and observed progress.
- Do not terminate healthy long-running tasks solely because
  they exceed a default timeout.
- Prefer command-specific timeout options.
- Do not assume GNU `timeout` exists on macOS.
- Use `gtimeout` only when available.
- Use a portable timeout mechanism when necessary.
- Avoid unlimited retries and indefinite polling.
- Do not confuse missing output with a hung process.

### 14. Background Processes

- Start background processes only when necessary.
- Track the PID, purpose, working directory, and log location
  of every background process started by the agent.
- Redirect stdin and output appropriately.
- Verify successful startup using bounded readiness checks.
- Never wait indefinitely for a service to become ready.
- Stop temporary background processes when no longer needed.
- Never leave orphaned processes or unnecessary servers running.
- Never terminate unrelated processes.
- Avoid broad process termination commands such as
  `killall` or unrestricted `pkill`.
- Prefer graceful termination before forced termination.
- Preserve services that the user explicitly wants to keep running.

### 15. Output Control

- Limit excessive command output.
- Prefer native filtering and pagination options.
- Use targeted searches instead of dumping entire files.
- Avoid printing large binary files or generated artifacts.
- Avoid recursive searches across unnecessary directories.
- Exclude dependency directories and build outputs when appropriate.
- Redirect large output to temporary files when necessary.
- Preserve relevant error messages and exit codes.
- Do not allow output truncation to hide command failures.
- Avoid masking failures through pipelines.

### 16. Prompt Detection and Recovery

Immediately detect unexpected interactive prompts, including:

- `dquote>`
- `quote>`
- `bquote>`
- `heredoc>`
- `cmdsubst>`
- `pipe>`
- `subsh>`
- `for>`
- `while>`
- `if>`
- `function>`
- `>`
- `>>>`
- `...`
- `(END)`
- `--More--`
- `Press ENTER to continue`
- `Press any key to continue`
- `[y/N]`
- `[Y/n]`
- `Password:`
- `Enter passphrase`
- `Username:`
- `Are you sure you want to continue connecting`

When an unexpected prompt is detected:

1. Confirm that the output represents an active prompt.
2. Never wait for the prompt to resolve automatically.
3. Exit pagers using `q`.
4. Cancel incomplete shell commands using Ctrl+C.
5. Exit unexpected REPLs using their appropriate exit mechanism.
6. Cancel unexpected authentication or confirmation prompts.
7. Verify that control has returned to the shell.
8. Identify the root cause.
9. Rewrite the command using a simpler non-interactive approach.
10. Retry only when safe and necessary.

Never blindly send keystrokes, passwords, confirmations,
or additional commands into an unknown terminal state.

### 17. Hung Command Recovery

If a command appears stuck:

1. Check whether the process is still running.
2. Inspect available output, logs, and process state.
3. Determine whether it is waiting for input, a pager,
   a lock, a network response, or legitimate processing.
4. Check for measurable progress before interrupting.
5. Cancel unexpected interactive commands promptly.
6. Use graceful termination when appropriate.
7. Force termination only as a last resort and only for
   processes owned by the current task.
8. Verify whether the command produced partial side effects.
9. Retry using a corrected approach when safe.
10. Report the blocker if no safe alternative remains.

- Never repeatedly execute the same hanging command unchanged.
- Never retry a potentially destructive operation without
  checking whether it already succeeded.
- Never create duplicate processes while a previous execution
  is still active.
- Never poll an inactive or blocked session indefinitely.

### 18. macOS and Zsh Compatibility

- Respect the actual operating system and active shell.
- Prefer portable POSIX-compatible commands where practical.
- Do not assume GNU utilities or GNU-specific flags are available.
- Account for BSD implementations of `sed`, `date`, `find`,
  `stat`, `xargs`, and other macOS utilities.
- Avoid relying on shell aliases, custom functions, or plugins.
- Avoid unquoted glob patterns that may trigger Zsh errors.
- Avoid shell startup files when unnecessary.
- Prefer explicit executable names and arguments.
- Do not permanently modify `.zshrc`, `.bashrc`, shell profiles,
  or global system configuration unless explicitly requested.

### 19. Safety and Exceptions

- These rules apply to automated command execution by default.
- Explicit user requests for interactive sessions, monitoring,
  development servers, or long-running tasks take precedence.
- Preserve required security checks and authorization boundaries.
- Never bypass authentication, permissions, or safety mechanisms
  merely to prevent a command from hanging.
- Never sacrifice correctness or data integrity for convenience.
- Prefer safe failure with a clear explanation over indefinite
  waiting or unsafe automatic confirmation.
