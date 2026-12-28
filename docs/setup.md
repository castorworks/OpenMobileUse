# Installation and Device Setup

English · [简体中文](zh-CN/setup.md)

## Build and start the service

Install Node.js 22.13.0 or later in the 22.x release line, or Node.js 24.0.0 or later, on the Windows or macOS host connected to the phone. Install npm 10 or later. Build the service and CLI from the repository root.

```sh
npm ci
npm run build
node dist/cli.js auth token create --subject local
node dist/cli.js serve
```

Keep the access token returned by the token command for the CLI, external clients, or the workbench in custom service mode. A manually started service listens on `127.0.0.1:18765` by default. The service and token management commands use the same state directory, `~/.openmobileuse/api` by default. Set `OMU_API_STATE_DIR` or pass `--state-dir` to use a different directory. The CLI reads the token from `OMU_API_TOKEN` and the service URL from `OMU_API_URL`. [CLI setup](cli.md#setup)

### Local text and icon recognition

In upright portrait mode, the service masks the visible status bar on copies used for OCR, icon detection and vision models when Android or iOS reports reliable bounds. Image dimensions and tap coordinates stay the same. The full image is used when the bar is hidden, its bounds are uncertain, or a chat asks for system indicators such as the clock or battery level. Debug screenshots, previews and recordings keep the original image. Existing image sharing settings still apply.

On Windows x64 and macOS the first install downloads IconLens and [RapidOCR](https://github.com/RapidAI/RapidOCR). They share a bundled Python interpreter and the CPU version of ONNX Runtime. RapidOCR adds about 33 MB and uses PP-OCRv6 Tiny for text detection and Small for recognition. Inference runs offline without a system Python or GPU.

Windows x64 tries RapidOCR first. macOS prefers Apple Vision and tries RapidOCR if the helper is unavailable. If RapidOCR is missing or fails, the service uses the bundled Tesseract engine. A successful empty or low-confidence reading stands. Set `OMU_DISABLE_RAPIDOCR=1` before starting the service to disable an installed RapidOCR runtime.

- To skip only the RapidOCR download, set `$env:OMU_SKIP_RAPIDOCR_INSTALL = '1'` in PowerShell or `export OMU_SKIP_RAPIDOCR_INSTALL=1` in macOS Terminal.
- To skip both downloads, set `OMU_SKIP_ICONLENS_INSTALL=1`. Keep the variable set for both installs and subsequent builds. Existing runtimes remain usable. Native controls and Tesseract work without these downloads.
- To install later, clear the skip variables, run `node scripts/install-iconlens.mjs` and then `node scripts/install-rapidocr.mjs` in the repository root, and restart the service. Set `OMU_REQUIRE_RAPIDOCR=1` to fail the build on installation errors and require RapidOCR in tests. The IconLens smoke test and macOS app packaging require an installed IconLens runtime.

### Appium mode

- **Managed Appium** is the default. You can also specify `serve --appium-mode managed` explicitly. The service starts local Appium as needed for Android or iPhone sessions and stops the Appium process when the service shuts down.
- **External Appium** uses an existing local Appium instance. Start Appium, then run `serve --appium-mode external --appium-url http://127.0.0.1:4723`. From the repository root, you can start Appium with `npm run appium`. The default Appium URL in this mode is `http://127.0.0.1:4723`. HarmonyOS uses HDC directly.

Run the service in the background under a host account that has access to the connected devices. On macOS, you can use a per-user LaunchAgent. On Windows, you can run a background task as that user. For remote connections, configure `--host`, `--tls-cert`, and `--tls-key` on the host. In the client, enter the HTTPS address matching the certificate and an authorized access token. [Service deployment and authentication](api-design.md#access-and-deployment)

## Package the service

Run `npm run package:service` from the repository root to create an npm archive containing the CLI, HTTP service, offline OCR data, and API contract. Packaging on macOS builds the Apple Vision helper and requires the Xcode command-line tools.

```sh
npm run package:service
```

Copy the resulting `.tgz` archive to the deployment host. After installing Node.js and npm, install the archive using its actual filename, then run `omu`.

```sh
npm install --global ./open-mobile-use-0.1.0.tgz
omu auth token create --subject local
omu serve
```

## Launch the workbench

Run these commands from the repository root on Windows or macOS. The macOS build needs the Xcode command-line tools to build the Apple Vision helper.

```sh
npm ci
npm ci --prefix desktop
npm run desktop
```

The first launch downloads the Electron runtime from npmmirror by default. Set the `ELECTRON_MIRROR` environment variable to use another download source. [Default mirror configuration](../desktop/electron.env)

The workbench starts or reuses a local `omu serve` process and saves its access token in the system credential store. When launching a new service, it detects installed toolchains and reuses existing model settings. If no model is configured, the service checks for a running local Ollama instance and uses an installed model that supports tool calling. The service and any accepted runs continue after the workbench closes. To connect to a manually deployed service, select **Custom service** under **Workbench settings** and enter its URL and token. [Workbench guide](desktop.md)

On Windows, run `npm run desktop:shortcut` from the repository root to create or update **Open Mobile Use** shortcuts on your desktop and in the Start menu. These shortcuts launch the workbench from this checkout. A regular launch also refreshes matching shortcuts.

If the taskbar still shows an old Electron pin, unpin it once. With the workbench running, right-click **Open Mobile Use** on the taskbar and select **Pin to taskbar**.

On macOS, the packaged `desktop/dist/Open Mobile Use.app` includes the runtime, service, and driver dependencies. Download the Electron runtime before packaging for the first time.

```sh
node --env-file=desktop/electron.env desktop/node_modules/electron/install.js
npm run package:desktop
```

## Device setup

Unlock the phone, connect it to the service host, and accept the debugging or trust prompt on the phone. Start the service under an account with access to the toolchains and devices. Rescan from the workbench, or run `node dist/cli.js devices --json` to list devices and use `doctor` to check the connection.

### HarmonyOS

Install DevEco Studio. Enable developer mode and USB debugging on the phone, connect it to the host, and authorize debugging. The service searches default locations and `PATH` for HDC. You can also set `HDC_PATH` to its absolute path before starting the service. HarmonyOS connects directly through HDC.

For live video on Windows or macOS, open the workbench settings and select **Install HOScrcpy** in the HarmonyOS row under local platform tools. The workbench downloads the standalone SDK (about 18 MB) from the [HOScrcpy releases](https://gitcode.com/OpenHarmonyToolkitsPlaza/HOScrcpy/releases), checks its SHA-256 digest and installs it under `~/.openmobileuse/harmony/` for the current user. Subsequent connections work offline. The service retries automatically. To reconnect immediately, select **Pause for controls** and **Resume live**.

Direct touch uses the SDK's UiTest agent after video starts. The service uses agent 1.2.3 with a device-local socket, gives each session a unique extension name and cleans up its own process, forwarding and files. Older agents, conflicting sessions or insufficient permissions leave the checked step controls available.

For a remote service or offline setup, place `hosScrcpy-1.0.20-beta.jar` from release v1.0.18-beta on the host connected to the phone and set the service's `HOSCRCPY_JAR` to its absolute path. The service prefers DevEco Studio's bundled Java. Set `HOSCRCPY_JAVA` to the absolute path of `java` or `java.exe` in a JDK 11 or later to override it. Restart the service after changing its environment. Stop other mirrors on the same phone before connecting. The video extension runs on the phone during preview and cleans up its temporary file and port forwarding on normal exit.

### iPhone (macOS only)

Install a version of Xcode compatible with the device's iOS version. Sign in to your developer account in Xcode and prepare a signing certificate. Pair the phone with the Mac over USB, trust the Mac on the phone, enable Developer Mode and UI Automation, and keep the phone unlocked.

Set `OMU_IOS_TEAM_ID` in the service environment or point `OMU_IOS_XCCONFIG` to a local signing configuration file. For automatic signing, configure `DEVELOPMENT_TEAM`, `CODE_SIGN_STYLE = Automatic`, and `CODE_SIGN_IDENTITY = Apple Development`. The default WebDriverAgent (WDA) bundle ID is `com.castorworks.openmobileuse.wda`. Set `OMU_WDA_BUNDLE_ID` to an identifier your development team can sign. Check that Xcode, the keychain, and device authorization are accessible to the account that will run the service.

### Android

The host needs Android SDK Platform-Tools, the relevant SDK components, and Java. On Windows or macOS, connect the phone and enable USB debugging. The local workbench detects installed tools. If it finds missing components, select **Set up Android** and follow the prompts to install them. When starting the service or external Appium manually, specify the SDK and JDK paths with environment variables.

On macOS, set the paths before starting the service.

```sh
export ANDROID_HOME="$HOME/Library/Android/sdk"
export JAVA_HOME="/Applications/Android Studio.app/Contents/jbr/Contents/Home"
node dist/cli.js serve
```

On Windows, set the paths in PowerShell.

```powershell
$env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
$env:JAVA_HOME = 'C:\Program Files\Android\Android Studio\jbr'
node dist/cli.js serve
```

To start an Android emulator, use the option for your host.

- In the local workbench on macOS, select **Start Android emulator**. The workbench prepares an API 35 system image and creates and launches a dedicated emulator.
- On Windows, start an emulator in Android Studio's Device Manager and rescan devices in the workbench.
- On the device host, you can also use Android Studio or the SDK command-line tools to create and start an emulator. On Apple Silicon Macs, the following commands start a Google APIs API 35 ARM64 image. Accept the default hardware configuration when creating the AVD for the first time.

```sh
export ANDROID_HOME="$HOME/Library/Android/sdk"
export JAVA_HOME="/Applications/Android Studio.app/Contents/jbr/Contents/Home"
export PATH="$ANDROID_HOME/cmdline-tools/latest/bin:$ANDROID_HOME/emulator:$ANDROID_HOME/platform-tools:$PATH"
sdkmanager 'system-images;android-35;google_apis;arm64-v8a'
avdmanager create avd -n OMU_API35 -k 'system-images;android-35;google_apis;arm64-v8a'
emulator -avd OMU_API35
```
