# Test voice models on iPad

`scripts/install-ipad.sh` prepares the ONNX Runtime and sherpa-onnx libraries for the Concierge target. For a manual Xcode build, run `scripts/prepare-voice-bench.sh` on the Mac alongside the usual model, runtime and speech preparation scripts.

After guest verification, open the model menu and choose **Voice models**. Kokoro v1.0 int8 (BellBot's guest voice) and an English sample are already selected. The iPad system voice is closed, so it is hidden: launch with `-BellBotDevSystemVoice YES` to compare against it (dev only, never used for guests). Tap **Play** to hear the sample. Tap a run under **History** to replay it.

To compare Kokoro or Chatterbox, select the model and check its download size. Tap **Download** while online. Once the files are verified, tap **Load**, choose a language and voice, and tap **Play**. The screen reports elapsed time and memory use. Tap **Unload** to release the model.

## Open voices only

Hackathon rule: only Apertus and open-weights models at runtime.

- Guest replies and the check-in prompt use Kokoro only (`WayfinderVoice.synthesizeClause`).
- Until Kokoro has downloaded, replies are text only. The page shows the download as `BellBot voice` in `models.downloads`.
- `AVSpeechSynthesizer` is left only in the dev comparison above and the USB acceptance check (`OfflineDemoCheck`, `BELLBOT_OFFLINE_CHECK`), which renders a test sentence to check Whisper.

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
