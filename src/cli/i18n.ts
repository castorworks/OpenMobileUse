import { stepUsage, stepUsageNotes } from './steps.js';

const english = {
  environment: 'Environment: OMU_API_URL (default local service discovery or http://127.0.0.1:18765) and OMU_API_TOKEN',
  language: 'Use --lang <en|zh-CN> or OMU_LANG to choose the CLI language.',
  stepNotes: stepUsageNotes,
  coordinateHelp: 'Coordinate gestures and editMenu require --observation from inspect.',
  commands: {
    serve: 'Start the Open Mobile Use service.',
    auth: 'Create or revoke a service access token.',
    devices: 'List devices known to the service.',
    skills: 'List installed skills and versions.',
    doctor: 'Check whether the device can be controlled.',
    inspect: 'Capture the device screen and controls.',
    run: 'Run a skill file, an installed skill or a legacy script on the device.',
    chat: 'Control the device and optionally export the confirmed steps as an API skill.',
    agent: 'Run an Agent task on the device.',
    tap: 'Tap a control or a point on the device screen.',
    longPress: 'Hold and release a point once.',
    doubleTap: 'Tap the same point twice in one gesture.',
    drag: 'Hold, move and release an item.',
    placeCursor: 'Tap a point inside the focused text field.',
    editMenu: 'Choose a visible text editing command.',
    swipe: 'Swipe between two points on the device screen.',
    input: 'Enter text in a device input field.',
    launch: 'Launch an app on the device.',
    goHome: 'Go to the phone’s home screen.',
    prepare: 'Wake the device and dismiss a verified swipe-only lock screen.',
    switchApp: 'Bring an app to the foreground and verify it.',
    dismissKeyboard: 'Hide the on-screen keyboard and verify that it closed.',
    back: 'Navigate back on the device.',
    waitFor: 'Wait for a control to appear or disappear.',
  },
  invalidLanguage: '--lang requires en or zh-CN',
  deviceRequired: '--device must be an ID from omu devices',
  outputPathRequired: '--output requires a path',
  credentialsOnHost: 'Configure model endpoints and credentials on the host, then select --model-profile',
  conflictingModelOptions: 'Specify only --model-profile',
  modelProfileRequired: '--model-profile requires a profile ID',
  chatOrAgentOptions: '--vision and --model-profile require chat or agent',
  chatOnlyOption: '--message requires chat',
  inspectOnlyOption: '--include-layout requires inspect',
  repeatScope: '--repeat requires run or agent',
  repeatRange: '--repeat must be 1..100',
  coordinateObservationRequired: 'Coordinate gestures and editMenu require --observation from inspect',
  inspectOutputRequired: '--output is required for inspect',
  scriptRequired: 'run requires --skill-file <file>, --skill <id>@<version> or --script <file>',
  invalidSkill: 'Use run --skill <id>@<version> without --script',
  invalidSkillArgs: 'Use --skill-args with --skill or --skill-file and a JSON object containing string values.',
  chatMessageRequired: 'chat requires --message (1–2000 characters)',
  chatInvalidOptions: 'chat does not accept --task or --script',
  recordingExists: 'Skill output already exists',
  agentTaskRequired: 'agent requires --task <registered ID or task.json>',
  bluetoothVisionUnsupported: 'Bluetooth Agent does not accept --vision',
};

