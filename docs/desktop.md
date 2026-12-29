# Desktop Workbench

English · [简体中文](zh-CN/desktop.md)

By default, the workbench starts or reuses a local `omu serve` process that runs independently and configures its own access token. On macOS, you can double-click `Open Mobile Use.app`. On Windows and macOS, you can run `npm run desktop` from the repository root. The service and any accepted runs continue after the workbench closes. Reopen it to review history or follow runs still in progress. [Installation and device setup](setup.md)

On startup the workbench checks its managed local service. If the service is older, uses a different build or lacks version information, the workbench restarts it when idle and reconnects automatically. You can keep using the workbench while it waits. Leave it open and it will check every five seconds until all queued, running and cancelling tasks finish.

For older services without an idle shutdown endpoint, the workbench verifies the local process, launch arguments and log. It then locks the task database and checks for unfinished tasks and active device sessions. If it cannot verify ownership or confirm that the service is idle, it leaves the process running. Manually started services, custom connections and known newer versions are also left running.

## Reload the local service from source

On Windows or macOS, run these commands from the repository root to load a new service build without bringing a window to the foreground. Use `npm.cmd` if PowerShell blocks `npm.ps1`.

```text
npm run build
npm --prefix desktop start -- --reload-build
```

The command uses the saved local workbench credential and validates the service configuration before asking the managed loopback service to stop when idle. It leaves custom connections, manually started services and known newer builds alone. If a task or recording is active, wait for it to finish before retrying. The command does not issue a token or save new settings.

The JSON result reports `status: "ready"` and the verified `buildId`. An open workbench checks the connection every five seconds and reconnects to the new port automatically. The command restarts only the service. Reopen the workbench to load desktop code changes or refresh its own build identifier.

## Automatic continuation

When the service advertises continuation support, Desktop requests up to two additional runs after a safe timeout. Closing Desktop leaves accepted work running. Use Stop to cancel. Older servers require manual continuation.

## Getting started

1. Connect an unlocked phone to the service host and accept the debugging or trust prompt on the phone. The workbench automatically selects the device when only one is available. On macOS, the workbench can also start an Android emulator when connected to a local service.
2. Select **Chat** on the left and enter a task. Press Enter to send or Shift + Enter for a new line. The phone screen appears on the right. **Execution details** shows progress and results. A blocked task ends with a failure reason. Select **Stop** while a task is running.
3. Select **Skills** → **Teach by example** to demonstrate a task. You can also write a new skill, import `SKILL.md` or select **Learn from chat** above a recorded conversation.

Expand **Execution details** to see control and OCR counts, IconLens candidates or skip reasons, visual lookup results, and the time spent on each stage. A decision identifies the model and whether it used a screenshot on that call. Finding a candidate does not confirm a tap.

[Skills](skills.md) help the model decide what to do from the current screen. Select **Use in chat** to reference a saved skill for one turn.

If the workbench cannot reach the service, open settings and select **Diagnose service connection** to check the HTTP service, run readiness, and access token. If a discovered device cannot connect, select **Connection diagnostics** in the right panel to see which check failed.

While the window is visible, the sidebar updates connection status for all devices. With a service that supports monitoring and a token with control access, it also checks idle Android and HarmonyOS phones for power and lock changes about once a second. These checks never capture the screen or wake the phone. iPhone lock indicators still reflect the last screen capture.

## Keep screens on

Turn on **Keep screens on** below the device list to prevent idle sleep and automatic locking on connected Android and HarmonyOS phones, including newly connected ones. The default is off. Select a phone and choose **On for this device**, **Off for this device** or **Use default**. A device override takes priority even when you change the default.

The service saves these settings across restarts. They apply while the service is running, even after you close the workbench. Keeping a screen on uses more power and can leave an unlocked phone accessible. Turn it off when finished. If the screen is already off, light it and unlock the phone yourself. The service does not enter credentials, tap the screen, record a step or rewrite the phone's timeout. For iPhone, configure Auto-Lock on the phone.

## Live device screen

On Windows and macOS, selecting an available device starts a live view in the right panel. It follows the phone while idle, while waiting for a model reply, and during tasks. Switching devices, minimizing the window or closing it releases the previous stream. Restoring the window reconnects automatically. During reconnection the last available capture appears with its timestamp.

