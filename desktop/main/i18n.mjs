const messages = {
  en: {
    about: 'About {name}',
    services: 'Services',
    hide: 'Hide {name}',
    hideothers: 'Hide Others',
    unhide: 'Show All',
    quit: 'Quit {name}',
    exit: 'Exit',
    close: 'Close',
    editmenu: 'Edit',
    undo: 'Undo',
    redo: 'Redo',
    cut: 'Cut',
    copy: 'Copy',
    paste: 'Paste',
    pasteandmatchstyle: 'Paste and Match Style',
    delete: 'Delete',
    selectall: 'Select All',
    speech: 'Speech',
    startspeaking: 'Start Speaking',
    stopspeaking: 'Stop Speaking',
    windowmenu: 'Window',
    minimize: 'Minimize',
    zoom: 'Zoom',
    front: 'Bring All to Front',
    cancel: 'Cancel',
    viewLicense: 'View License',
    acceptAndInstall: 'Accept and Install',
    chooseSdk: 'Choose an installed Android SDK',
    exportScriptTitle: 'Export script',
    scriptFileType: 'Script',
    runChat: 'Conversation',
    runScript: 'Script replay',
    runAgent: 'Agent task',
    diagnosisHttp: 'HTTP service',
    diagnosisReadiness: 'Run readiness',
    diagnosisCapabilities: 'Access token and drivers',
    androidAdb: 'ADB',
    androidSdkComponents: 'Android SDK components',
    androidJava: 'Java',
    androidEmulatorStarting: 'Starting the Android emulator…',
    androidJavaPreparing: 'Preparing the Java runtime…',
    androidJavaDownloaded: 'Java · Downloaded {size} MiB…',
    androidToolsDownloading: 'Downloading Android SDK command-line tools…',
    androidToolsDownloaded: 'Android SDK · Downloaded {size} MiB…',
    androidSdkInstalling: 'Installing Android SDK components · {percent}%',
    androidPackagesInstalling: 'Installing {packages}…',
    androidLicense: 'Android SDK License Agreement',
    androidToolchainPreparing: 'Prepare the Android toolchain',
    androidToolchainNotice: 'The workbench will download the missing SDK command-line tools. Review and accept the Android SDK License Agreement to continue.',
  },
  'zh-CN': {
    about: '关于{name}',
    services: '服务',
    hide: '隐藏{name}',
    hideothers: '隐藏其他',
    unhide: '显示全部',
    quit: '退出{name}',
    exit: '退出',
    close: '关闭',
    editmenu: '编辑',
    undo: '撤销',
    redo: '重做',
    cut: '剪切',
    copy: '复制',
    paste: '粘贴',
    pasteandmatchstyle: '粘贴并匹配样式',
    delete: '删除',
    selectall: '全选',
    speech: '朗读',
    startspeaking: '开始朗读',
    stopspeaking: '停止朗读',
    windowmenu: '窗口',
    minimize: '最小化',
    zoom: '缩放',
    front: '全部置于前台',
    cancel: '取消',
    viewLicense: '查看许可协议',
    acceptAndInstall: '同意并安装',
    chooseSdk: '选择已安装的 Android SDK',
    exportScriptTitle: '导出脚本',
    scriptFileType: '脚本',
    runChat: '对话',
    runScript: '脚本重放',
    runAgent: 'Agent 任务',
    diagnosisHttp: 'HTTP 服务',
    diagnosisReadiness: '运行受理',
    diagnosisCapabilities: '访问令牌与驱动',
    androidAdb: 'ADB',
    androidSdkComponents: 'Android SDK 组件',
    androidJava: 'Java',
    androidEmulatorStarting: '正在启动 Android 模拟器…',
    androidJavaPreparing: '正在准备 Java 运行环境…',
    androidJavaDownloaded: 'Java · 已下载 {size} MiB…',
    androidToolsDownloading: '正在下载 Android SDK 命令行工具…',
    androidToolsDownloaded: 'Android SDK · 已下载 {size} MiB…',
    androidSdkInstalling: '正在安装 Android SDK 组件 · {percent}%',
    androidPackagesInstalling: '正在安装 {packages}…',
    androidLicense: 'Android SDK 许可协议',
    androidToolchainPreparing: '准备 Android 工具链',
    androidToolchainNotice: '工作台将下载缺少的 SDK 命令行工具。请查看并同意 Android SDK 许可协议。',
  },
};

export const isNativeLanguage = (language) => language === 'en' || language === 'zh-CN';
export const normalizeNativeLanguage = (language) => /^zh(?:[-_]|$)/i.test(language) ? 'zh-CN' : 'en';

export function nativeText(language, key, values = {}) {
  return messages[language][key].replace(/\{(\w+)\}/g, (_, name) => {
    const value = values[name];
    return Array.isArray(value) ? value.join(language === 'zh-CN' ? '、' : ', ') : value;
  });
}

export function localizeNativeMenu(menu, language, name, platform = process.platform) {
  for (const item of menu.items) {
    let key = item.role;
    if (key === 'quit' && platform !== 'darwin') key = 'exit';
    if (item.submenu?.items.some((child) => child.role === 'startspeaking')) key = 'speech';
    if (Object.hasOwn(messages[language], key)) item.label = nativeText(language, key, { name });
    if (item.submenu) localizeNativeMenu(item.submenu, language, name, platform);
  }
}