const chinese: typeof english = {
  environment: '环境变量：OMU_API_URL（默认发现本地服务，或使用 http://127.0.0.1:18765）和 OMU_API_TOKEN',
  language: '使用 --lang <en|zh-CN> 或 OMU_LANG 选择命令行语言。',
  stepNotes: 'Android 上有重复控件 ID 时，tap 和 waitFor 支持 --id <id> --role <role> --within <卡片名称> [--card-x <0..1> --card-y <0..1>]。\n--ability 和 --module 仅用于鸿蒙。单步命令均支持 [--observation <observationId>] [--json]。',
  coordinateHelp: '坐标手势和 editMenu 须用 --observation 传入 inspect 返回的观察 ID。',
  commands: {
    serve: '启动 Open Mobile Use 服务。',
    auth: '创建或撤销服务访问令牌。',
    devices: '列出服务发现的设备。',
    skills: '列出已安装的技能和版本。',
    doctor: '检查设备能否被控制。',
    inspect: '采集设备截图和控件信息。',
    run: '在设备上运行技能文件、已安装技能或旧脚本。',
    chat: '通过自然语言控制设备，可将已确认的步骤导出为 API 技能。',
    agent: '在设备上执行 Agent 任务。',
    tap: '点击设备屏幕上的控件或坐标。',
    longPress: '长按指定位置后松开。',
    doubleTap: '在指定位置双击一次。',
    drag: '按住目标，移动到指定位置后松开。',
    placeCursor: '在已聚焦的输入框内点按一次，尝试移动光标。',
    editMenu: '在已显示的编辑菜单中选择命令。',
    swipe: '在设备屏幕的两个坐标之间滑动。',
    input: '在设备的输入框中输入文字。',
    launch: '在设备上启动应用。',
    goHome: '返回手机主屏幕。',
    prepare: '唤醒设备并在确认无需身份验证时上滑解锁。',
    switchApp: '切换应用并验证前台应用。',
    dismissKeyboard: '收起软键盘并确认已隐藏。',
    back: '执行设备返回操作。',
    waitFor: '等待控件出现或消失。',
  },
  invalidLanguage: '--lang 需要 en 或 zh-CN',
  deviceRequired: '--device 必须使用 omu devices 返回的设备 ID',
  outputPathRequired: '--output 需要文件或目录路径',
  credentialsOnHost: '请在服务宿主配置模型端点和凭据，再使用 --model-profile 选择模型配置',
  conflictingModelOptions: '请只指定 --model-profile',
  modelProfileRequired: '--model-profile 需要模型配置 ID',
  chatOrAgentOptions: '--vision 和 --model-profile 仅用于 chat 或 agent',
  chatOnlyOption: '--message 仅用于 chat',
  inspectOnlyOption: '--include-layout 仅用于 inspect',
  repeatScope: '--repeat 仅用于 run 或 agent',
  repeatRange: '--repeat 必须是 1 到 100 之间的整数',
  coordinateObservationRequired: '坐标手势和 editMenu 须用 --observation 传入 inspect 返回的观察 ID',
  inspectOutputRequired: 'inspect 需要通过 --output 指定输出目录',
  scriptRequired: 'run 需要通过 --skill-file 指定技能文件、--skill 指定已安装技能，或 --script 指定旧脚本',
  invalidSkill: '请使用 run --skill <技能 ID>@<版本号>，不能同时指定 --script',
  invalidSkillArgs: '请配合 --skill 或 --skill-file 使用 --skill-args，参数必须是值为字符串的 JSON 对象。',
  chatMessageRequired: 'chat 需要通过 --message 提供 1 到 2000 个字符的指令',
  chatInvalidOptions: 'chat 不支持 --task 或 --script',
  recordingExists: '要导出的技能文件已存在',
  agentTaskRequired: 'agent 需要通过 --task 指定已注册的任务 ID 或 task.json 文件',
  bluetoothVisionUnsupported: '蓝牙 Agent 任务不支持 --vision',
};

export const cliMessages = { en: english, 'zh-CN': chinese };
export type CliLocale = keyof typeof cliMessages;
export type CliMessages = typeof english;

function matchLocale(value?: string): CliLocale | undefined {
  const language = /^(en|zh)(?:[-_][a-z0-9]{1,8})*(?:\.[a-z0-9-]+)?(?:@[a-z0-9_-]+)?$/i.exec(value?.trim() ?? '')?.[1].toLowerCase();
  if (language === 'en') return 'en';
  if (language === 'zh') return 'zh-CN';
}

export function defaultCliLocale(env: NodeJS.ProcessEnv): CliLocale {
  const host = env.LC_ALL || env.LC_MESSAGES || env.LANG || new Intl.DateTimeFormat().resolvedOptions().locale;
  return matchLocale(env.OMU_LANG) ?? matchLocale(host) ?? 'en';
}

export function readCliLanguage(args: string[], fallback: CliLocale) {
  const remaining: string[] = [];
  let locale = fallback;
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (argument === '--') {
      remaining.push(...args.slice(index));
      break;
    }
    if (argument === '--lang' || argument.startsWith('--lang=')) {
      const value = argument === '--lang' ? args[++index] : argument.slice('--lang='.length);
      const selected = matchLocale(value);
      if (!selected) throw Error(cliMessages[locale].invalidLanguage);
      locale = selected;
    } else {
      remaining.push(argument);
    }
  }
  return { args: remaining, locale };
}