- **Android** uses the bundled scrcpy 5.1 server over ADB. Audio, automatic clipboard synchronization and automatic wake-up stay off. H.264 video is capped at 1280 pixels on the longer edge and 30 frames per second. Static screens can send fewer frames. If scrcpy cannot start, the service tries the system screen recorder. If video encoding or decoding is unavailable, the workbench switches to consecutive screenshots.
- **iPhone** uses the WebDriverAgent MJPEG stream on the connected macOS host. First use may take longer while signing and starting the agent for the initial capture. The Windows workbench can access that host over HTTPS.
- **HarmonyOS** streams H.264 over HDC at a target of 30 frames per second with HOScrcpy installed on the connected host. Startup can take a few seconds. The workbench shows screenshots until video arrives, then displays **Live**. A static screen keeps its last frame until the phone sends a change. If video is unavailable or another mirror is using the device, the workbench switches to **Auto-refresh** with consecutive screenshots. [Set up HOScrcpy](setup.md#harmonyos)

On Android and HarmonyOS, the hint below the picture shows when you can click, hold and drag directly. Mouse down makes contact immediately. Dragging moves the phone's content while the button is held. Releasing lifts the finger. Press Escape to end the contact. Moving off the picture, switching devices or losing focus also releases it. Scroll vertically with a mouse wheel or trackpad. Right-click or Control-click to go back.

Direct control requires the `devices:control` permission on a custom service. The managed local service already grants it. The service reserves the device for one contact at a time. Wait for an active task or review to finish. On iPhone, use the app's back button.

Android supports direct control in visual mode. You can tap a playing video or the buttons around it while the picture changes. If native touch is unavailable, the workbench sends the gesture over ADB on release. Right-click also sends Back over ADB. The phone applies input to its current screen, so check where the tap landed if the preview is delayed.

### Phone shortcuts

The vertical strip at the bottom right of the preview contains **Save screenshot**, **Hide keyboard**, **Recent apps**, **Home screen** and **Back**, from top to bottom. Hover to see each name. The strip works in live and paused views. System keys are disabled when the phone is busy, locked or awaiting action review.

Save screenshot exports the displayed phone image as a PNG at the preview's original pixel dimensions, without the workbench frame or selection overlays. It does not add a recording step. The other buttons use the service's single-step actions and support both conversation recording and skill demonstrations. Home screen sends the foreground app to the background.

On iPhone, pause the preview and check the app's navigation control before using Back. Recent apps uses a swipe up and hold from the bottom edge, which may be unavailable on models with a physical Home button. Check the result on the phone screen.

### Restore the preview after a disconnect

**Offline** means the service cannot reach the phone. If Windows detects the phone but `adb devices -l` does not list it, check the USB cable, USB debugging and the authorization prompt on the phone. Once the selected phone reconnects and is idle, the workbench refreshes the preview and keeps the conversation and draft. Check the last action on the phone before manually continuing the task.

**Session cleanup pending** means the phone is online but the service has yet to confirm that the preceding automation session closed. The service retries cleanup automatically. Select **Connection diagnostics** to check immediately. Cleanup never replays phone actions.

### Android visual mode

If the Android control tree times out, is empty or cannot be parsed, the workbench checks the lock state, foreground window and screenshot. When these checks pass, the device list and connection diagnostics show **Visual mode**. You can tap, swipe or go back on the live screen, or choose **Pause for controls** to select a point on a screenshot. If the page changes, check the updated picture before trying again.

Chat reads text locally with OCR. It sends screenshots to the model for visual targeting only when image input is enabled. In visual mode the workbench disables native control selection, computer keyboard input and direct clipboard transfers. A locked phone, a protected window or an unsafe editor stops the operation. The service retries the control tree on a change of app or Android activity and periodically on subsequent reads. Native controls return automatically when the tree is available again.

### Type on Android with your computer keyboard

When the keyboard hint appears below the live picture, click the phone field where you want the cursor and start typing. Clicking a workbench chat or settings field returns the keyboard to that field.

- Use your computer's input method to choose a Chinese word. Only the committed text goes to the phone. Printable ASCII goes directly to the app. Non-ASCII text, including Chinese and emoji, uses Paste and replaces the phone clipboard.
- Use Backspace, Delete, the arrow keys, Home, End and **Ctrl+A** (**⌘A** on macOS) to edit. Enter can trigger a search or send a message, depending on the app.
- **Copy from the phone** by holding and selecting text in the picture, then pressing **Ctrl+C** (**⌘C** on macOS). The workbench requests Copy and transfers the resulting phone clipboard text to your computer. If the app ignores Copy, you may get the previous phone clipboard contents.
- **Paste into the phone** by copying text on your computer, clicking the target field in the picture and pressing **Ctrl+V** (**⌘V** on macOS). This replaces the phone clipboard and requests Paste. Check the result in the app.

During a [skill demonstration](#demonstrate-on-the-phone-preview), the local step list shows the text you type or paste. **Pause before entering sensitive information.** Copy and individual keystrokes do not create steps. Chat recordings omit these keyboard and clipboard actions.

The workbench transfers plain text on demand when the service can confirm the phone is unlocked. Copy and Paste use native keys on Android 7 and later. Custom services also require `devices:clipboard`. On iPhone, HarmonyOS or any stream without the shortcut hint, use the text field under **Pause for controls**.

### Pause and record

Select **Pause for controls** to pick a specific control or check a still image. After using the phone directly, select **Refresh screen** to update the paused image. Select **Resume live** to return to the stream. Taking over a task or reviewing unconfirmed actions pauses the stream automatically. With older services, use the paused controls or manual refresh.

With manual recording enabled in chat, the workbench saves completed taps and straight swipes to that chat when it can identify the foreground app and display. Use **Teach by example** in **Skills** to capture a long press. The phone can act even if a recording fails. Verify the result before repeating an action. Live video frames stay out of run artifacts. Initial device selection, paused controls and manual refreshes still use captures.

### Export and replay a chat recording

In **Chat**, open a conversation with recorded steps and choose **Export recording**. Save it to a new JSON file. Keep this file private because it can contain entered text, previous field values and snippets of the screen.

On Windows or macOS, select a compatible phone on the same mobile platform and put it on the recorded starting screen. Choose **Review replay…** and open the JSON file. The workbench checks the file locally. Review the service address, device ID, input text and every step. Only check the acknowledgement and choose **Run on phone** if you want to send the full recording to that service and operate that phone. Use **Stop** to request cancellation.

Replay supports a limited set of native actions and checks. Recordings with image targets, raw tap coordinates, sensitive actions or unsupported steps are rejected before submission. If a live check fails, replay stops. Already completed actions remain in effect. Check the phone before starting another run.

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

With screenshots enabled, ask “Open the search box in my notes” or “Open the menu for the Design brief file.” Chat prefers a clearly matching control or text label. For an unlabeled icon, it can call `locate` on its own and describe the function and surrounding area. The location is valid for one observation. The service checks the screen again before tapping.

With screenshots enabled, the chat model (such as `deepseek-flash`) handles visual location by default. Hosts can also [configure a separate locator](cli.md#locating-graphical-buttons-by-description). Screenshot settings name potential image recipients.

For a standalone “Go home” or “Return to the home screen” request, the service invokes the system Home action directly and checks twice that the launcher is in the foreground. You can leave live preview running while a video plays. Observe-only mode blocks this action.

For “Close WeChat” or “Minimize WeChat”, the service first confirms WeChat is in the foreground, then returns to the home screen and verifies the launcher. It leaves the app signed in, preserves notification settings and does not force-stop the process. If it cannot confirm the foreground app, the screen stays unchanged. Recordings store the verified `goHome` step and its source app.

For multi-step tasks, the chat model can choose to tap, swipe, go back, launch an app, enter text in an ordinary field or summarize what it sees. If the foreground window or target changes, the service checks the screen again before acting. If a sensitive screen or system dialog appears, follow the run’s instructions on the phone.

For text entry, the service identifies an editable field and reads back its full value. A suggested search term can be a placeholder. A visible keyboard or text in a screenshot alone cannot identify the input target. If the only editor has no ID or label, is focused, and has a readable value, choose **Focused text field** in **Manual controls**.

The model can wait for a change, try another route, report what it can see or ask you for help. The service retries temporary screen read failures and can pause a turn that keeps repeating the same steps.

For a request with several changes, the service can check each result separately. For example, two new outgoing messages in the intended conversation can confirm that both appeared in the app. Delivery requires separate evidence.

Submitting the same send instruction again starts a new turn. The agent looks for a new result even when identical content is already visible. To check the previous attempt, ask for a read-only inspection. A toggle that already matches the requested state can be verified in place.

**Result unconfirmed** means the service could not verify the requested effect. Check the phone before retrying to avoid repeating an action that already took effect. **Turn incomplete** flags unfinished steps. For an information request, the model can answer from a visible results page even if it opened before the current turn.

To open an app by name, the service matches the name locally against the phone’s list of installed apps. If several apps share a name, reply with the package or bundle ID. Some devices return only identifiers. The service recognizes a few common aliases on these devices. If the name cannot be matched, supply the ID or show the app icon on the home screen. A confirmed launch is recorded using its identifier.

When you use a manual step to close the comments panel in Douyin, the service checks the panel and the original video after tapping once. In chat, an explicit request for a single swipe limits the gesture to one swipe. The model can use observations before and after the gesture to explain what changed.

Use **Manual controls** in the right panel to tap, swipe, go back, or enter text from a stable preview. On a changing Android screen, the service can check the target region separately before tapping or swiping. If a target selected on an older preview has changed, the workbench cancels the tap and refreshes the preview. Select **Include manual actions in the recording** to append confirmed manual actions to the selected chat.

Chat history shows the conversations bound to the selected device. Search by title, load more conversations, rename a conversation, or delete it and its messages when no task is running in that conversation. A new chat is created with its first message; switch to **New chat** to start another one.

In **Manage history**, select individual chats or all visible results (selections persist while you search or load more), then choose **Delete selected** and confirm.

Opening a chat loads its latest 50 turns. Load older turns on demand and expand a turn to fetch execution details. The conversation retains its response and status after run details expire or are pruned from the service’s per-device run ring buffer. Missing status on older services appears as unknown.

### Taking over and continuing a task

1. Select **Take over** while a chat task is running. Like **Stop**, it stops scheduling new actions and waits for the phone to finish any action already dispatched. The workbench then refreshes the screen for manual control.
2. Use the phone or **Manual controls** to complete the step. If you used the phone directly, select **Refresh screen** and check the result.
3. To resume an eligible paused or cancelled task, select **Continue task** in the same chat, including after reopening it from history. The workbench sends “Continue” and keeps your draft. The model receives the original request, saved notes and a fresh observation. If the task needs a decision, reply with the missing information.

If the service paused because it detected a locked phone, you can also reply “Unlocked” after unlocking the phone. The service checks the lock state again before resuming the original task.

### Collect results in list order

Try “Search for travel pillows, then collect the price, rating and two reviews for each of the first five products.” Specify how to order items and how to report missing details. Sorting, filters and sign-in can change what appears on the phone.

The model decides whether to scroll, open a detail page or record a finding. It can answer from the current screen or explain which items remain unreadable. Check the answer for missing or truncated information before using it.

If a time or retry limit pauses the turn, select **Continue task** to read the phone again, even if the preview has expired. When an app requires sign-in or verification, complete it on the phone and continue in the same chat. Keep passwords and codes out of chat.

On HarmonyOS and Android, **Back** may remain available when only passive content in a small carousel changed. The service checks the page again before going back. A Back-only observation cannot authorize a tap, text input, swipe or acknowledgement.

When replacing text on HarmonyOS or iOS, the service may need to clear the field first. If it cannot confirm that the original field still has focus or detects that autofill has repopulated it, the service stops before sending the new text. Check the field on the phone. The old text may already be gone.

If the phone loses an action receipt, the workbench blocks further actions on that device. Check what happened on the phone. Once the preview is stable, select **I checked** for the action and time shown in the right panel. Review each pending action separately. Refreshing the preview leaves pending actions in place. Confirming a review accepts the current state without repeating the action or declaring it successful.

For a consequential action such as sending a message or placing an order, check the result in the app before proceeding. When a result is uncertain, the workbench may withhold **Continue task** or the service may ask for a new instruction. Specify only the remaining work to avoid repeating an action.

### Preparing a locked phone

On supported Android and HarmonyOS devices, the service can recognize a sleeping display or a lock screen that only needs an upward swipe. If live view is active, select **Pause for controls** first. Under **Manual controls**, select **Wake screen**, **Swipe to unlock**, or **Wake and swipe up**, depending on the phone's state. The workbench checks the result and refreshes the preview. This action stays out of chat recordings.

Starting a chat task prepares a supported phone automatically. If it falls asleep during screen recognition or model processing, the service checks the lock type again. For a confirmed sleeping display or swipe-only lock, the service wakes the screen or swipes as needed and checks the current page and target before proceeding. It neither repeats actions already dispatched nor records the screen preparation in the demonstration. For an older chat paused by a swipe-only lock, select **Continue task** to have the service check the phone again.

Selecting a device, running diagnostics, refreshing the preview and observation-only requests leave the lock screen in place. Ordinary manual controls still require a usable current screen.

If the phone requests a PIN, pattern, or biometric check, complete it on the phone and select **Refresh screen**. Follow the same steps for a locked iPhone or when an older service cannot identify the lock type. If a sensitive screen appears, use the phone to navigate away from it before refreshing. If a chat paused for your help, reply “continue” in that chat.

## Skill studio

1. Choose **Skills** → **Teach by example**. Describe the reusable goal, such as “Open a contact’s chat in WeChat without sending a message.” Leave out personal details. Select **Start demonstration**, operate the preview, then select **Finish and learn**. Your demonstration operates the phone. Drafting the guide takes no further phone actions.
2. To reuse a recording, select **Learn from chat** above the conversation. Check the goal and select **Draft SKILL.md**. The configured model receives the goal and a filtered action summary. If drafting fails, choose **Retry learning** without repeating the demonstration.
3. Review the [Markdown guide](skills.md). Check the starting screens, missing details, alternatives, and evidence of completion. Remove sensitive values. **New skill** and **Import SKILL.md** also open the editor. **Keep in window** retains a draft temporarily. **Confirm and save** makes it available to your account on this service.
4. Select **Use in chat** on a saved skill and send a task. The model consults that revision for the turn. With no explicit selection the service can match one relevant skill. Look for **Skill consulted** in chat. Select **Edit guidance** to update or delete a skill. Saving replaces the current revision. Use **Export SKILL.md** for a portable copy.

If drafting fails, keep the window open. Select **Keep in window** while you check the model connection or quota. If the reply was incomplete or in the wrong format, describe the task and its completion criteria in one sentence and choose **Retry learning**. This takes no further phone actions. Closing the window or switching services clears the unsaved demonstration.

### Demonstrate on the phone preview

1. Select a device and choose **Skills** → **Teach by example**. The workbench records taps, long presses, drags, wheel swipes and Back sent through the preview. With native H.264 touch on Android and HarmonyOS, contact starts on mouse-down and you can keep tapping. Steps appear in gesture order once the touch channel accepts each release.
2. Click a field in the live Android preview and type or paste. Once the phone control channel accepts the text, the recorder groups consecutive typing and pastes into one input step. Press Backspace or select all and retype to update that step. After a tap, Enter or a recording pause, the next input starts a new step. Check the actual result on the phone.
3. You can also choose **Replace text** or **Append text** and select **Type on phone** in the recording panel. The panel lets you go home, dismiss the keyboard or launch an app by ID. Add cues for the model with **Wait for label** or **Check result**. Use **Pause for controls** and select a unique control to wait for it or check its value or toggle state.
4. **Pause** lets you adjust the phone without recording. Switching devices, leaving Skills or disconnecting pauses recording. Return to the same device to resume. **Undo last action** removes the last recorded action, including any text grouped in it, and leaves the phone as it is. **Start over** clears this recording.
5. **Organize steps** turns a launcher tap into an app launch after a confirmed app change. It combines continuous edits to one field and replaces repeated swipes with a list search when the list and target row are identifiable. Turning it off reverses these changes. Idle time is omitted. Select **Finish and learn** to request a draft.

Native recording uses control information available before release and identifies targets locally in the background from the picture at mouse-down. Full frames stay in memory temporarily. The demonstration may include recognized text or a small image patch. Bursts can skip OCR. When recognition falls behind, times out or finds no unique target, the recorder may have only relative coordinates. It includes app and screen information when available in time. **Finish and learn** waits for input and touch replies and allows up to four more seconds for recognition. The workbench removes entered text, coordinates and image fragments from the summary before sending it to the model. Review unresolved targets in the draft.

Back, paused controls and streams without native touch still use individual checked actions. Use **Pause for controls** when you need control tree matching or confirmed launcher transitions.

Windows and macOS use the same `SKILL.md` format. Choose a compatible phone platform when referencing the guide. Connecting an iPhone requires a macOS host.
