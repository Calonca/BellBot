# Test voice models on iPad

`scripts/install-ipad.sh` prepares the ONNX Runtime and sherpa-onnx libraries for the Concierge target. For a manual Xcode build, run `scripts/prepare-voice-bench.sh` on the Mac alongside the usual model, runtime and speech preparation scripts.

After guest verification, open the model menu and choose **Voice models**. Select a Kokoro or Chatterbox model and check the displayed download size. Tap **Download** while online. Once the files are verified, tap **Load**, choose a language and voice, and synthesize a sample. The screen reports elapsed time and memory use. Tap **Unload** before comparing another model.
