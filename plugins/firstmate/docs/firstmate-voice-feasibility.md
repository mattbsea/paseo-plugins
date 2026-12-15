# Dictation and voice mode

Re-checked against **Paseo 0.21.1** (the app at `/data/paseo-app/0.21.1`; `@getpaseo/plugin`, `@getpaseo/client`, `@getpaseo/server` all 0.21.1). The earlier note, written against 0.18.1, said a plugin cannot do dictation. That is still true of Paseo's own dictation. Since 0.21.1, FirstMate's composer has a mic button anyway, built on the browser's speech recogniser, on the web renderer only.

## Answer: is there a plugin dictation API on 0.21.1?

**No.** None of these gives a plugin Paseo's dictation, as text, into its own input:

- **`@getpaseo/plugin` public `.d.ts`** (client, server, `ui`, `composer`, `rpc`, `contracts`): a search for dictation, speech, voice, microphone, transcribe finds nothing relevant. `PluginClientContext.playAudio` plays a base64 clip; it does not capture. `PluginComposer` (`setPrompt`, `insertText`, `focus`, attachments, model controls) has no speech method, and it belongs to Paseo's composer, not to a plugin's own `TextInput`.
- **`@getpaseo/client` public `index.d.ts`**: the speech methods (`startDictationStream`, `sendDictationStreamChunk`, `finishDictationStream` → `{ dictationId, text }`, `cancelDictationStream`, `setVoiceMode`, `sendVoiceAudioChunk`) are on `DaemonClient`, which `package.json` exports only as `./internal/daemon-client` and `./internal/daemon-client-core`. A plugin is not handed an instance.
- **A plugin RPC**: plugin RPCs call the plugin's own server. There is no host RPC for speech.
- **A host component**: one exists, and it is the closest thing. `@getpaseo/plugin/client/ui` exports **`AgentChat`** (an agent's conversation with Paseo's composer, "undefined in apps older than this API"). In the 0.21.1 bundle, `AgentChat` renders `MessageInput` with `inputMode: "chat"`, whose `resolveComposerInputMode` has `showVoice: true`: the host's mic and voice-mode buttons, with the host's dictation. With `composer: { controls: "none" }` the mode is `"message"`, `showVoice: false`: no mic. So a plugin can get Paseo's dictation only by **replacing FirstMate's chat** (its transcript rows, Bearings, Ahoy, Parley, attachments through `firstmate.mate.ask`, draft persistence) with the host's conversation view. It does not return a transcript to a plugin's own input. Not done: it would drop what the plugin's chat is for.
- **The `paseo` CLI**: `paseo speech` is still an empty stub.
- **The daemon's HTTP surface**: `/api/health`, `/api/status`, `/api/files/download`, `/api/terminal-activity`. No transcription endpoint. Speech goes only over the WebSocket session protocol, which is the private channel this plugin must not speak (`server/daemon-session.ts` writes one raw session message, `clear_agent_attention`; the notes there call it a protocol, not an interface).

## What the host composer does (0.21.1)

`MessageInput` in the web UI bundle (`.../web-ui/_expo/static/js/web/index-a647f506….js`). On the right, before Send: the dictation/voice button, then a trailing disc.

- Disc: `TOOLBAR_DISC_SIZE` = `bySizing({ touch: 36, pointer: 28 })`, full radius, pressed opacity 0.7, disabled 0.5.
- Dictation: Lucide `Mic` (muted; `foreground` on hover); while dictating a `colors.destructive` disc with a white filled `Square`. Labels `Start dictation` / `Stop dictation`; tooltip `Dictation`. While dictating, `DictationOverlay` shows volume, a timer, cancel, accept, accept-and-send, and a processing state.
- Voice mode: Lucide `AudioLines` on a `surface3` disc, label `Enable Voice mode`, tooltip `Voice mode`; calls the app-internal `voice.startVoice(serverId, agentId)`.
- The host's `useDictation` takes the app's `DaemonClient`, so it streams audio chunks to the daemon (`startDictationStream` … `finishDictationStream`) and gets text back.

## What the `features.dictation` config controls