const serveUsage = 'omu serve [--host <address>] [--port <port>] [--state-dir <dir>] [--appium-mode <external|managed>] [--appium-url <url>] [--tls-cert <path> --tls-key <path>]';
const authUsage = `omu auth token create --subject <id> [--permissions <csv>] [--devices <csv>] [--state-dir <dir>]
omu auth token revoke <tokenId> [--state-dir <dir>]`;
const deviceStepUsage = stepUsage.replaceAll('<platform:id>', '<deviceId>');
const deviceUsage = `omu devices --json
omu skills --json
omu prepare --device <deviceId> --json
omu doctor --device <deviceId> --json
omu inspect --device <deviceId> --output <dir> [--include-layout]
omu run --device <deviceId> --skill-file <file.json> [--skill-args <json>] [--repeat 5] --json
omu run --device <deviceId> --script <file> [--repeat 5] [--output <dir>] --json
omu run --device <deviceId> --skill <id>@<version> [--skill-args <json>] [--repeat 5] [--output <dir>] --json
omu chat --device <deviceId> --message <request> [--vision] [--model-profile <id>] [--output <skill.json>] --json
omu agent --device <deviceId> --task <registered ID or task.json> [--vision] [--model-profile <id>] [--repeat 5] [--output <dir>] --json`;

export function cliHelp(messages: CliMessages) {
  return `${messages.environment}
${messages.language}
${serveUsage}
${authUsage}
${deviceStepUsage}
${messages.stepNotes}
${messages.coordinateHelp}
${deviceUsage}`;
}

export function cliCommandHelp(messages: CliMessages, command: string) {
  if (!Object.hasOwn(messages.commands, command)) return;
  const description = messages.commands[command as keyof CliMessages['commands']];
  const prefix = `omu ${command} `;
  const steps = deviceStepUsage.split('\n').filter((line) => line.startsWith(prefix));
  if (steps.length) {
    const notes = command === 'tap' || command === 'swipe' ? [messages.stepNotes, messages.coordinateHelp] : [messages.stepNotes];
    return [description, ...steps, ...notes, messages.language].join('\n');
  }
  const usage = [serveUsage, authUsage, deviceUsage].join('\n').split('\n').filter((line) => line.startsWith(prefix));
  return [description, ...usage, messages.language].join('\n');
}

const chineseErrors: Record<string, string> = {
  OPTION_NOT_SUPPORTED_FOR_STEP: '该步骤不支持传入的选项，请查看 --help',
  INVALID_DEVICE_OR_OBSERVATION: '请检查 --device 或 --observation',
  INVALID_STEP_ARGUMENT: '步骤参数无效，请查看 --help',
  SPECIFY_TEXT_OR_STDIN: '请在 --text 和 --stdin 中选择一种输入方式',
  ERR_PARSE_ARGS_INVALID_OPTION_VALUE: '选项缺少有效参数，请查看 --help',
  ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL: '命令包含多余的位置参数，请查看 --help',
  ERR_PARSE_ARGS_UNKNOWN_OPTION: '命令包含未知选项，请查看 --help',
  INVALID_PORT: '服务端口必须是 0 到 65535 之间的整数',
  INCOMPLETE_TLS_CONFIGURATION: '请同时提供 --tls-cert 和 --tls-key',
  INVALID_APPIUM_MODE: 'Appium 模式必须是 external 或 managed',
  INVALID_AUTH_COMMAND: '请使用 auth token create 或 auth token revoke',
  INVALID_SUBJECT: '请检查令牌的 --subject 参数',
  INVALID_TOKEN_ID: '请指定要撤销的令牌 ID',
  INVALID_PERMISSION: '令牌权限无效，请检查 --permissions',
  INVALID_DEVICE_ID: '设备 ID 无效，请检查 --devices',
  TOKEN_NOT_FOUND: '找不到指定的令牌',
  INVALID_API_LIMITS: 'OMU_API_LIMITS 中的服务限制无效',
  INVALID_MODEL_PROFILES: 'OMU_MODEL_PROFILES 中的模型配置无效',
  INVALID_MODEL_PROFILE: '服务的模型配置无效',
  HTTPS_REQUIRED: '在非本地回环地址上启动服务时须配置 HTTPS',
  SERVICE_ALREADY_RUNNING: '已有服务正在使用此状态目录',
  INVALID_REQUEST: '服务拒绝了无效的请求，请检查命令参数',
  INVALID_PARAMETER: '请求参数无效，请查看 --help',
  INVALID_SCRIPT: '脚本格式无效，请检查脚本文件',
  INVALID_STEP: '脚本步骤无效，请检查步骤的动作和参数',
  UNKNOWN_STEP: '服务不支持此步骤动作',
  INVALID_SELECTOR: '控件定位参数无效，请检查 --id、--label 和 --role',
  COORDINATE_OUT_OF_RANGE: '坐标必须在 0 到 1 之间',
  INVALID_APP_ID: '请通过 --app 提供有效的应用标识',
  INVALID_HARMONY_ENTRY: '应用入口无效。--ability 和 --module 仅用于鸿蒙',
  INVALID_WAIT: '等待条件无效，请检查控件定位参数、--state 或 --timeout-ms',
  INVALID_SWIPE: '滑动参数无效，请检查起止坐标和 --duration-ms',
  MISSING_TAP_TARGET: '请指定要点击的控件或坐标',
  MIXED_TAP_TARGET: '请在控件定位参数和坐标中选择一种点击方式',
  INVALID_INPUT_TEXT: '输入文字无效。清空文本时须使用 --replace',
  BACK_REQUIRES_IOS_NAVIGATION_SELECTOR_ONLY: '仅在 iOS 执行 back 时需要指定导航控件',
  HOME_UNAVAILABLE: '当前设备无法确认主屏幕',
};

