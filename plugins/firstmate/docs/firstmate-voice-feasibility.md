# Dictation and voice mode

Checked against Paseo 0.18.1, the app at `/data/paseo-app/0.18.1`. The FirstMate composer does not draw a microphone or a voice-mode button. Paseo does not give a plugin a way to use either one.

## What the host composer does

Paseo's own agent composer lives in the web UI bundle

`@getpaseo/server/dist/server/web-ui/_expo/static/js/web/index-06aa0827552e2b1968fecd09318adea0.js`

(`MessageInput`). It is not exported to plugins. On the right of the input, before Send, it draws two controls. The disc size for both is `TOOLBAR_DISC_SIZE`, which is `bySizing({ touch: 36, pointer: 28 })`, with a full corner radius. Pressed opacity is 0.7 (`discPressed`). Disabled opacity is 0.5 (`buttonDisabled`).

**Dictation** is one button, and once voice mode is already on for this agent that same button mutes it.

- Idle glyph: Lucide `Mic`. While realtime voice is muted: `MicOff`. The glyph is muted, and `foreground` on hover (`toolbarGlyphTone`).
- While dictating: a disc filled with `colors.destructive`, and a white filled Lucide `Square` (`voiceButtonRecordingDisc`).
- Accessibility label: `Start dictation`, or `Stop dictation` while dictating. While realtime voice is on for this agent: `Mute Voice mode` or `Unmute Voice mode`.
- Tooltip: `Dictation`. While realtime voice is on: `Mute voice` or `Unmute voice`.
- Press runs one of three things (`Te` in that bundle): realtime voice toggles mute, an in-progress dictation cancels, otherwise dictation starts.
- While dictating, `DictationOverlay` shows volume, a timer, cancel, accept, accept-and-send, and an `isProcessing` state.

**Voice mode** is a separate button.

- Glyph: Lucide `AudioLines`, on a disc whose background is `colors.surface3` (`voiceModeDisc`).
- While `isVoiceSwitching`: a white `LoadingSpinner` at size `small`, in place of the glyph.
- Accessibility label: `Enable Voice mode`. Tooltip: `Voice mode`.
- Press calls `voice.startVoice(serverId, agentId)` from the app-internal voice hook. If the agent is running, the toast is `Interrupt the agent before starting voice mode`.
- The button is disabled when the client is disconnected or a switch is already in progress.

## What a plugin can call

`@getpaseo/plugin` in this Paseo has no dictation, voice, or speech API. A search of its `*.d.ts` and of `@getpaseo/client`'s public `index.d.ts` finds none of those words.

- `PluginComposer` (`@getpaseo/plugin/dist/client/composer.d.ts`) is the prompt, this plugin's attachments, and the agent model controls: `setPrompt`, `insertText`, `focus`, attachments, provider, model, mode, thinking, options, metadata. No microphone and no voice session.
- `addComposerItem` renders a plugin component in **Paseo's** composer (an agent tab, a draft, or New workspace). It does not sit in FirstMate's own input, and the `PluginComposer` it receives still has no speech methods.
- `PluginClientContext.playAudio` plays a base64 audio file on this client and resolves when playback ends. It does not capture speech.
- `PaseoApi` covers hosts, terminals, workspaces, projects, agents, providers, and config.
- The speech methods are on the internal `DaemonClient` (`@getpaseo/client/dist/daemon-client.d.ts`), which the app holds and a plugin does not:

  `setVoiceMode(enabled, agentId?)`, `sendVoiceAudioChunk`, `startDictationStream(dictationId, format)`, `sendDictationStreamChunk`, `finishDictationStream` (resolves to `{ dictationId, text }`), `cancelDictationStream`.

- `paseo speech` is an empty stub. `createSpeechCommand` in `@getpaseo/cli/dist/commands/speech/index.js` returns `new Command("speech").description("Speech commands")` and registers no subcommands.

FirstMate's chat is its own `TextInput` (`client/chat.tsx`). Composer pills and attachment sources contribute to Paseo's composer, which this screen does not use. That is the same gap the attachments section of `AGENTS.md` describes.

## What is missing

A plugin cannot start dictation, receive a transcript into its own input, or start and stop voice mode. There is no client method, no plugin RPC, no host component to reuse, and no extension point aimed at a plugin's composer.

`server/daemon-session.ts` can write one raw session message (`clear_agent_attention`) on the plugin process's IPC channel. That channel is not the app client's voice socket, and the plugin's own notes call it the protocol, not an interface. Streaming microphone audio or owning a voice session through it would be a private protocol client.

## Options

### 1. Browser Web Speech API inside the plugin webview

`client/web.ts` already gates browser-only behaviour on `Platform.OS === "web"`. `SpeechRecognition` could write into the draft on desktop web.

Tradeoffs:

- Web only. The native iOS and Android shells have no speech picker a plugin may import, the same reason the attach button is omitted there.
- It is the browser's speech-to-text, not Paseo's dictation stream (`startDictationStream` and the daemon's model).
- It does not implement voice mode: no daemon voice session, no spoken replies, no barge-in, no mute.
- The buttons would look similar and behave differently.

### 2. A host RPC that forwards to the app session's speech service

The app client already speaks `setVoiceMode` and the dictation stream methods on its `DaemonClient`. A plugin call could ask that client to dictate into a plugin input, or to start voice mode for an agent id.

Tradeoffs:

- Needs a new host API. The plugin server cannot see the microphone, and the plugin view cannot see the app's `DaemonClient`.
- Dictation has to land in FirstMate's `TextInput`, which the host does not own, so the API has to return text rather than only fill Paseo's composer.
- Voice mode is a session on the app client (audio in, spoken replies, the interrupt rule). Forwarding it means the host runs that session for an agent id the plugin names, and reports switching, muted, and off.
- Until that exists, calling those methods from the plugin process on the raw IPC channel is the unsupported path above.

### 3. An upstream extension point

Ask Paseo for one of:

- A client API a plugin composer can call: start and stop dictation with the transcript delivered as text, and start and stop voice mode for an agent id, with the same busy, recording, and error states the host buttons use.
- Or a host component, with the host's icons and discs, that a plugin mounts beside its own input and that targets a given agent.

Tradeoffs:

- Nothing ships in this plugin until Paseo adds it.
- It is the only option that can match both the look and the service: Paseo's speech model, voice mode, and the native apps.
- `addComposerItem` is the wrong shape. It extends Paseo's composer, not a plugin screen's input.

## Decision

Recommend option 3. This fork does not add a microphone button or a voice-mode button. Option 1 works without a new host API and is not the same feature: dictation on web only, a different recogniser, and no voice mode. Option 2 is the API to ask for, and it does not exist in 0.18.1.