`~/.paseo/config.json` → `features.dictation`, read by the daemon's `speech-config-resolver` (values from `PASEO_DICTATION_*` environment variables win over the file). Schema (`persisted-config`): `enabled`; `stt.provider` (`"local"` or `"openai"`); `stt.model`; `stt.language`; for `openai`, a key and model. Dictation is **on by default**. Provider defaults to **`local`**. On this host the section holds only `{ "enabled": true }` (and `features.voiceMode.enabled: true`): no provider, model or language is set, so dictation uses the local provider's default model, which is a sherpa-onnx Parakeet model (`models/local-speech/sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8`) running **inside the daemon process**. No key is configured in the file and none is in the plugin's environment. These settings are the daemon's and say nothing a plugin can call.

## So: what is implemented

Option (a), a plugin dictation API, does not exist. Option (b) needs a transcriber a plugin may reach: the configured one is an in-process local model with no HTTP route, and the OpenAI alternative is not what is configured (and would mean reading the daemon's key). The daemon's WebSocket speech protocol is off limits. So the fallback is used:

**The browser's Web Speech API (`SpeechRecognition` / `webkitSpeechRecognition`), web renderer only.** Files: `client/dictation.ts` (pure), `client/use-dictation.ts`, `client/dictation-button.tsx`, and `startSpeechRecognition` / `canDictate` in `client/web.ts`.

What it is not: Paseo's dictation. A different recogniser, with a different model, language handling and accuracy, and no `features.dictation` setting reaches it. Language is the browser's (`navigator.language`).

### What works where

| Platform | Button | Why |
| --- | --- | --- |
| Web in Chrome, Edge | Yes | `webkitSpeechRecognition`. The browser sends the audio to its vendor's speech service (Google for Chrome, Microsoft for Edge) while recognising. Needs HTTPS or localhost and microphone permission. |
| Web in Safari (macOS, iOS PWA) | Yes, if the browser exposes `webkitSpeechRecognition` | Apple's recogniser; unverified here. |
| Web in Firefox | No (hidden) | No `SpeechRecognition`. |
| **Desktop app** | **No (hidden)** | The desktop app is Electron (`window.paseoDesktop`, `isElectronRuntime` in the bundle). Electron's `SpeechRecognition` exists but has no speech backend (no Google API key), so starting it fails with `network`. The gate hides the button there on `window.paseoDesktop` or an `Electron/` user agent. **Not checked in the real desktop app** (no microphone and no Electron on this host); this rests on Electron's known behaviour. |
| iOS and Android apps | No (hidden) | React Native shells: no recogniser a plugin may import, and `canDictate` requires `Platform.OS === "web"`. |

On the desktop app the captain gets no mic from this plugin. The honest fix there is Paseo exposing speech to plugins (below).

### Behaviour and limits

- Press: start. Press again: stop, the words are inserted at the caret (over a selection; at the end if the box was never focused), never sent. "Cancel dictation" beside the disc while busy discards everything. Silence ends it on its own and inserts what was heard.
- The microphone is released by the browser when recognition ends. The plugin aborts it on cancel, error, unmount and a change of first mate. It holds no `MediaStream`, records no audio, and writes and logs none.
- Errors (no permission, no microphone, no speech service, network, no speech heard) show in red under the box.
- No chunking or format selection exists: the recogniser takes the microphone itself, so the plugin never sees audio. (Those would only belong to a MediaRecorder design, which has nowhere to send the audio.)
- Accept-and-send is out of scope. So is **voice mode**: there is no `AudioLines` button, because voice mode is a daemon session on the app client (`setVoiceMode`) that plugins cannot start.

## What would make Paseo's own dictation possible

Ask Paseo for one of:

1. A client API on the plugin context: `startDictation()` → handle with `stop()` / `cancel()` resolving to `{ text }`, using the app's `DaemonClient`, and states for recording and processing. Then this button would call it, on every platform, with the captain's configured provider.
2. A host component, `<DictationButton onTranscript>`, that a plugin mounts beside its own input.
3. An option on `AgentChat`'s composer to render only the mic (`controls: "message"` plus voice), or `AgentChat` accepting a transcript callback.

## Verification status

Verified by tests (`client/dictation.test.ts`): the phase reducer, reading result lists, insertion at the caret, error text, the platform gate, disc size and labels. Verified by reading: the host's composer and `AgentChat` bundle code, the config schema, the SDK types. **Not verified** (no microphone, no browser session on this host): the recogniser's real behaviour, the mic disc's rendering, the tooltip, the Electron claim, Safari.
