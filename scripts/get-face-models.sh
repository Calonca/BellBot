#!/bin/sh
# Downloads the browser face recognition used by the web app's dev backend (never committed):
#   YuNet face detector + SFace embedder (OpenCV Zoo, Apache-2.0) and onnxruntime-web (MIT),
#   plus the Silero VAD v5 voice activity detector (MIT) that the browser microphone uses.
# Into src/web-app/face-models/ (git-ignored). The iPad does not use these files.
# Also the dev server's open German voice (Kokoro has none): Piper de_DE-thorsten-medium (Piper 1.5,
# CC0 data, CC0 base model), into Models/piper/ (git-ignored), read by src/web-twin/piper_worker.py.
set -eu
dir="$(cd "$(dirname "$0")/.." && pwd)/src/web-app/face-models"
mkdir -p "$dir"
zoo=https://github.com/opencv/opencv_zoo/raw/main/models
ort=https://cdn.jsdelivr.net/npm/onnxruntime-web@1.17.3/dist
get() {
  [ -s "$dir/$2" ] && return 0
  curl -fsSL "$1" -o "$dir/$2.part" || { echo "failed: $2" >&2; exit 1; }
  mv "$dir/$2.part" "$dir/$2"
}
get "$zoo/face_detection_yunet/face_detection_yunet_2023mar.onnx" yunet.onnx
get "$zoo/face_recognition_sface/face_recognition_sface_2021dec.onnx" sface.onnx
get "$ort/ort.wasm.min.js" ort.wasm.min.js
get "$ort/ort-wasm-simd.wasm" ort-wasm-simd.wasm
get "$ort/ort-wasm.wasm" ort-wasm.wasm
# Silero VAD v5, pinned to a release tag and checked against its sha256.
get https://github.com/snakers4/silero-vad/raw/v5.1.2/src/silero_vad/data/silero_vad.onnx silero_vad.onnx
echo "2623a2953f6ff3d2c1e61740c6cdb7168133479b267dfef114a4a3cc5bdd788f  $dir/silero_vad.onnx" | sha256sum -c --quiet - \
  || { rm -f "$dir/silero_vad.onnx"; echo "silero_vad.onnx: checksum mismatch" >&2; exit 1; }
# Piper German voice, pinned to a rhasspy/piper-voices revision and checked against its sha256.
piper="$(cd "$(dirname "$0")/.." && pwd)/Models/piper"
mkdir -p "$piper"
voices=https://huggingface.co/rhasspy/piper-voices/resolve/0e65c26a78e9a841beb05f417d0240aca74d38cb/de/de_DE/thorsten/medium
for f in de_DE-thorsten-medium.onnx:fd270eb3d1ebf91d763f8a0f949b1b1bebdfefaea18c3aaf8577dd34536e064f \
         de_DE-thorsten-medium.onnx.json:e5bb7410dcbbcc0be6f4544f6bc66612b315ab5cb3099ec44bb46d860bc7cca9; do
  name=${f%%:*} sum=${f#*:}
  if ! { [ -s "$piper/$name" ] && echo "$sum  $piper/$name" | sha256sum -c --quiet - 2>/dev/null; }; then
    curl -fsSL "$voices/$name" -o "$piper/$name.part" || { echo "failed: $name" >&2; exit 1; }
    echo "$sum  $piper/$name.part" | sha256sum -c --quiet - \
      || { rm -f "$piper/$name.part"; echo "$name: checksum mismatch" >&2; exit 1; }
    mv "$piper/$name.part" "$piper/$name"
  fi
done
echo "Face models ready in $dir"
echo "German voice ready in $piper"
