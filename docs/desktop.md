# Desktop Workbench

English · [简体中文](zh-CN/desktop.md)

By default, the workbench starts or reuses a local `omu serve` process that runs independently and configures its own access token. On macOS, you can double-click `Open Mobile Use.app`. On Windows and macOS, you can run `npm run desktop` from the repository root. The service and any accepted runs continue after the workbench closes. Reopen it to review history or follow runs still in progress. [Installation and device setup](setup.md)

On startup the workbench checks its managed local service. If the service is older, uses a different build or lacks version information, the workbench restarts it when idle and reconnects automatically. You can keep using the workbench while it waits. Leave it open and it will check every five seconds until all queued, running and cancelling tasks finish.

For older services without an idle shutdown endpoint, the workbench verifies the local process, launch arguments and log. It then locks the task database and checks for unfinished tasks and active device sessions. If it cannot verify ownership or confirm that the service is idle, it leaves the process running. Manually started services, custom connections and known newer versions are also left running.

## Getting started

1. Connect an unlocked phone to the service host and accept the debugging or trust prompt on the phone. The workbench automatically selects the device when only one is available. On macOS, the workbench can also start an Android emulator when connected to a local service.
2. Select **Chat** on the left and enter a task. Press Enter to send or Shift + Enter for a new line. The phone screen appears on the right. **Execution details** shows progress and results. Reply in the same chat when the model asks a question, or select **Stop** while a task is running.
3. Select **Scripts** on the left to open **Scripts and skills**, import a script JSON file, or run a saved script or skill.