const apiErrors: Record<string, Record<CliLocale, string>> = {
  SKILL_CHANGED: {
    en: 'The selected workflow changed before it could run. Review the current version before retrying.',
    'zh-CN': '所选技能或脚本在执行前发生了变化，请核对当前版本后重试。',
  },
  UNKNOWN_SKILL: {
    en: 'Use omu skills to check the installed skill IDs and versions.',
    'zh-CN': '用 omu skills 查看已安装的技能 ID 和版本。',
  },
  INVALID_SKILL: {
    en: 'Check the skill file, its references and its steps on the service host.',
    'zh-CN': '请在服务宿主上检查技能文件、引用和步骤。',
  },
  SKILL_PLATFORM_MISMATCH: {
    en: 'Select a compatible device or skill version.',
    'zh-CN': '请选择兼容的设备或技能版本。',
  },
  API_INVALID_URL: {
    en: 'Check OMU_API_URL. Use HTTPS or loopback HTTP.',
    'zh-CN': '请检查 OMU_API_URL，使用 HTTPS 或本地回环 HTTP 地址。',
  },
  API_TOKEN_REQUIRED: {
    en: 'Set OMU_API_TOKEN to your service access token.',
    'zh-CN': '请通过 OMU_API_TOKEN 设置服务访问令牌。',
  },
  API_TOKEN_INVALID: {
    en: 'Check the service access token in OMU_API_TOKEN.',
    'zh-CN': '请检查 OMU_API_TOKEN 中的服务访问令牌。',
  },
  API_UNREACHABLE: {
    en: 'Could not connect to the service. Check that omu serve is running and that the URL is correct.',
    'zh-CN': '无法连接服务。请确认 omu serve 正在运行，并检查服务地址。',
  },
  API_TIMEOUT: {
    en: 'The service did not respond in time. Check the connection and try again.',
    'zh-CN': '服务响应超时。请检查连接后重试。',
  },
  API_INVALID_RESPONSE: {
    en: 'The service returned an invalid response. Check the service version and logs.',
    'zh-CN': '服务返回了无效响应。请检查服务版本和日志。',
  },
  UNAUTHORIZED: {
    en: 'The service rejected the token. Check OMU_API_TOKEN.',
    'zh-CN': '服务未接受访问令牌。请检查 OMU_API_TOKEN。',
  },
  FORBIDDEN: {
    en: 'The service access token does not permit this operation.',
    'zh-CN': '当前服务访问令牌没有执行此操作的权限。',
  },
  SERVICE_UNAVAILABLE: {
    en: 'The service is unavailable. Check that omu serve is running and try again.',
    'zh-CN': '服务暂时不可用。请确认 omu serve 正在运行后重试。',
  },
  SERVICE_DRAINING: {
    en: 'The service is shutting down. Restart the service and try again.',
    'zh-CN': '服务正在关闭。请重新启动服务后重试。',
  },
};

export function cliApiErrorHint(code: string, locale: CliLocale) {
  if (Object.hasOwn(apiErrors, code)) return apiErrors[code][locale];
  if (locale === 'zh-CN' && Object.hasOwn(chineseErrors, code)) return chineseErrors[code];
}

export function cliErrorMessage(error: unknown, locale: CliLocale) {
  const message = error instanceof Error ? error.message : String(error);
  if (locale === 'en') return message;
  const code = (error as NodeJS.ErrnoException | undefined)?.code ?? message;
  if (Object.hasOwn(chineseErrors, code)) {
    const option = code.startsWith('ERR_PARSE_ARGS_') ? /'(--[^']+)'/.exec(message)?.[1] : undefined;
    return `${chineseErrors[code]}（${option ?? code}）`;
  }
  if (error instanceof SyntaxError) return `JSON 格式无效。\n${message}`;
  if (code === 'ENOENT') return `找不到文件或目录。\n${message}`;
  if (code === 'EACCES' || code === 'EPERM') return `没有权限完成文件操作。\n${message}`;
  return message;
}
