# Test voice models on iPad

`scripts/install-ipad.sh` prepares the ONNX Runtime and sherpa-onnx libraries for the Concierge target. For a manual Xcode build, run `scripts/prepare-voice-bench.sh` on the Mac alongside the usual model, runtime and speech preparation scripts.

After guest verification, open the model menu and choose **Voice models**. The iPad system voice and an English sample are already selected. Tap **Play** to hear the sample. Tap a run under **History** to replay it.

To compare Kokoro or Chatterbox, select the model and check its download size. Tap **Download** while online. Once the files are verified, tap **Load**, choose a language and voice, and tap **Play**. The screen reports elapsed time and memory use. Tap **Unload** to release the model.