Chat can [select workflows automatically](skills.md#use-a-workflow-in-chat). Try “Check Bluetooth and return to Settings” or “Run my script 'Morning check'” for a saved recording. Execution details show which workflow ran.

If the workbench cannot reach the service, open settings and select **Diagnose service connection** to check the HTTP service, run readiness, and access token. If a discovered device cannot connect, select **Connection diagnostics** in the right panel to see which check failed.

## Live device screen

On Windows and macOS, selecting an available device starts a live view in the right panel. It follows the phone while idle, while waiting for a model reply, and during tasks. Switching devices, minimizing the window or closing it releases the previous stream. Restoring the window reconnects automatically. During reconnection the last available capture appears with its timestamp.

- **Android** uses the bundled scrcpy 5.1 server over ADB. Audio, clipboard synchronization and automatic wake-up stay off. H.264 video is capped at 1280 pixels on the longer edge and 30 frames per second. Static screens can send fewer frames. If scrcpy cannot start, the service tries the system screen recorder. If video encoding or decoding is unavailable, the workbench switches to consecutive screenshots.
- **iPhone** uses the WebDriverAgent MJPEG stream on the connected macOS host. First use may take longer while signing and starting the agent for the initial capture. The Windows workbench can access that host over HTTPS.
- **HarmonyOS** streams H.264 over HDC at a target of 30 frames per second with HOScrcpy installed on the connected host. Startup can take a few seconds. The workbench shows screenshots until video arrives, then displays **Live**. A static screen keeps its last frame until the phone sends a change. If video is unavailable or another mirror is using the device, the workbench switches to **Auto-refresh** with consecutive screenshots. [Set up HOScrcpy](setup.md#harmonyos)

On Android and HarmonyOS, the hint below the picture shows when you can click, hold and drag directly. Mouse down makes contact immediately. Dragging moves the phone's content while the button is held. Releasing lifts the finger. Press Escape to end the contact. Moving off the picture, switching devices or losing focus also releases it. Scroll vertically with a mouse wheel or trackpad. Right-click or Control-click to go back.

Native touch requires the `devices:control` permission on a custom service. The managed local service already grants it. The service reserves the device for one contact at a time. Wait for an active task or review to finish. If native input is unavailable, **Live** and **Auto-refresh** still accept clicks and swipes through the checked step controls after release. On iPhone, use the app's back button.

Select **Pause for controls** to enter text, pick a specific control or check a still image. After using the phone directly, select **Refresh screen** to update the paused image. Select **Resume live** to return to the stream. Taking over a task or reviewing unconfirmed actions pauses the stream automatically. With older services, use the paused controls or manual refresh.

With manual recording enabled, the workbench saves completed taps and straight swipes to the current chat when it can identify the foreground app and display. A drag replays from its start to its end. The script format does not represent long presses or arbitrary paths. The phone can act even if a recording fails. Verify the result on screen before repeating an action. Live frames stay out of run artifacts, model input and scripts. Initial device selection, tasks and manual refreshes still save their usual captures.

## Workbench settings

- **Display language** follows the system on first launch. Chinese system locales use Simplified Chinese, and other locales use English. Switch between English and 简体中文 under **Display language**. Changes take effect immediately and are saved automatically. Generated replies and execution details follow the language of the task instruction. Phone screens and recordings use the device's content.
- **Service connection** defaults to an automatically configured local service. To connect to another service, select **Custom service** and enter its URL and access token. Remote services use HTTPS. You can also set `OMU_API_URL` and `OMU_API_TOKEN`. The workbench stores the token using the system credential store.
- **Local service settings** lets you configure the OpenAI-compatible base URL, model ID, API key and context window for a workbench-managed **Automatic local service**. Use HTTPS for remote APIs. HTTP is supported on loopback addresses. Leave all model fields blank to discover a local Ollama model that supports tool calling. The system encrypts the saved key. Leave the key blank to keep it for the same URL, or enter a new key when changing URLs.
- **Chat model profile** selects a profile offered by the service. Use **Save settings** for workbench preferences alone. Host environment variables take precedence and the corresponding fields are read-only. With `OMU_MODEL_PROFILES`, each profile's `allowsImages` controls its screenshot permission. For custom connections and manually started services, [configure models](cli.md#agent-navigation) and restart the service on its host.
- **Screenshots** require a model that accepts image input. In **Local service settings**, select **Allow the service to send screenshots to this model**. Then select **Allow the model to request phone screenshots** and click **Save and restart service**. The first option grants permission on the service. The second controls screenshot requests from the workbench. Both default to off. If you see `MODEL_IMAGES_FORBIDDEN`, check both settings or turn off screenshots for chat.
- **Local platform tools** shows the available tools when connected to a local service. You can set up Android or select an installed SDK. For remote services, configure the SDK, HDC, Xcode, and iPhone signing on the device host. [Device setup](setup.md#device-setup)

**Save and restart service** saves the local service settings and restarts the service if it confirms it is idle. The workbench reconnects and refreshes the model permissions. If the service is busy, it keeps running with its previous configuration. Click **Save and restart service** again after the tasks finish.

## Conversations and single-step controls

The service sends the task, foreground app, and a summary of visible controls to the configured model. The service host can recognize on-screen text locally and includes Simplified Chinese, Traditional Chinese, and English recognition data. On macOS, it uses Apple Vision when available. If you enable screenshots and select a model that supports image input, conversations can also locate text and icons in custom-drawn interfaces.

Chat supports tapping, swiping, going back, launching apps, entering text in ordinary fields, and summarizing content while browsing. On Android, an instruction to return to the phone's home screen can invoke the system Home action and verify the default launcher. When the foreground window or target changes, the service checks the screen again before acting. If a sensitive screen or system dialog appears, follow the run's instructions on the phone.

For text entry, the service identifies an editable field and reads back its full value. A suggested search term can be a placeholder. A visible keyboard or text in a screenshot alone cannot identify the input target. If the only editor has no ID or label, is focused, and has a readable value, choose **Focused text field** in **Manual controls**. Restore that page and focus before replay. The service checks the app, screen geometry, recorded landmarks, and previous value.

After three consecutive actions or waits with no visible change, the service prompts the model to try another route. After five, the turn can only verify the result, summarize progress or ask you for help.

**Result unconfirmed** means an action was sent but the service could not verify its effect. Check the phone before retrying to avoid repeating the action. **Turn incomplete** flags unfinished steps. The service checks again for delayed app launches, edits and switch changes. If a search field becomes a static label, the service can verify the exact query alongside stable new results or a no-results notice. Suggestions and search history alone cannot confirm a search.

To open an app by name, the service matches the name locally against the phone’s list of installed apps. If several apps share a name, reply with the package or bundle ID. Some devices return only identifiers. The service recognizes a few common aliases on these devices. If the name cannot be matched, supply the ID or show the app icon on the home screen. A confirmed launch is recorded using its identifier.

When closing the comments panel in Douyin, the service taps once inside the button, clear of the system gesture area, then checks the panel and the original video. When explicitly asked to swipe up once and check whether the video changed, it sends just one swipe and reports the result using the observed author or title before and after the gesture. The workbench marks the result for review if the evidence is insufficient or the device acknowledgment is missing.

Use **Manual controls** in the right panel to tap, swipe, go back, or enter text from a stable preview. On a changing Android screen, the service can check the target region separately before tapping or swiping. If a target selected on an older preview has changed, the workbench cancels the tap and refreshes the preview. Select **Add manual actions to this chat recording** to append confirmed manual actions to the selected chat.

Opening a chat loads its latest 50 turns. Load older turns on demand and expand a turn to fetch execution details. The conversation retains its response and status after run details expire. Missing status on older services appears as unknown.

### Taking over and continuing a task

1. Select **Take over** while a chat task is running. Like **Stop**, it stops scheduling new actions and waits for the phone to finish any action already dispatched. The workbench then refreshes the screen for manual control.
2. Use the phone or **Manual controls** to complete the step. If you used the phone directly, select **Refresh screen** and check the result.
3. To resume an eligible paused or cancelled task, select **Continue task** in the same chat, including after reopening it from history. The workbench sends “Continue” and keeps your draft. The service checks the saved progress against the current screen. If the task needs a decision, reply with the missing information.

If the service paused because it detected a locked phone, you can also reply “Unlocked” after unlocking the phone. The service checks the lock state again before resuming the original task.

### Collect results in list order

Try “Search for travel pillows, then collect the price, rating and two reviews for each of the first five products.” The workbench saves verified titles and attributes in list order. A review count or tag cannot satisfy a request for review text. Without an explicit number, each item needs at least one visible review. A truncated review provides only the visible excerpt. Sorting, filters and sign-in can change the order shown by the app.

For a request for the first few results without extra filters, the workbench can save a page of results before visiting individual items. It checks that the order is stable across two readings and that the attributes belong to the same row as the title. It links review text to the verified item on its detail page. Duplicate attributes or a full set of details do not displace a valid review. When the layout is unclear, the workbench tries other reading methods and leaves unverified fields pending.

If the model stops early, the workbench checks for missing items and continues within the remaining time. If a time or retry limit pauses collection, the workbench saves progress. Select **Continue task** to read the phone again, even if the preview has expired. When an app requires sign-in or verification, complete it on the phone and continue in the same chat. Keep passwords and codes out of chat.

On HarmonyOS and Android, **Back** may remain available when only passive content in a small carousel changed. The service checks the page again before going back. A Back-only observation cannot authorize a tap, text input, swipe or acknowledgement.

When replacing text on HarmonyOS or iOS, the service may need to clear the field first. If it cannot confirm that the original field still has focus or detects that autofill has repopulated it, the service stops before sending the new text. Check the field on the phone. The old text may already be gone.

If the phone loses an action receipt, the workbench blocks further actions on that device. Check what happened on the phone. Once the preview is stable, select **I checked** for the action and time shown in the right panel. Review each pending action separately. Refreshing the preview leaves pending actions in place. Confirming a review accepts the current state without repeating the action or declaring it successful.

For a consequential action such as sending a message or placing an order, check the result in the app before proceeding. When a result is uncertain, the workbench may withhold **Continue task** or the service may ask for a new instruction. Specify only the remaining work to avoid repeating an action.

### Preparing a locked phone

On supported Android and HarmonyOS devices, the service can recognize a sleeping display or a lock screen that only needs an upward swipe. If live view is active, select **Pause for controls** first. Under **Manual controls**, select **Wake screen**, **Swipe to unlock**, or **Wake and swipe up**, depending on the phone's state. The workbench checks the result and refreshes the preview. This action stays out of chat recordings.

Starting a chat task, script, or skill prepares a supported phone automatically. If it falls asleep during screen recognition or model processing, the service checks the lock type again. For a confirmed sleeping display or swipe-only lock, the service wakes the screen or swipes as needed and checks the current page and target before proceeding. It neither repeats actions already dispatched nor records the screen preparation in the script. For an older chat paused by a swipe-only lock, select **Continue task** to have the service check the phone again.

Selecting a device, running diagnostics, refreshing the preview and observation-only requests leave the lock screen in place. Ordinary manual controls still require a usable current screen.

If the phone requests a PIN, pattern, or biometric check, complete it on the phone and select **Refresh screen**. Follow the same steps for a locked iPhone or when an older service cannot identify the lock type. If a sensitive screen appears, use the phone to navigate away from it before refreshing. If a chat paused for your help, reply “continue” in that chat.

### Recording

The service saves conversations and confirmed steps. A recording can hold up to 1,000 steps, including text entered into ordinary input fields. Select **New chat** to record the next task separately. When ready, select **Save recording to script library** to create a copy of the confirmed steps from the current chat that you can edit and manage independently.

When upgrading from an older workbench, you can import existing script JSON files into the service. Conversation files saved locally by the older workbench remain in their original directory. New conversations created through the service are available when you switch devices in the workbench.

To continue recording an existing script, import the original recording into the script library and select a device on the same phone platform. Open **Manage** and select **Continue recording in a new chat**. The service copies the recorded steps, then appends newly confirmed actions to the new chat. You can still export and replay the original recording.

## Script library

The library shows service-provided scripts, imported JSON files, and copies of saved recordings. Search, import, or export scripts, and use **Manage** to rename or archive your own scripts. To restore an archived script, select **Show archived scripts** and open the script's management menu.

When the service provides [skills](skills.md), each **Skill** row shows its ID, version, and supported phone platforms. Search by name, skill ID, or version such as `v2`. If several versions share an ID, select a compatible device and choose **Run** on the row for the exact version you want. The service host manages skill definitions. Renaming, continuing a recording, and archiving apply only to scripts. Older services without a skills list still show their scripts.

For skills that need inputs, select **Run**, enter the requested values, check the target device and select **Run** in the dialog. Cancelling clears the form. Submitted values appear in the service’s run history, so leave out passwords and other secrets.

Return the device to the screen the task expects at the start, then select **Run** on a compatible device to replay it directly through the service. Replay stops at the step where the foreground app, a control, or a required reading differs from the recording.

- Steps recorded with screenshot targeting find their targets again in the current screenshot. Replay stops if the target disappears or cannot be identified uniquely.
- Steps recorded using on-screen text locate the text again with local recognition on the service host. These recordings work on Windows and macOS. Recognition results can differ between hosts, and replay stops at the affected step when text is missing or duplicated.
- Recordings replay on compatible devices on the same mobile platform. iPhone recordings require a macOS host connected to the device.
- The workbench, CLI, and HTTP API share the same script JSON format. Existing V2 recordings can be imported or replayed directly, and exports use the unified flat format. The service can distinguish repeated Android controls by their containing cards and replay recorded steps such as pausing video, returning to the home screen, and verifying search results. [Script format](cli.md#scripts-and-conditional-waits)
