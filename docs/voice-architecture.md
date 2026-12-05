# Voice for the main conversation

Decision record and research for how BellBot hears the guest, when it speaks, and how it keeps talking while another model thinks. Written 2026-12-04 for the Basel demo. Tracking issue: #84.

## Today, after phase 0

The guest taps the microphone and talks. `ConversationAudioPlane` (`Sources/Concierge/ConversationAudio.swift`) holds one `AVAudioEngine` under `.playAndRecord` / `.voiceChat` with the input node's voice processing on, so the microphone and the speaker are open together and the system subtracts the robot's own voice. A 20 ms energy gate with an adaptive floor ends the turn after **400 ms** of silence; the turn stays resumable for a grace window, and speech that returns inside it abandons the read in flight instead of sending twice. The microphone can also open a turn on its own: 300 ms of voiced input while the robot talks stops playback and keeps the last second of pre-roll, so an interruption is already being recorded when `voice.speak` returns.

The transcript goes, unchanged, to `WayfinderRouter` (`Sources/Concierge/WayfinderTools.swift`): a regex prefilter, then Apertus Mini for a free-form `reply`, or Keera's 8B/70B with native tools when a key is configured. The reply is spoken **clause by clause** (`SpokenReply.clauses`, `Sources/Concierge/SpokenReply.swift`): the first clause is synthesized and playing while the rest of the sentence is still going into the voice, and the next clause is synthesized during the current one's playback. Voice order is Kokoro on-device, else the hotel's HTTPS speech service when the operator chose it; there is no closed-voice fallback (hackathon rule: open weights only), so until Kokoro has downloaded the reply is text only. While a slower model thinks, the router's request shape chooses one of a fixed set of hold lines (`SpokenReply.holds`) — never generated, never claiming that something has happened. Keera's route and TLS session are warmed at the moment the guest starts talking (`KeeraClient.prewarm`), not when the answer is due.

The hotel speech service keeps its own path: `.record` then a whole-file upload, no barge-in, no cloud audio unless the operator opted in. It still ends a turn on its own 1.2 s of silence and has no resume window. Audio and transcripts stay on the iPad either way.

Still true: no partials on the iPad (the browser dev backend streams them), no semantic end-of-turn model, and nothing measured on the iPad yet.

## Dead air

A turn that was opened and then left quiet is not a failed turn, so the ladder is about how long the microphone waits rather than about errors: **0.4 s** endpoint, unchanged; at **5 s** a capture that never had speech drops to standby, microphone still open and nothing transcribed; at **15 s** one spoken nudge; at **60 s** the microphone goes cold, with no goodbye. Silence produces no transcript, no turn-handler call, no error, and no notice.

The precedent is short. OpenAI's realtime sessions take an `idle_timeout_ms` from 5 to 30 s; ElevenLabs agents default `turn_timeout` to 7 s; LiveKit treats about 15 s of silence as away, prompts a few times, then ends the session; telephone IVR runs roughly 5 s of silence with two attempts, rephrasing rather than repeating.

The 5 s cue is visual only — a dimmed listening posture, "Waiting for you", and one line of hint text — and the only spoken nudge comes at 15 s. A spoken cue at 5 s would cost a TTS round trip on the critical path, would need the gate threshold raised against its own playback, and reads as an answer to something the guest has not finished saying. The 15 s line claims nothing and asks nothing.

An open microphone is bound to presence: a departure or a new session ends standby, the pre-roll is a 1 s ring in RAM, the WAV is deleted as soon as it has been read, a standby turn is capped at 60 s, and the screen shows a listening indicator for as long as the microphone is open. Resumption from standby is the barge-in path, not `onResumed`: `TurnGate` opens a capture with the pre-roll already held, so the first word is never lost. A guest who would rather type ends the standby by sending: the nudge is cancelled, the turn is abandoned and the microphone closes before the typed turn starts. A reply that finished uninterrupted leaves the same standby open, so answering needs no second press. `onResumed` stays what it was, a pause inside a turn that was actually spoken.

