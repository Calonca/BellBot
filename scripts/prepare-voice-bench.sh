#!/bin/bash
# Vendors the pinned runtimes for the Voice models test screen: ONNX Runtime (static) and sherpa-onnx (static).
# sherpa-onnx is linked against this same ONNX Runtime, so the app carries a single copy of it.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p Vendor
fetch_verified() {
  local dest=$1 hash=$2 url=$3
  if [[ -s "$dest" ]] && echo "$hash  $dest" | shasum -a 256 --check --status; then return; fi
  curl --fail --location --retry 3 "$url" --output "$dest.part"
  echo "$hash  $dest.part" | shasum -a 256 --check --status
  mv "$dest.part" "$dest"
}
ort=Vendor/onnxruntime-ios-static-1.28.2.zip
fetch_verified "$ort" 2c2299acbb461d26d4bac4bc85985d40e7c7177ed6072703ae0846d88b0b4599 \
  https://github.com/csukuangfj/onnxruntime-libs/releases/download/v1.28.2/onnxruntime-ios-static-xcframework-1.28.2.xcframework.zip
# 1.13.8 is the last sherpa-onnx release with espeak-ng built in, which Kokoro needs for French and Italian.
sherpa=Vendor/sherpa-onnx-v1.13.8-ios-static.zip
fetch_verified "$sherpa" 6b8e769cb153343270fdccbe92e3b3db0d1c421d67fa0989ab01fdf5b2fcf2de \
  https://github.com/k2-fsa/sherpa-onnx/releases/download/xcframework/sherpa-onnx-v1.13.8-ios-static.xcframework.zip
staging=$(mktemp -d Vendor/.voice.XXXXXX)
trap 'rm -rf "$staging"' EXIT
ditto -x -k "$ort" "$staging/ort"
ditto -x -k "$sherpa" "$staging/sherpa"
rm -rf Vendor/onnxruntime.xcframework Vendor/sherpa-onnx.xcframework
ditto "$staging/ort/onnxruntime.xcframework" Vendor/onnxruntime.xcframework
ditto "$staging/sherpa/sherpa-onnx.xcframework" Vendor/sherpa-onnx.xcframework
