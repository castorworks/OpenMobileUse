# Skills for chat

English · [简体中文](zh-CN/skills.md)

## Use a skill in chat

A skill is a UTF-8 `SKILL.md` document. It tells the model what to look for, how to adapt and when to stop. The phone can start on a different screen from the demonstration. The model uses the current request and live observations to decide each action. Reading, saving or referencing the document alone takes no phone action.

In the [workbench](desktop.md#skill-studio), demonstrate a task, learn from a chat, write a guide or import one. Review the draft and save it to your account. For example, this guide supports entering a conversation from different screens.

```markdown
---
name: Find a WeChat conversation
description: Open the chat for a named WeChat contact without sending a message.
platforms: [android]
keywords: [WeChat chat, find contact]
---
Ask for the contact name if it is missing.
If the chat header already identifies the contact, stop.
From the chat list, use the matching row or search for the contact.
If several people share that name, ask which one the user means.
Verify the chat header before reporting success. Leave the input field untouched.
```

- Include `name` (1–100 characters), `description` (1–500) and a nonempty Markdown body. Optional `platforms` defaults to all three phone platforms (`android`, `harmony`, `ios`). Optional `keywords` accepts up to 16 distinct terms of 1–50 characters. The document limit is 16 KiB, including up to 4 KiB of YAML.
- Learning sends the selected model a goal and an action summary. The workbench and CLI omit raw typed values, coordinates, images and arbitrary screen labels. They retain app IDs, common control labels and cues such as swipe direction. Long demonstrations may be sampled. Leave personal details out of the goal and fill in missing evidence during review.
- Saving stores the current revision in the service database for your account. With `guides:read`, the service compares the latest message with names, descriptions and keywords of compatible saved skills. Only a clear, unique match supplies guidance. When a document exceeds the model’s context budget the service keeps the beginning and end and marks the gap. You can also [pin an exact revision](cli.md#skills-for-chat). Check the whole document before importing it.
- A guide cannot grant permissions or verify the outcome of an action. Use the current request to specify the intended result and check it against the phone’s actual state.

## Prepare a phone

The workbench, CLI and HTTP API use the same device capabilities. Each capture reports display power and lock status in `screenState` and the driver's interfaces in `availableSkills`. Actions still check the current screen, lock state and sensitive controls.

| Phone | Wake and dismissal | Home verification |
| --- | --- | --- |
| Android | Wake a sleeping display. Swipe only when system policy and controls identify an unobscured lock screen that requires no authentication. | Resolve and check the default launcher. |
| HarmonyOS | Send one power key after confirming sleep. Check the lock service, focused window and lock controls before swiping. | Verify the focused SceneBoard desktop window. |
| iOS | The driver cannot distinguish a swipe-only lock from an authentication challenge. Unlock on the phone. Connecting an iPhone requires a Mac with Xcode. | Verify unlocked SpringBoard with home screen icons. |

Chat and agent tasks prepare the phone at startup. To prepare it separately, use the workbench wake or swipe control, or run `omu prepare --device "$DEVICE" --json`. Preparation sends at most one wake command and one swipe and then checks the result. Refreshing, diagnosing and ordinary single steps leave the lock screen in place. Handle passcodes and biometrics on the phone. Persistent dialogs remain available to the task. Preparation stays out of recordings.

Device capabilities also cover launching and switching apps, navigating back, identifying the foreground app, listing installed apps and hiding the keyboard. On transient observation errors, `recoverDevice` retries reads up to twice. It never repeats a dispatched gesture or text entry. Keyboard dismissal checks the result and never falls back to submitting a form.