### Presence

On the kiosk page the microphone follows the room, not a button. A face in view fires `presence.state` (`{present, faces}`) and arms the plane into standby without opening a turn (`WayfinderVoice.arm()`, idempotent, no recording path); the guest's first word then takes the ordinary barge-in path with the pre-roll. A reply that finishes leaves the same standby open, so answering needs no press. Eight seconds of empty scene closes the microphone, and the 60 s cap still applies to a guest who stands there without saying anything. Presence never ends a stay: a departure emits `kiosk.departure` and leaves `session.end` to the page, because a guest who steps out of the frame has not left the hotel.

The native SwiftUI screen has no camera today, so it keeps the Talk button. Lifting the watcher's presence half into a `PresenceMonitor` shared by both screen trees is the next step; it is not part of this change.

## Speech recognition: Parakeet

Decided 2026-12-05 after a side-by-side test: Parakeet is the transcriber, and whisper is removed (no fallback).

- **Model.** Parakeet TDT 0.6B **Ultra** int8: Moondream's post-training of NVIDIA Parakeet TDT 0.6B v3 (both CC-BY-4.0), sherpa-onnx export (Apache-2.0). 25 European languages, writes what was said in the language it was said in, never translates. About 670 MB on disk, about 1.1–1.2 GB RSS loaded (measured 1.16 GB on Linux).
- **Why Ultra.** In the sherpa-onnx project's FLEURS run it beats v3 in German (5.2 vs 6.8 % WER) and French (7.5 vs 8.7). On our 20 hotel clips (en/it), int8 on the CPU: 11 % noisy for Ultra vs 21 % for v3. `ggml-tiny.en` fails Italian, French and German entirely.
- **Language.** Parakeet reports none. The reply language is read from the words (`guess_lang` in `src/web-twin/server.py`: function words and accented letters of en/de/fr/it; no clear winner keeps the guest's language).
- **Dev server.** Zero config: a venv with pinned `sherpa-onnx` wheels and the pinned model in `.build-voice/`, then a warm worker. About 0.2–0.4 s per 2–4 s clip on 4 CPU threads. The only engine: no whisper fallback (if Parakeet cannot be set up, speech input reports unavailable and the guest types). Opt-in GPU path: `"provider": "webgpu"`, v3 fp16 encoder on ONNX Runtime WebGPU with the int8 decoder on the CPU (onnx-asr). Details: `src/web-twin/README.md#speech-recognition`.
- **Long audio.** Decode at most 15–20 s per clip, split at silences: whole-clip decoding of long audio degrades badly and grows memory. Guest turns are far shorter.
- **iPad.** The only speech-to-text is Parakeet Ultra as FluidInference's Core ML build (`FluidInference/parakeet-ultra-coreml`, pinned), run by FluidAudio 0.18.5 (Apache-2.0) on the Neural Engine; whisper.cpp and tiny.en are gone from the app. The 632 MB model downloads after launch through `ModelDownloader` (SHA-256 checked), shows in `models.downloads` as "Speech recognition", then loads and stays loaded. Until it is ready, voice input is off (`voice.status.speechRecognition`, the mic button shows the download percent) and guests type; presence does not arm standby and a reply does not leave it open until then. `GuestLanguage.guess` (a port of `guess_lang`) sets the guest's language from each transcript and Kokoro answers in it. Not compiled or measured yet: Parakeet stays resident beside the 8B on an 8 GB iPad, and its first load compiles for the Neural Engine. Mac checklist: `src/voice-bench/INTEGRATION.md`.

## What GPT-Live actually did (and what transfers)

Source: [How we built a realtime system for responsive voice AI in six months](https://openai.com/index/continuous-voice-interaction-with-gpt-live/).

Announced 8 July 2026 as the third generation of ChatGPT Voice (variants GPT-Live-1, 1 mini, 1 Medium/High; GPT-5.5 behind the delegation boundary). Their claim is narrow and useful: **remove the turn detector from the audio path.** The voice model is full-duplex, so it listens and speaks at the same time and no separate end-of-turn model sits between the guest and the answer. In their words it makes the interaction decisions "many times per second: whether to speak, continue listening, pause, interrupt, or invoke a tool". The engineering post (3 August 2026) is otherwise about protecting a media loop, and its only quantitative claim is that the Go media frontend's p95 matches the old Python system's p50:

| Their move | Ours, if we copy it |
|---|---|
| Full-duplex speech-to-speech model owns turn-taking | **Available only as Moshi, which displaces the 8B** (see *Do duplex speech models exist yet?*). Substitute end-of-turn prediction: VAD plus a small completeness check, plus resumable turns. |
| Media path separated from application logic behind an async boundary | Yes, and we are close: `HybridBridge` is already the boundary. The audio plane must stop waiting on the LLM. |
| Delegation to a frontier model runs off the live path; the voice model keeps the exchange moving | Yes. This is the "8B/70B while Mini keeps talking" design, and it is the part we can ship. |
| The whole delegation loop counts in the responsiveness budget; the frontier session is created and prefilled at session start | Yes: warm the Keera session when the guest starts talking, not when the request needs it. |
| Distance from guest to capacity is a first-order latency term | Not for local models. **Is** for the 70B (Swiss gateway, guest in Basel). |
| Continuous speech is cut into discrete turns afterwards, speculatively | Yes: the UI keeps a provisional line and finalizes when the guest's meaning settles. |
| Instant session start (WARP and Instant Connect collapse six round trips to one) | Not applicable; our transport is in-process. The local analogue is **preloading the models before the guest arrives**, because a swap costs seconds. |

The transferable thesis: the robot feels live because the audio path never blocks, not because the model is audio-native. A cascade feels live if turn boundaries are predicted rather than waited for, playback is interruptible at any frame, and something always holds the floor while the slow model thinks.

## The four tiers

**Tier 0, audio plane (always on).** One `AVAudioEngine` under `.playAndRecord` with `.voiceChat` mode and `.defaultToSpeaker`, `inputNode.setVoiceProcessingEnabled(true)` for echo subtraction, a tap at the hardware rate, resampled to 16 kHz mono for VAD and ASR. Playback is a player node on the same engine. Mic gate of about 600 ms after playback drains (VoiceProcessingIO converges in roughly 200 ms, so the short residual tail leaks), disarmed the moment new TTS is queued so a barge-in still works. Note the ordering traps: attach the playback graph before enabling voice processing, and read the input format *after* enabling it.

**Tier 1, floor holder (Apertus Mini, bundled).** Mini stops being only a fallback. It owns everything that must happen within about 400 ms: backchannels, one-clause acknowledgements, clarifying questions, "let me check", and short answers over data the app already holds. Its output is grammar-constrained to one or two clauses so it can stream into TTS clause by clause.

**Tier 2, decision model (grammar-constrained router).** `WayfinderRouter` promoted from regex to a GBNF-constrained tool call (`map | navigate | nearby | ride | stay | clarify`) with slots. The file already builds JSON schemas for Keera's tools; local grammar decoding gives the same shape without a network. Routing is deliberately not left to Mini free-form: 1–3B generalists are unreliable at tool selection, shaped decoding is not. Measured small-model tool-calling is poor in general (best hybrid around 65% overall on BFCL-style probes; a 1.7B both skipped a call and hallucinated a time in an edge benchmark), while purpose-built small specialists beat 8B generalists. Grammar plus a closed slot set is how we get the reliable version of that.

**Tier 3, big model.** Local Apertus 8B for anything needing the hotel's own reasoning (the identity assessment already uses it), and Keera's 70B for open-ended knowledge when a key is configured. Never on the audio path: an async task with a 2 s budget, cancellable, advisory. The app's deterministic tools own facts; a ride is proposed by code, not by a model.

## Do duplex speech models exist yet? (yes, one, and not for us)

| Model | Actually full duplex | Published latency | On-device path |
|---|---|---|---|
| **Moshi** (7B + Mimi) | **Yes**: predicts the guest's and the robot's audio streams in parallel, no speaker turns | 160 ms theoretical, about 200 ms measured on one L4 | **moshi-mlx and moshi-swift** (MLX Swift, experimental iOS app), int4/int8/bf16 |
| MiniCPM-o 4.5 (9B) | Claims continuous audio and video while speaking; SGLang's reference | none | not demonstrated |
| Qwen3-Omni (30B-A3B) | No: Thinker then Talker, streaming but turn-based | 234 ms theoretical first packet, 702 ms measured audio-to-audio in cloud | no |
| Qwen2.5-Omni (7B) | No | RTF 1.93 (26.5 s to emit 13.8 s of audio) | no |
| GLM-4-Voice (9B), Step-Audio 2, Ichigo, Ultravox, CSM-1B | No (Ultravox does not even emit speech; CSM is a TTS conditioned on audio) | n/a | n/a |

So the honest version of the objection is not "nothing exists". Moshi exists, has real Apple tooling, and is the only model with a measured duplex latency near human turn gaps. Four reasons it still does not go in the demo:

1. **It displaces the 8B.** Moshi is 7B; int4 is about 4 GB before Mimi, KV and the encoder, and the app already spends 5.0 GB on Apertus and carries the `increased-memory-limit` entitlement. Either Moshi or Apertus on an 8 GB iPad, not both, and the 8B is the identity path the challenge is about.
2. **Weak where a kiosk lives.** On Full-Duplex-Bench v1.5 (498 scenarios) Moshi has the best stop latency (P50 341 ms, P90 1000 ms, 96.7% success) but a **4.1% backchannel-resume rate**: after a guest says "mm hmm", it often does not pick the answer back up. The same audit measured a plain `DuplexCascade` at 612/1263 ms but eligible in only 15 of 200 interruption trials. Neither shape is safe unexamined; the difference is that a cascade's failure is something we can see and code around.
3. **No grounding, no grammar.** The hotel must be able to stand behind "your ride is booked". A grammar over a text model gives that; an audio-native model gives us a voice we cannot constrain.
4. **Unproven on Apple silicon.** The 200 ms figure is an L4. The MLX port is real but experimental, and no one has published duplex latency on an M-series iPad.

Also worth keeping: a cascade is not automatically slower than a native model. On one self-hosted comparison, a streaming STT then LLM then TTS cascade reached 755 ms time to first audio (best 729 ms) while Qwen3-Omni in the cloud measured 702 ms and, self-hosted, 516 ms text-only and about 146 s for the full local pipeline.

Revisit when a sub-1B duplex model has an ANE implementation, or when Moshi-class quality arrives at 1–2 GB. The tier structure is exactly the seam to replace: Tier 1 becomes the duplex model, tiers 2 and 3 stay as delegation.

## The turn, in milliseconds

Fully local, from the guest's last syllable:

| Step | Target | How |
|---|---|---|
| End-of-turn decision | 150–400 | VAD pause 250–400 ms, then a completeness check; not 1.2 s of silence |
| ASR finalize (Parakeet, warm) | 100–400 | Parakeet TDT 0.6B on a 2–8 s turn (0.2–0.4 s for 2–4 s on 4 Linux CPU threads, 0.12–0.15 s with the WebGPU path; unmeasured on the iPad). tiny.en was 100–300 |
| Route plus Tier 1 first clause | 150–400 | Mini, grammar-constrained, streamed |
| TTS first audio | 100–250 | per-clause Kokoro (open weights only; no `AVSpeechSynthesizer`) |
| Playout | about 30 | |

Roughly 0.5–1.4 s mouth to ear. The interesting half is eager turn: start ASR and the router the moment VAD hears a pause, and cancel the speculation if the guest resumes inside the grace window. On-device speculative tool calling from partial ASR has been measured at about a 1.2 s improvement in median time to first byte, which is exactly the second between sluggish and conversational.

## Fillers and the seam

Published guidance converges on two seconds: silence becomes noticeable well before it, and contextualized fillers ("Looking for cafés near Marktplatz") beat generic hold phrases (HAI'21, 360 participants) and beat artificial wait indicators (CUI'25). Two rules from production postmortems:

- A filler must never imply an action completed. "I'm checking" is safe; "It's booked" is not until the tool returned.
- The guest speaking again invalidates the speculation. Cancel, do not reorder.

## Handoff failures to design against

- **Contradiction.** Mini says "a car in ten minutes", the 70B returns another window. Rule: the fast tier states only facts it was handed; unknown facts are "let me check".
- **Interrupted tool call.** In-flight work is not idempotent. Rides get an idempotency key and a read-back; cancelling audio never cancels a committed write.
- **Stale context.** After a delegation lands, the fast tier's next line is built from the result, not from its earlier guess.
- **False barge-in.** The robot's own output can trip the gate. Require about 300 ms of voiced input and a resumed-VAD check, and resume where playback stopped if the "interruption" was noise.

## Blockers, ranked

1. **Memory and jetsam.** 8B weights are 5.0 GB; Mini, Kokoro and Parakeet add roughly 2–2.5 GB (Parakeet Ultra alone is about 1.1 GB resident on Linux, against tiny.en's tens of MB). With `increased-memory-limit` an 8 GB iPad gives about 7.9 GB of app memory and a 5.7 GB Metal working set, so this fits only if nothing else is warm. Do not keep a second large model resident and do not load the 8B mid-turn: a swap is 3–6 s and unmeasured on iPad. Preload before the guest arrives.
2. **Language.** Parakeet hears en/de/fr/it (and 21 more) where `ggml-tiny.en` heard English only; Kokoro still has no German voice (German is read with English phonemes; the dev server uses Piper `de_DE-thorsten-medium` instead, see `src/voice-bench/INTEGRATION.md` for the iPad), and this is Basel. Until Parakeet has downloaded on the iPad, voice input is unavailable (text still works).
3. **No echo cancellation today.** `.record` then `.playback` cannot support barge-in. VPIO works on the built-in speaker only.
4. **TTS is whole-reply.** Kokoro is called once per reply, and field real-time factors for Kokoro-82M range from about 0.1 (CoreML, ANE) to above 1.3 (sherpa-onnx on older iPads). Until synthesis runs per clause, Tier 1's latency advantage is thrown away.
5. **Turn detection is amplitude only.** 1.2 s of silence after speech is the wrong instrument for "did they finish the sentence". Semantic end-of-turn models exist and are small (Smart Turn v3, BSD-2, about 8 M parameters, a Whisper-Tiny encoder plus an MLP head, with CoreML builds in the wild), but we have not wired one.
6. **Words in silence: no speech gate on the iPad now, unmeasured.** whisper tiny.en decoded every non-speech input (digital silence, white and pink noise, a 1 kHz tone) to "You", and whisper.cpp's built-in Silero VAD was its gate. With whisper removed that gate went too: Parakeet returns nothing or a lone full stop for silence, which `OfflineSpeech` drops as no speech, and an RMS floor still stops digital silence before the model. The no-speech abandon (standby at 5 s, microphone closed at 60 s) remains the second line. Still to measure on the device: what Parakeet writes for lobby noise, music and the robot's residual TTS through voice processing; false rejects on quiet, short ("yes") speech; and that `checkService()`'s synthetic sentence passes. If Parakeet hallucinates on noise, FluidAudio ships a Silero VAD (`VadManager`) that could gate it.
7. **Nothing is measured on the demo iPad.** VoiceBench exists with real-time factor, footprint and peak memory columns, and has no turn-latency numbers.

## Build order

Phase 0, feel live without a new model — **built, unmeasured on hardware**. The audio plane with voice processing and a mic gate (`ConversationAudioPlane`); a 400 ms VAD endpoint with a resume grace window (`TurnGate`); barge-in that stops playback and keeps the pre-roll; per-clause TTS with the next clause synthesized during playback; hold lines chosen by the request's shape (`SpokenReply.holds`); Keera's route warmed when the guest starts speaking (`KeeraClient.prewarm`). The web page gets `voice.level` and `voice.resumed` alongside `voice.endpoint` (`src/web-app/BRIDGE.md`).

Phase 1, better turn ends: Smart Turn v3 after the VAD pause, defaulting to a 2 s hangover when unsure.

Phase 2, real streaming ASR: partials during the turn (Parakeet-EOU CoreML at 320 ms chunks, which FluidAudio already runs) so the router runs on the partial and the final only confirms.

Phase 3, measurement on the iPad: extend `VoiceBenchRun` with end-of-speech to first audio, first audio to last audio, ASR finalize, and delegation latency; run warm, cold, and after eleven minutes of continuous inference. Nothing in phase 0 has been timed on the demo iPad yet: the engine restart on suspend, the echo canceller's convergence, and clause-by-clause Kokoro are all unmeasured.


## What we deliberately do not do

- No duplex speech model in the demo.
- No cloud audio. Audio and transcripts stay on the iPad, consistent with the identity rule: document images and extracted fields never leave the device.
- No model-written confirmations. Code confirms; models converse.

## Sources

- OpenAI, [continuous voice interaction with GPT-Live](https://openai.com/index/continuous-voice-interaction-with-gpt-live/), and the [live prompting](https://developers.openai.com/api/docs/guides/live-prompting) and [live delegation](https://developers.openai.com/api/docs/guides/live-delegation) guides.
- [openai-realtime-agents](https://github.com/openai/openai-realtime-agents), the chat-supervisor reference implementation.
- Pipecat, [interruptions](https://docs.pipecat.ai/pipecat/fundamentals/interruptions), and [Smart Turn](https://github.com/pipecat-ai/Smart-Turn).
- LiveKit, [turn detector](https://docs.livekit.io/agents/logic/turns/turn-detector).
- Microsoft Foundry, [voice agent best practice](https://learn.microsoft.com/en-us/azure/foundry/agents/concepts/voice-agent-best-practice).
- FluidAudio, [on-device ASR benchmarks](https://github.com/FluidInference/FluidAudio/blob/main/Documentation/Benchmarks.md).
- Argmax, [WhisperKit benchmarks](https://huggingface.co/spaces/argmaxinc/whisperkit-benchmarks).
- Apple, [increased-memory-limit](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.developer.kernel.increased-memory-limit) and [WWDC19-510 on voice processing](https://developer.apple.com/videos/play/wwdc2019/510).
- Moshi: [code](https://github.com/kyutai-labs/moshi), [paper](https://arxiv.org/abs/2410.00037), [moshi-swift](https://github.com/kyutai-labs/moshi-swift). Full-Duplex-Bench: [paper](https://arxiv.org/abs/2503.04721), [audit](https://aclanthology.org/2026.emnlp-main.1126.pdf). Qwen3-Omni: [paper](https://arxiv.org/abs/2509.17765). Cascade versus native latency: [paper](https://arxiv.org/abs/2603.05413).
- [Speculative tool calling from partial ASR](https://arxiv.org/abs/2610.07641); [pre-generation routing beats a cascade](https://arxiv.org/abs/2605.06350).
- Small-model tool calling: [edge survey](https://edgevox.nrl.ai/documentation/reports/slm-tool-calling-benchmark), [Hammer 2.1](https://huggingface.co/MadeAgents/Hammer2.1-3b).
