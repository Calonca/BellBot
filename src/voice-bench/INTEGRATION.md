# Test voice models on iPad

`scripts/install-ipad.sh` prepares the ONNX Runtime and sherpa-onnx libraries for the Concierge target. For a manual Xcode build, run `scripts/prepare-voice-bench.sh` on the Mac alongside the usual model, runtime and speech preparation scripts.

After guest verification, open the model menu and choose **Voice models**. Kokoro v1.0 int8 (BellBot's guest voice) and an English sample are already selected. The iPad system voice is closed, so it is hidden: launch with `-BellBotDevSystemVoice YES` to compare against it (dev only, never used for guests). Tap **Play** to hear the sample. Tap a run under **History** to replay it.

To compare Kokoro or Chatterbox, select the model and check its download size. Tap **Download** while online. Once the files are verified, tap **Load**, choose a language and voice, and tap **Play**. The screen reports elapsed time and memory use. Tap **Unload** to release the model.

## Open voices only

Hackathon rule: only Apertus and open-weights models at runtime.

- Guest replies and the check-in prompt use Kokoro only (`WayfinderVoice.synthesizeClause`).
- Until Kokoro has downloaded, replies are text only. The page shows the download as `BellBot voice` in `models.downloads`.
- `AVSpeechSynthesizer` is left only in the dev comparison above and the USB acceptance check (`OfflineDemoCheck`, `BELLBOT_OFFLINE_CHECK`), which renders a test sentence to check Parakeet speech recognition.

## German with Piper (not bundled yet)

Kokoro has no German; the iPad reads German with Kokoro's English voice. The dev server already speaks
German with Piper `de_DE-thorsten-medium` (CC0, see `src/web-twin/README.md`). To add it here:

- Runtime: the vendored sherpa-onnx (`scripts/prepare-voice-bench.sh`) already runs Piper voices
  (`SherpaOnnxOfflineTtsVitsModelConfig`: `model`, `tokens`, `dataDir` = espeak-ng-data). No new binary.
- Model: sherpa-onnx's repack `vits-piper-de_DE-thorsten-medium` (GitHub release `tts-models`, 67 MB tar,
  sha256 `50487d9c95fdf2191f31d2588569381063ba1591dcd4c7d4bdd30f12b2191714`). It has the ONNX metadata
  and `tokens.txt` sherpa-onnx needs. Note: that repack is the older Piper 1.0 Thorsten, fine-tuned from
  lessac (non-commercial dataset licence). For a clean CC0 chain, repack the Piper 1.5 file the dev server uses
  with sherpa-onnx's `add_meta_data` script, and check that sherpa-onnx handles its vowel clusters
  (`aɪ`, `aʊ`, ... as single tokens).
- Download it like Kokoro: a `VoiceModelSpec` with pinned `RemoteFile`s (never in git), a
  `PiperEngine` next to `KokoroEngine`, and `synthesizeGuestReply` picking it for German.

## Speech recognition: Parakeet Ultra (Mac checklist)

The iPad's only speech-to-text is Parakeet Ultra (moondream, CC-BY-4.0, on NVIDIA Parakeet TDT 0.6B v3)
through FluidAudio (Apache-2.0) on the Neural Engine. whisper.cpp and tiny.en are gone from the app.

- Code: `ParakeetSpeech` (download, load, status, transcribe), `OfflineSpeech.transcribe`,
  `GuestLanguage` (port of the dev server's `guess_lang`).
- Model: `FluidInference/parakeet-ultra-coreml` at `95eaa59a…`, 21 files, 632 MB, pinned in
  `VoiceModelFiles.parakeetUltra` (`python3 src/voice-bench/pin_files.py`). Downloaded at launch by
  `ModelDownloader` into `Application Support/VoiceBench/parakeet-ultra-coreml`, then loaded and kept loaded.
- Until it is loaded, voice input is off: `startRecording` throws "Voice input is ready once speech
  recognition has downloaded…", and `voice.status` carries `speechRecognition: {state, text}`.
  Typing always works. Progress is the `Speech recognition` row of `models.downloads`.

Build:

1. Open `Concierge.xcodeproj` in Xcode 26. File › Packages › Resolve Package Versions. FluidAudio is pinned to
   exactly `0.18.5`; it also fetches the `NemoTextProcessing` xcframework (one binary download).
2. If Xcode rewrites `Package.resolved` (its `originHash`), keep the rewrite.
3. `scripts/prepare-speech.sh` and `scripts/test-offline-speech.sh` are gone; `Vendor/whisper.xcframework` and
   `Models/ggml-tiny.en-q5_1.bin` can be deleted from old checkouts.
4. Build `Concierge` for a device (`scripts/install-ipad.sh` as usual). Fix any compile error first:
   this code was written on Linux, without a Swift compiler.

Check on the iPad:

- [ ] Fresh install, online: the welcome line shows `Preparing Speech recognition · N%` once the other
      downloads are done (`models.downloads` row `id: parakeet-ultra-coreml`, `title: Speech recognition`).
- [ ] Before it finishes: Talk shows the "Voice input is ready once…" notice; typing works.
- [ ] Airplane mode before it finishes: no crash; the download resumes later.
- [ ] After it finishes: `voice.status.speechRecognition.state` goes `loading` then `ready` (a `voice.state`
      event), and Talk works without relaunching.
- [ ] Say one sentence each in Italian, French and German: the transcript is in that language,
      `voice.finish` and `voice.status` return `language` `it`/`fr`/`de`, and Kokoro reads the reply with that
      language's voice (German uses af_heart).
- [ ] A turn that guesses no language (e.g. "OK") keeps the previous language.
- [ ] First load after install: time from download end to `ready`. The first load compiles the graphs for
      the Neural Engine (can take tens of seconds). Relaunch and time it again (Core ML caches the compile).
- [ ] Warm turn latency for a 5 s sentence (expect well under 1 s).
- [ ] Memory: Instruments › Allocations / VM Tracker, or `MemoryProbe.footprint()` around
      `ParakeetSpeech.warm()`. Parakeet stays loaded beside the 8B and Kokoro: watch for jetsam on an 8 GB iPad.
- [ ] A 25 s turn: still one transcript (FluidAudio splits past its 15 s window).
- [ ] A very quiet or very short turn: `No speech was recognized`, never a made-up sentence.
- [ ] USB acceptance check (`BELLBOT_OFFLINE_CHECK`): with Parakeet downloaded it reports
      "Local synthesis and Parakeet transcription"; without it, "Parakeet transcription skipped".
