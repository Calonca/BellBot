#!/bin/sh
# Downloads the browser face recognition used by the web app's dev backend (never committed):
#   YuNet face detector + SFace embedder (OpenCV Zoo, Apache-2.0) and onnxruntime-web (MIT),
#   plus the Silero VAD v5 voice activity detector (MIT) that the browser microphone uses.
# Into src/web-app/face-models/ (git-ignored). The iPad does not use these files.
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
echo "Face models ready in $dir"
